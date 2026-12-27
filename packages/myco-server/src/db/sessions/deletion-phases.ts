import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { dedicatedRunReportsPhase } from '../runs/session-deletion-reports.js';
import { holderReleaseCandidatesSql } from '../storage/release-queue.js';
import { blobObjectKey } from '../../core/blob-objects.js';
import type { BlobStore, RelationalStore } from '../../core/adapters.js';
import { readVerifiedContentText } from '../../core/registered-content.js';
import { PLAN_ASSIGNMENT_CHANGED, planAssignmentSessions, redactPlanAssignment } from './deletion-plan-assignments.js';
import { BLOB_REFERENCES, blobReferenceColumn, kindFilter } from '../../core/blob-references.js';
import { BLOB_RESERVATION_TTL_MS } from '../../constants.js';
import { jsonKeys } from '../ddl.js';
import { assertion, read, refusalCode, rows, write, type Bound, type Statement } from '../index.js';
import type { BeforeWriteName, PagedSessionRedaction, SessionDeletionAction, SessionReference, SessionRoute } from '../table-declaration.js';
import { referenceAssignments, referenceMatch, runInstructionSessionSql, PLAN_ASSIGNMENT_TABLES, SESSION_REDACTIONS, SESSION_REMOVALS } from './deletion-references.js';
import { SESSION_DELETION_ORDER, TABLE_DECLARATIONS } from '../table-declarations.js';

/** Rows one deletion page removes from one table. */
export const DELETION_PAGE = 128;

/** Candidate that a deletion page records from the rows it is about to remove: the keys the decision then judges. */
export interface RecordedCandidate { project_id: string; key: string }

type KeyRow = Record<string, string | number>;
type ParentKeyRow = KeyRow & { parent_cursor: string };
type ParentPage = (db: RelationalStore, project: string, session: string, after: string) =>
  Promise<{ page: KeyRow[]; afterKey: string }>;

const deletionName = (table: string) => `deletion.${table.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())}`;
const SESSION_OWNED = 'r.session_id=?2';
const JSON_COLUMN = (position: number) => `json_extract(value,'$[${position}]')`;
/** The page's plans that this session still holds: one another session saved since the page was read is that session's, deleted or not. */
const plansLeaving = (columns: string) => `SELECT ${columns} FROM plans p WHERE (p.project_id,p.plan_key) IN (${jsonKeys(['project_id', 'plan_key'])}) AND p.session_id=?2`;
const tags = (name: string) => write<[keys: string, session: string]>({ name, sql: `DELETE FROM tags WHERE (project_id,entity_kind,entity_id) IN (${plansLeaving("p.project_id,'plan',p.plan_key")})` });
const contributors = (name: string) => write<[keys: string, session: string]>({ name, sql: `DELETE FROM plan_contributors WHERE (project_id,plan_key) IN (${plansLeaving('p.project_id,p.plan_key')})` });
/** A spore outlives its session and stops naming a prompt the deletion removes; `position` is the prompt's place in the key. */
const promptsLeaveSpores = (position: number) => (name: string) => write<[keys: string]>({ name, sql:
  `UPDATE spores SET prompt_id=NULL WHERE (project_id,prompt_id) IN (SELECT ${JSON_COLUMN(0)},${JSON_COLUMN(position)} FROM json_each(?1))` });
const eventRefPromptsLeaveSpores = (name: string) => write<[keys: string]>({ name, sql:
  `UPDATE spores SET prompt_id=NULL WHERE (project_id,prompt_id) IN (SELECT e.project_id,e.record_id FROM event_refs e
    WHERE (e.project_id,e.event_id) IN (SELECT ${JSON_COLUMN(0)},${JSON_COLUMN(1)} FROM json_each(?1)) AND e.kind='prompt' AND e.record_id IS NOT NULL)` });
const servedItems = (name: string) => write<[keys: string]>({ name, sql: `DELETE FROM injection_served_items
  WHERE (project_id,receipt_id) IN (SELECT ${JSON_COLUMN(0)},${JSON_COLUMN(2)} FROM json_each(?1))` });
const eventOmissions = (name: string) => write<[keys: string]>({ name, sql: `DELETE FROM storage_cleanup_omissions
  WHERE (project_id,resource_kind,resource_id) IN (SELECT ${JSON_COLUMN(0)},'event',${JSON_COLUMN(1)} FROM json_each(?1))` });

const rawParents = (TABLE_DECLARATIONS.find(({ table }) => table === 'raw_resources')?.parents ?? [])
  .flatMap(({ parent, where, tombstoneFilter }) => {
    if (!tombstoneFilter) return [];
    if (where?.kind === undefined) throw new Error(`Raw provenance under ${parent} needs a kind`);
    return [{ parent, kind: where.kind }];
  });
const rawResourceKeys = (kind: string) => `kind='${kind}' AND (project_id,resource_id) IN
  (SELECT ${JSON_COLUMN(0)},${JSON_COLUMN(1)} FROM json_each(?1))`;
const eventRawResources = (name: string) => write<[keys: string]>({ name, sql:
  `DELETE FROM raw_resources WHERE ${rawResourceKeys('event')}` });
const rawReferencesRemain = refusalCode('deletion_raw_references_remain');
const rawReferencesCleared = new Map<string, Statement<[keys: string], unknown, 'assertion'>>(rawParents.map(({ parent, kind }) => [parent,
  assertion<[keys: string]>({ name: `deletion.verifyRaw${parent}`, refusal: rawReferencesRemain,
    when: `NOT EXISTS (SELECT 1 FROM raw_resources WHERE ${rawResourceKeys(kind)})` }),
] as const));

type BeforeWrite = (keys: string, session: string) => Bound;
const ofPage = (define: (name: string) => Statement<[keys: string], never, 'write'>) => (name: string): BeforeWrite => {
  const statement = define(name);
  return keys => statement.bind(keys);
};
const ofSession = (define: (name: string) => Statement<[keys: string, session: string], never, 'write'>) => (name: string): BeforeWrite => {
  const statement = define(name);
  return (keys, session) => statement.bind(keys, session);
};
const beforeWrites = {
  tagsOfPlans: ofSession(tags),
  contributorsOfPlans: ofSession(contributors),
  promptsLeaveSpores: ofPage(promptsLeaveSpores(3)),
  eventRefPromptsLeaveSpores: ofPage(eventRefPromptsLeaveSpores),
  servedItemsOfReceipts: ofPage(servedItems),
  eventOmissions: ofPage(eventOmissions),
  eventRawResources: ofPage(eventRawResources),
} satisfies Record<BeforeWriteName, (name: string) => BeforeWrite>;

type PhaseAction = Extract<SessionDeletionAction, { kind: 'phase' }>;

/** The tables a phase covers and the session routes that reach them. */
export interface DeletionPhase {
  readonly name: string;
  readonly table: string;
  readonly redacts?: true;
  rewrite?: typeof preparePlanRun;
  remainingTerm(project: string, session: string): string;
  readonly scan?: Statement<[project: string, after: string, limit: number], KeyRow, 'read'>;
  readonly pages: readonly Statement<[project: string, session: string, limit: number], KeyRow, 'read'>[];
  readonly parentPage?: ParentPage;
  statements(keys: string, session: string, cutoff: number, now: number): { before: Bound[]; recorded: Array<Bound<RecordedCandidate>>; removed: Bound<{ removed: number }>; beforeRedaction?: Bound[]; after?: Bound };
}

const CUTOFF_DELAY = BLOB_RESERVATION_TTL_MS;

function throughJoin(route: Extract<SessionRoute, { kind: 'through' }>, child: string, parentFirst = false): string {
  return Object.entries(route.join).map(([column, parentColumn]) => {
    const left = `${child}.${column}`;
    const right = `t.${parentColumn}`;
    return parentFirst ? `${right}=${left}` : `${left}=${right}`;
  }).join(' AND ');
}

function parentPage(table: string, key: readonly string[], route: Extract<SessionRoute, { kind: 'through' }>,
  order: readonly [string, string], name: string): ParentPage {
  const childKey = declarationsByTable.get(table)?.key;
  const parentKey = declarationsByTable.get(route.parent)?.key;
  if (childKey?.length !== key.length || childKey.some((column, at) => column !== key[at])
    || parentKey?.length !== key.length || parentKey.some((column, at) => route.join[key[at]!] !== column)) {
    throw new Error(`${table} needs the parent key to page by the parent's order`);
  }
  const [column, tie] = [`t.${order[0]}`, `t.${order[1]}`];
  const from = `FROM ${route.parent} t CROSS JOIN ${table} r ON ${throughJoin(route, 'r')} WHERE (t.project_id,t.session_id)=(?1,?2)`;
  const keys = `r.${key.join(',r.')}`;
  const pageCursor = `json_array(${column},${tie}) AS parent_cursor`;
  const select = `SELECT ${keys},${pageCursor} ${from}`;
  const first = read<[project: string, session: string, limit: number], ParentKeyRow>({ name, sql:
    `${select} ORDER BY ${column},${tie} LIMIT ?3` });
  const afterColumn = "json_extract(?4,'$[0]')";
  const afterTie = "json_extract(?4,'$[1]')";
  // A lexicographic suffix starts with the remaining ties, then the later values.
  const ties = read<[project: string, session: string, limit: number, after: string], ParentKeyRow>({ name: `${name}Ties`, sql:
    `${select} AND ${column}=${afterColumn} AND ${tie}>${afterTie} ORDER BY ${tie} LIMIT ?3` });
  const later = read<[project: string, session: string, limit: number, after: string], ParentKeyRow>({ name: `${name}Later`, sql:
    `${select} AND ${column}>${afterColumn} ORDER BY ${column},${tie} LIMIT ?3` });
  return async (db, project, session, after) => {
    const held = await rows(db, after === '' ? first.bind(project, session, DELETION_PAGE) : ties.bind(project, session, DELETION_PAGE, after));
    if (after !== '' && held.length < DELETION_PAGE) {
      held.push(...await rows(db, later.bind(project, session, DELETION_PAGE - held.length, after)));
    }
    return { page: held.map(({ parent_cursor, ...row }) => row), afterKey: held.at(-1)?.parent_cursor ?? '' };
  };
}

function phase(table: string, spec: PhaseAction, route: SessionRoute, index: number): DeletionPhase {
  const owner = route.kind === 'through'
    ? `EXISTS(SELECT 1 FROM ${route.parent} t WHERE ${throughJoin(route, 'r', true)} AND t.session_id=?2)`
    : SESSION_OWNED;
  const name = deletionName(table);
  const keys = spec.key.join(',');
  const selection = `(${spec.key.map(column => `r.${column}`).join(',')}) IN (${jsonKeys(spec.key)})`;
  const references = BLOB_REFERENCES.filter(ref => ref.table === table);
  const recorded = references.map((ref, position) => {
    const column = blobReferenceColumn(ref, 'r');
    const generation = spec.generation === undefined ? '' : ` AND b.generation IS r.${spec.generation}`;
    // A blob still inside the upload grace may be a member's upload whose event has not arrived: its candidate waits out the grace as `*`.
    return write<[keys: string, session: string, cutoff: number, now: number], RecordedCandidate>({ name: `${name}Candidates${position}`, sql:
      `INSERT INTO blob_release_candidates(project_id,key,created_at,generation)
        SELECT b.project_id,b.key,CASE WHEN b.received_at<=?3 THEN ?4 ELSE b.received_at+(?4-?3) END,CASE WHEN b.received_at<=?3 THEN b.generation ELSE '*' END
        FROM ${table} r JOIN blobs b ON b.project_id=r.project_id AND b.key=${column}${generation}
        WHERE ${selection} AND ${owner} AND ${column} IS NOT NULL${kindFilter(ref).replace(' kind ', ' r.kind ')}
        ON CONFLICT(project_id,key) DO UPDATE SET generation=excluded.generation
        RETURNING project_id,key` });
  });
  const removal = write<[keys: string, session: string], { removed: number }>({ name: `${name}Remove`, sql:
    `DELETE FROM ${table} AS r WHERE ${selection} AND ${owner} RETURNING 1 AS removed` });
  const before = (typeof spec.before === 'string' ? [spec.before] : spec.before ?? [])
    .map(hook => beforeWrites[hook](`${name}Before${hook}`));
  const rawCheck = rawReferencesCleared.get(table);
  const orderBy = spec.pageOrder === undefined ? '' : ` ORDER BY ${spec.pageOrder}`;
  const pageName = `${name}Page${index}`;
  const pagedParent = route.kind === 'through' && route.pageBy !== undefined ? parentPage(table, spec.key, route, route.pageBy, pageName) : undefined;
  const pages = pagedParent === undefined ? [read<[project: string, session: string, limit: number], KeyRow>({ name: pageName, sql:
    route.kind === 'through'
      ? `SELECT r.${spec.key.join(',r.')} FROM ${route.parent} t CROSS JOIN ${table} r ON ${throughJoin(route, 'r')}
          WHERE t.project_id=?1 AND t.session_id=?2${orderBy} LIMIT ?3`
      : `SELECT ${keys} FROM ${table} WHERE project_id=?1 AND session_id=?2${orderBy} LIMIT ?3` })] : [];
  return {
    name: table, table, pages, parentPage: pagedParent,
    remainingTerm: (project, session) => route.kind === 'through'
      ? `EXISTS(SELECT 1 FROM ${route.parent} t CROSS JOIN ${table} s ON ${throughJoin(route, 's')} WHERE t.project_id=${project} AND t.session_id=${session} LIMIT 1)`
      : `EXISTS(SELECT 1 FROM ${table} WHERE project_id=${project} AND session_id=${session} LIMIT 1)`,
    statements: (keys, session, cutoff, now) => ({
      before: before.map(write => write(keys, session)),
      recorded: recorded.map(statement => statement.bind(keys, session, cutoff, now)),
      removed: removal.bind(keys, session),
      after: rawCheck?.bind(keys),
    }),
  };
}

const erasedRunBodies = `SELECT b.project_id,b.run_id,b.key FROM (${jsonKeys(['project_id','id'])}) page
  JOIN agent_runs r USING(project_id,id) JOIN run_bodies b ON (b.project_id,b.run_id)=(r.project_id,r.id)
  WHERE b.body_kind='instruction' AND ${runInstructionSessionSql('r')}=?2`;
const runBodyCandidates = write<[keys: string, session: string, now: number, cutoff: number], RecordedCandidate>({
  name: 'deletion.runInstructionCandidates',
  sql: `${holderReleaseCandidatesSql(`(${erasedRunBodies}) erased JOIN blobs b USING(project_id,key)`, '?3', '?4')} RETURNING project_id,key`,
});
const removeRunBodies = write<[keys: string, session: string]>({
  name: 'deletion.eraseRunInstructions', sql: `DELETE FROM run_bodies WHERE body_kind='instruction'
    AND (project_id,run_id) IN (SELECT project_id,run_id FROM (${erasedRunBodies}))`,
});

type PlanRun = { project_id: string; id: string; task: string; instruction: string | null; run_context: string | null };
const planRun = read<[keys: string], PlanRun>({ name: 'deletion.planRun', sql: `SELECT project_id,id,task,instruction,run_context
  FROM agent_runs WHERE (project_id,id) IN (${jsonKeys(['project_id','id'])}) AND task='curate-plans'` });
type MovedInstruction = { key: string; generation: string | null; size: number };
const movedInstruction = `SELECT b.key,bl.generation,b.size FROM run_bodies b
  JOIN blobs bl ON (bl.project_id,bl.key)=(b.project_id,b.key)
  WHERE b.project_id=?1 AND b.run_id=?2 AND b.body_kind='instruction' AND b.item_id=0`;
const moved = read<[project: string, run: string], MovedInstruction>({ name: 'deletion.movedPlanInstruction', sql: movedInstruction });
const instructionsUnmoved = assertion<[project: string, run: string, context: string | null, inline: string | null, key: string | null, generation: string | null]>({
  name: 'deletion.planInstructionUnchanged', refusal: refusalCode('deletion_moved_instruction_changed'),
  when: `EXISTS (SELECT 1 FROM agent_runs WHERE project_id=?1 AND id=?2 AND run_context IS ?3 AND instruction IS ?4)
    AND CASE WHEN ?5 IS NULL THEN NOT EXISTS (${movedInstruction})
      ELSE EXISTS (SELECT 1 FROM (${movedInstruction}) body WHERE body.key=?5 AND body.generation IS ?6) END`,
});
const rewritePlanRun = write<[project: string, run: string, context: string, instruction: string | null]>({
  name: 'deletion.rewritePlanRun', sql: `UPDATE agent_runs SET run_context=?3,instruction=?4,
    dispatch_spec=CASE WHEN status='${runStatus.key.pending}' THEN json_set(CASE WHEN json_valid(dispatch_spec) THEN dispatch_spec ELSE '{}' END,
      '$.${PLAN_ASSIGNMENT_CHANGED}',json('true')) ELSE dispatch_spec END WHERE project_id=?1 AND id=?2`,
});
const planBodyCandidates = write<[project: string, run: string, now: number, cutoff: number], RecordedCandidate>({
  name: 'deletion.planInstructionCandidates',
  sql: `${holderReleaseCandidatesSql("run_bodies held JOIN blobs b ON (b.project_id,b.key)=(held.project_id,held.key) AND held.project_id=?1 AND held.run_id=?2 AND held.body_kind='instruction' AND held.item_id=0", '?3', '?4')} RETURNING project_id,key`,
});
const removePlanBody = write<[project: string, run: string]>({ name: 'deletion.erasePlanInstruction',
  sql: "DELETE FROM run_bodies WHERE project_id=?1 AND run_id=?2 AND body_kind='instruction' AND item_id=0" });
async function preparePlanRun(db: RelationalStore, keys: string, session: string, now: number, blobs?: BlobStore) {
  const [prior] = await rows(db, planRun.bind(keys));
  if (prior === undefined || !planAssignmentSessions(prior).includes(session)) return;
  const { project_id: project, id: run } = prior;
  const [body] = await rows(db, moved.bind(project, run));
  let instruction = prior.instruction;
  if (body !== undefined) {
    if (blobs === undefined) throw new Error('Deleting a moved plan instruction requires the Deployment content store');
    instruction = await readVerifiedContentText({ blobs }, blobObjectKey(project, body.key, body.generation), body.size, body.key);
  }
  const revised = { ...prior, instruction };
  redactPlanAssignment(revised, [session]);
  return {
    before: [instructionsUnmoved.bind(project, run, prior.run_context, prior.instruction, body?.key ?? null, body?.generation ?? null)],
    recorded: body === undefined ? [] : [planBodyCandidates.bind(project, run, now, RESERVATION_CUTOFF(now))],
    beforeRedaction: body === undefined ? [] : [removePlanBody.bind(project, run)],
    write: rewritePlanRun.bind(project, run, revised.run_context!, revised.instruction),
  };
}

function referencePhase(table: string, key: readonly string[], actions: readonly PagedSessionRedaction[], removals: readonly SessionReference[]): DeletionPhase {
  const columns = key.join(',');
  const references = [...actions.map(({ reference }) => reference), ...removals];
  const planAssignments = PLAN_ASSIGNMENT_TABLES.has(table);
  const match = (project: string, session: string) =>
    references.map(reference => `project_id=${project} AND ${referenceMatch(reference, session)}${planAssignments ? " AND task IS NOT 'curate-plans'" : ''}`);
  const scan = planAssignments ? read<[project: string, after: string, limit: number], KeyRow>({
    name: 'deletion.planAssignmentsPage', sql: `SELECT project_id,id FROM agent_runs INDEXED BY idx_agent_runs_plan_deletion
      WHERE project_id=?1 AND task='curate-plans' AND id>?2 ORDER BY id LIMIT ?3`,
  }) : undefined;
  const pages = match('?1', '?2').map((where, index) =>
    read<[project: string, session: string, limit: number], KeyRow>({ name: `${deletionName(table)}RedactPage${index}`,
      sql: `SELECT ${columns} FROM ${table} WHERE ${where} LIMIT ?3` }));
  const held = `(${columns}) IN (${jsonKeys(key)})`;
  const removal = removals.length === 0 ? undefined : write<[keys: string, session: string], { removed: number }>({
    name: `${deletionName(table)}RemoveReferences`,
    sql: `DELETE FROM ${table} WHERE ${held} AND (${removals.map(ref => `(${referenceMatch(ref, '?2')})`).join(' OR ')}) RETURNING 1 AS removed`,
  });
  const runs = table === 'agent_runs';
  const erased = `${runInstructionSessionSql('agent_runs')}=?2`;
  const payload = runs ? `,instruction=CASE WHEN ${erased} THEN NULL ELSE instruction END` : '';
  const assignments = referenceAssignments(actions, ref => referenceMatch(ref, '?2'),
    runs ? {
      dispatch_spec: `CASE WHEN ${erased} THEN json_set(CASE WHEN json_valid(dispatch_spec) THEN dispatch_spec ELSE '{}' END,'$.sessionDeleted',json('true')) ELSE dispatch_spec END`,
    } : {});
  const redact = actions.length === 0 ? undefined : write<[keys: string, session: string], { removed: number }>({
    name: `${deletionName(table)}Redact`,
    sql: `UPDATE ${table} SET ${assignments}${payload} WHERE ${held}${planAssignments ?
      ` AND (${references.map(ref => `(${referenceMatch(ref, '?2')})`).join(' OR ')})` : ''} RETURNING 0 AS removed`,
  });
  return {
    name: table, table, pages, scan, rewrite: planAssignments ? preparePlanRun : undefined, redacts: redact === undefined ? undefined : true,
    remainingTerm: (project, session) => match(project, session).map(where =>
      `EXISTS (SELECT 1 FROM ${table} WHERE ${where} LIMIT 1)`).join(' OR '),
    statements: (keys, session, cutoff, now) => ({
      before: removal !== undefined && redact !== undefined ? [removal.bind(keys, session)] : [],
      recorded: runs ? [runBodyCandidates.bind(keys, session, now, cutoff)] : [],
      beforeRedaction: runs ? [removeRunBodies.bind(keys, session)] : [],
      removed: (redact ?? removal)!.bind(keys, session),
    }),
  };
}

const declarationsByTable = new Map(TABLE_DECLARATIONS.map(declaration => [declaration.table, declaration]));

export const DELETION_PHASES: readonly DeletionPhase[] = SESSION_DELETION_ORDER.map((table, index) => {
  const declaration = declarationsByTable.get(table);
  const references = SESSION_REDACTIONS.get(table);
  const removals = SESSION_REMOVALS.get(table);
  if (declaration !== undefined && (references !== undefined || removals !== undefined)) return referencePhase(table, declaration.key, references ?? [], removals ?? []);
  const deletion = declaration?.sessionDeletion;
  if (deletion?.kind === 'actions' && deletion.actions.some(action => action.kind === 'redactDedicatedRunReports')) return dedicatedRunReportsPhase();
  const action = deletion?.kind === 'actions' ? deletion.actions.find(action => action.kind === 'phase') : undefined;
  if (declaration?.scope.kind !== 'session' || action === undefined) {
    throw new Error(`${table} in SESSION_DELETION_ORDER needs a session scope and a deletion phase`);
  }
  return phase(table, action, declaration.scope.route, index);
});

/** Reference tables whose objects are released by run retirement. */
const RUN_OWNED_REFERENCE_TABLES = new Set(TABLE_DECLARATIONS
  .filter(({ scope }) => scope.kind === 'run' && scope.retire === 'body')
  .map(({ table }) => table));

/** Every reference catalogue table records candidates through session deletion or run retirement. */
function assertBlobReferencesRouted(references: readonly { table: string }[]): void {
  const covered = new Set(SESSION_DELETION_ORDER);
  for (const { table } of references) if (!covered.has(table) && !RUN_OWNED_REFERENCE_TABLES.has(table)) throw new Error(`no route from a session to blob references in ${table}`);
}
assertBlobReferencesRouted(BLOB_REFERENCES);

export const RESERVATION_CUTOFF = (now: number): number => now - CUTOFF_DELAY;
