import { blobObjectKey } from './blob-objects.js';
import { readVerifiedContentText } from './registered-content.js';
import { planAssignmentSessions } from '../db/sessions/deletion-plan-assignments.js';
import type { BlobStore, RelationalStore } from './adapters.js';
import { guardedStore } from '../db/kernel/guarded-store.js';
import { readTombstoneFrontier, tombstoneFrontier, tombstonesUnmoved } from '../db/recovery/restore-guards.js';
import { erasesDedicatedRunPayload, redactSessionReferences, referencedSessions, removesSessionReference } from '../db/sessions/deletion-references.js';
import { tombstonedAmong } from '../db/sessions/tombstones.js';
import { referencedBlobsOf } from './object-release.js';
import { unregisteredAmong } from '../db/storage/release-queue.js';
import { hasMaskedInstruction, restoredInstructionGeneration, runsPresentAmong, runsWithoutInstruction } from '../db/runs/body-restore.js';
import { RUN_RETIREMENT_ORDER, TABLE_DECLARATIONS } from '../db/table-declarations.js';
import { hasStoredSessionId } from '../db/table-declaration.js';
import type { BlobRef } from './blob-references.js';
import { isSessionPackProof } from './session-pack-snapshot.js';

type Row = Record<string, unknown>;
const identity = (project: unknown, id: unknown) => JSON.stringify([project, id]);

interface RetiredRunExclusion { excluded: number; unrecoverable: number }

/**
 * Excludes what retention removed from this Deployment's own backup. A moved body whose bytes are no longer registered
 * cannot be restored: a run absent here leaves the artifact with all its evidence; a run still here loses the reference
 * and any report that needs it. A run here left with no instruction body at all is `unrecoverable`, so the caller refuses
 * rather than restoring an empty body. Another Deployment's backup proves nothing about retention and is left to refuse.
 */
export async function excludeRetiredRuns(db: RelationalStore, tables: Map<string, Row[]>, foreign: boolean): Promise<RetiredRunExclusion> {
  if (foreign) return { excluded: 0, unrecoverable: 0 };
  const bodies = (tables.get('run_bodies') ?? []).filter(row => typeof row.project_id === 'string' && typeof row.key === 'string' && typeof row.run_id === 'string');
  const gone = new Set((await unregisteredAmong(db, bodies.map(row => ({ projectId: row.project_id as string, key: row.key as string })))).map(ref => identity(ref.projectId, ref.key)));
  const lost = bodies.filter(row => gone.has(identity(row.project_id, row.key)));
  if (lost.length === 0) return { excluded: 0, unrecoverable: 0 };
  const runsByProject = new Map<string, Set<string>>();
  for (const row of lost) runsByProject.set(row.project_id as string, (runsByProject.get(row.project_id as string) ?? new Set()).add(row.run_id as string));
  const retired = new Set<string>();
  let unrecoverable = 0;
  for (const [project, runs] of runsByProject) {
    const held = await runsPresentAmong(db, project, [...runs]);
    for (const run of runs) if (!held.has(run)) retired.add(identity(project, run));
    unrecoverable += await runsWithoutInstruction(db, project, lost
      .filter(row => row.project_id === project && row.body_kind === 'instruction' && held.has(row.run_id as string)).map(row => row.run_id as string));
  }
  const lostRefs = new Set(lost);
  const lostReports = new Set(lost.filter(row => row.body_kind !== 'instruction').map(row => JSON.stringify([row.project_id, row.run_id, row.item_id])));
  tables.set('run_bodies', (tables.get('run_bodies') ?? []).filter(row => !lostRefs.has(row) && !retired.has(identity(row.project_id, row.run_id))));
  tables.set('agent_runs', (tables.get('agent_runs') ?? []).filter(row => !retired.has(identity(row.project_id, row.id))));
  if (tables.has('run_retirements')) tables.set('run_retirements', tables.get('run_retirements')!.filter(row => !retired.has(identity(row.project_id, row.run_id))));
  for (const table of RUN_RETIREMENT_ORDER) if (tables.has(table)) tables.set(table, tables.get(table)!.filter(row => !retired.has(identity(row.project_id, row.run_id))));
  if (tables.has('agent_reports')) tables.set('agent_reports', tables.get('agent_reports')!.filter(row => !lostReports.has(JSON.stringify([row.project_id, row.run_id, row.id]))));
  return { excluded: retired.size, unrecoverable };
}

const REMOVED_SESSION_TABLES = new Set(TABLE_DECLARATIONS.filter(({ export: disposition, scope, sessionDeletion }) =>
  disposition.kind === 'carry' && hasStoredSessionId(scope)
  && sessionDeletion.kind === 'actions' && sessionDeletion.actions.some(action => action.kind === 'phase'),
).map(({ table }) => table));

const TOMBSTONE_FILTER_EDGES = TABLE_DECLARATIONS.flatMap(({ table, parents }) =>
  (parents ?? []).filter(edge => edge.tombstoneFilter).map(({ parent, join, where }) => ({
    table, parent, childColumns: Object.keys(join), parentColumns: Object.values(join), where: Object.entries(where ?? {}),
  })),
);

/** Removes every row of the `deleted` sessions from a table map, keeping their sessions and tombstones as the deletion itself does. */
async function dropDeletedSessionRows(tables: Map<string, Row[]>, deleted: ReadonlySet<string>,
  readInstruction: (row: Row) => Promise<string | null | undefined>): Promise<void> {
  const deletedTranscripts = new Set((tables.get('transcripts') ?? []).filter(row => deleted.has(identity(row.project_id, row.session_id)))
    .map(row => identity(row.project_id, row.transcript_id)));
  const deletedEvents = new Set((tables.get('events') ?? []).filter(row => deleted.has(identity(row.project_id, row.session_id)))
    .map(row => identity(row.project_id, row.event_id)));
  const deletedContent = (row: Row) => deleted.has(identity(row.project_id, row.session_id));
  const deletedPlans = new Set((tables.get('plans') ?? []).filter(deletedContent).map(row => identity(row.project_id, row.plan_key)));
  const deletedPrompts = new Set([
    ...(tables.get('event_refs') ?? []).filter(row => deletedContent(row) && row.kind === 'prompt').map(row => identity(row.project_id, row.record_id)),
    ...['session_prompts'].flatMap(table => (tables.get(table) ?? []).filter(deletedContent).map(row => identity(row.project_id, row.prompt_id))),
  ]);
  const deletedReceipts = new Set((tables.get('spore_injections') ?? []).filter(deletedContent).map(row => identity(row.project_id,row.id)));
  const erasedDedicatedRuns = new Set((tables.get('agent_runs') ?? []).filter(row =>
    erasesDedicatedRunPayload(row, session => deleted.has(identity(row.project_id, session)))).map(row => identity(row.project_id, row.id)));
  const erasedRunInstructions = new Set(erasedDedicatedRuns);
  const planRuns = new Map((tables.get('agent_runs') ?? []).filter(row =>
    planAssignmentSessions(row).some(session => deleted.has(identity(row.project_id, session)))).map(row => [identity(row.project_id, row.id), row]));
  for (const body of tables.get('run_bodies') ?? []) {
    if (body.body_kind !== 'instruction') continue;
    const key = identity(body.project_id, body.run_id);
    const run = planRuns.get(key);
    if (run === undefined) continue;
    const text = await readInstruction(body);
    if (text === undefined) continue;
    run.instruction = text;
    erasedRunInstructions.add(key);
  }
  // Index the original parents before filtering any tables.
  const tombstoneFilters = TOMBSTONE_FILTER_EDGES.flatMap(({ table, parent, childColumns, parentColumns, where }) => {
    if (!tables.get(table)?.length) return [];
    const keys = new Set((tables.get(parent) ?? []).filter(deletedContent)
      .map(row => JSON.stringify(parentColumns.map(column => row[column]))));
    return [{ table, matches: (row: Row) => where.every(([column, value]) => row[column] === value)
      && keys.has(JSON.stringify(childColumns.map(column => row[column]))) }];
  });
  for (const [table, rows] of tables) {
    if (table === 'session_tombstones') continue;
    const filters = tombstoneFilters.filter(filter => filter.table === table);
    tables.set(table, rows.filter(row => {
      const removed = deletedContent(row);
      if (removesSessionReference(table, row, session => deleted.has(identity(row.project_id, session)))) return false;
      if (table === 'run_bodies' && row.body_kind === 'instruction' && erasedRunInstructions.has(identity(row.project_id, row.run_id))) return false;
      if (erasedDedicatedRuns.has(identity(row.project_id, row.run_id))) {
        if (table === 'agent_reports') Object.assign(row, { summary: '', details: null, audit: null });
        if (table === 'run_bodies' && (row.body_kind === 'report_details' || row.body_kind === 'report_audit')) return false;
      }
      if (filters.some(filter => filter.matches(row))) return false;
      if (table === 'tags' && row.entity_kind === 'plan' && deletedPlans.has(identity(row.project_id, row.entity_id))) return false;
      if (table === 'storage_cleanup_omissions' && row.resource_kind === 'event' && deletedEvents.has(identity(row.project_id,row.resource_id))) return false;
      if (table === 'injection_served_items') {
        if (deletedReceipts.has(identity(row.project_id,row.receipt_id))) return false;
        if (removed) Object.assign(row,{ title:null, content_hash:null, session_id:null, unavailable:1 });
      }
      if (table === 'spores' && deletedPrompts.has(identity(row.project_id, row.prompt_id))) row.prompt_id = null;
      if (table === 'sessions') {
        if (removed) for (const column of ['title','summary','titled_at','titled_by','parent_session_id','parent_reason','launch_parent_session_id']) row[column] = null;
      }
      if ((REMOVED_SESSION_TABLES.has(table) && removed) || deletedTranscripts.has(identity(row.project_id, row.transcript_id))) return false;
      return true;
    }).map(row => {
      redactSessionReferences(table, row, session => deleted.has(identity(row.project_id, session)));
      return row;
    }));
  }
}

/** Every blob the rows of `tables` name. */
function blobsNamed(tables: Map<string, Row[]>): Set<string> {
  return new Set([...tables].flatMap(([table, rows]) => table === 'blobs' ? [] : rows.flatMap(row =>
    [...referencedBlobsOf(table, row), ...restoreBlobReferences(table, row)])).map(pair => identity(pair.projectId, pair.key)));
}

/**
 * Removes a deletion still in progress from a backup's snapshot: the rows of every session the snapshot's own tombstones
 * name, and the blobs only they named. An artifact then carries none of a deleted session's rows, whichever phase its job
 * stands in, and closure judges what remains.
 */
export async function excludeDeletedSnapshotRows(snapshot: ReadonlyMap<string, readonly Row[]>, blobs: BlobStore): Promise<ReadonlyMap<string, readonly Row[]>> {
  const deleted = new Set((snapshot.get('session_tombstones') ?? []).map(row => identity(row.project_id, row.session_id)));
  if (deleted.size === 0) return snapshot;
  const tables = new Map([...snapshot].map(([table, rows]) => [table, rows.map(row => ({ ...row }))]));
  const holds = new Map((tables.get('blobs') ?? []).map(row => [identity(row.project_id, row.key), row]));
  await excludeDeletedRows(tables, deleted, async row => {
    const held = holds.get(identity(row.project_id, row.key));
    if (held === undefined) throw new Error('The snapshot has no registration for a stored plan instruction');
    return readPlanInstruction(blobs, row, typeof held.generation === 'string' ? held.generation : null);
  });
  return tables;
}

async function readPlanInstruction(blobs: BlobStore, row: Row, generation: string | null): Promise<string> {
  if (typeof row.project_id !== 'string' || typeof row.key !== 'string' || typeof row.size !== 'number') {
    throw new Error('The stored plan instruction has no Project, key or size');
  }
  return readVerifiedContentText({ blobs }, blobObjectKey(row.project_id, row.key, generation), row.size, row.key);
}

async function excludeDeletedRows(tables: Map<string, Row[]>, deleted: ReadonlySet<string>,
  readInstruction: (row: Row) => Promise<string | null | undefined>): Promise<void> {
  const before = blobsNamed(tables);
  await dropDeletedSessionRows(tables, deleted, readInstruction);
  const after = blobsNamed(tables);
  const discarded = (project: unknown, key: unknown) => {
    const held = identity(project, key);
    return before.has(held) && !after.has(held);
  };
  tables.set('blobs', (tables.get('blobs') ?? []).filter(row => !discarded(row.project_id, row.key)));
  if (tables.has('raw_resources')) tables.set('raw_resources', tables.get('raw_resources')!.filter(row =>
    row.kind !== 'blob' || !discarded(row.project_id, row.resource_id)));
}

/** Excludes deleted session content before object closure and document planning. */
export async function excludeDeletedRestoreRows(db: RelationalStore, tables: Map<string, Row[]>, options: { blobs?: BlobStore; foreign: boolean }): Promise<RelationalStore> {
  const guarded = await restoreDeletionGuard(db);
  const sessions = new Map<string, Set<string>>();
  for (const [table, rows] of tables) for (const row of rows) {
    const project = row.project_id;
    if (typeof project !== 'string') continue;
    const refs = referencedSessions(table, row);
    if (typeof row.session_id === 'string') refs.push(row.session_id);
    if (refs.length === 0) continue;
    const ids = sessions.get(project) ?? new Set<string>();
    for (const id of refs) ids.add(id);
    sessions.set(project, ids);
  }
  const deleted = new Set((tables.get('session_tombstones') ?? []).map(row => identity(row.project_id, row.session_id)));
  for (const [project, ids] of sessions) for (const id of await tombstonedAmong(db, project, [...ids])) deleted.add(identity(project, id));
  if (deleted.size > 0) await excludeDeletedRows(tables, deleted, async row => {
    const { blobs, foreign } = options;
    if (typeof row.project_id !== 'string' || typeof row.run_id !== 'string' || typeof row.key !== 'string') {
      throw new Error('The stored plan instruction has no Project, run or key');
    }
    if (await hasMaskedInstruction(db, row.project_id, row.run_id)) return null;
    const held = await restoredInstructionGeneration(db, row.project_id, row.key);
    if (held === undefined && !foreign && !(await runsPresentAmong(db, row.project_id, [row.run_id])).has(row.run_id)) {
      return undefined; // The run retention filter decides whether this retired run is recoverable.
    }
    if (held === undefined || blobs === undefined) throw new Error('Restoring a stored plan instruction requires its registered bytes');
    return readPlanInstruction(blobs, row, held.generation);
  });
  const required = new Set([...tables].flatMap(([table, rows]) => table === 'blobs' ? [] : rows.flatMap(row => restoreBlobReferences(table, row)))
    .map(pair => identity(pair.projectId, pair.key)));
  tables.set('blobs', (tables.get('blobs') ?? []).filter(row => required.has(identity(row.project_id, row.key))));
  return guarded;
}

/** Every write compares the append-only tombstone frontier; its own inserts advance that frontier in the same transaction. */
async function restoreDeletionGuard(source: RelationalStore): Promise<RelationalStore> {
  let watermark = await readTombstoneFrontier(source);
  return guardedStore(source, {
    before: () => [tombstonesUnmoved(watermark)],
    after: () => [tombstoneFrontier()],
    observe: ([frontier]) => { watermark = (frontier!.results[0] as { watermark: number }).watermark; },
    refusal: error => { throw error; },
  });
}

const importProofColumns = new Map(TABLE_DECLARATIONS.map(({ table, objects }) => [
  table, (objects ?? []).flatMap(ref => ref.held === 'proof' && ref.importRequires ? [ref.column] : []),
]));

/** The Project blobs that an imported row requires at its destination. */
export function restoreBlobReferences(table: string, row: Readonly<Row>): BlobRef[] {
  if (table === 'registered_content_proofs' && isSessionPackProof(row)) return [];
  const projectId = row.project_id;
  if (typeof projectId !== 'string') return [];
  return [...referencedBlobsOf(table, row, 'required'), ...(importProofColumns.get(table) ?? []).flatMap(column => {
    const key = row[column];
    return typeof key === 'string' ? [{ projectId, key }] : [];
  })];
}
