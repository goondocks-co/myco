import { curationConsiderationWrite } from './curation-answer.js';
import type { RelationalStore } from '../../core/adapters.js';
import { capabilityOnSql, curationEnabledAtSql } from '../../db/settings/admission.js';
import { curationChangeSql } from '../curation-changes.js';
import { commitNamed, first, read, readSet, rows, write } from '../index.js';
import { IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { CURATION_MAX_FAILURES } from '../runs/pull-policy.js';
import type { CurationSeedMember, CurationWork } from './curation-work.js';

/** Which spores deserve a curation run: the changed-Project walk, one Project's seed pass, and the current view of each candidate. */
const clockRow = read<[], { after_project: string }>({ name: 'curationDiscovery.clock', sql: 'SELECT after_project FROM spore_curation_clock WHERE id=1' });
const setClock = write<[project: string]>({ name: 'curationDiscovery.setClock', sql: 'UPDATE spore_curation_clock SET after_project=?1 WHERE id=1' });
const clearDirtyWrite = write<[project: string]>({ name: 'curationDiscovery.clearDirty', sql: 'UPDATE spore_curation_changes SET dirty=0 WHERE project_id=?1' });

export const readCurationClock = async (db: RelationalStore): Promise<string> => (await first(db, clockRow.bind()))!.after_project;
export const advanceCurationClock = (db: RelationalStore, project: string): Promise<unknown> => rows(db, setClock.bind(project));
export const clearCurationDirty = (db: RelationalStore, project: string): Promise<unknown> => rows(db, clearDirtyWrite.bind(project));

const enabledRow = read<[project: string], { enabled: number }>({ name: 'curationDiscovery.enabled', sql: `SELECT ${capabilityOnSql('?1', "'spore_curation'")} AS enabled` });
const floorRow = read<[project: string], { floor: number | null }>({
  name: 'curationDiscovery.floor',
  sql: `SELECT CASE WHEN ${curationEnabledAtSql('?1')} IS NULL THEN NULL ELSE 0 END AS floor`,
});
const IN_FLIGHT = `EXISTS (SELECT 1 FROM agent_runs r WHERE r.project_id=w.project_id AND r.id=w.run_id AND r.${IN_FLIGHT_RUN_STATUSES})`;
type OpenWork = CurationWork & { live: number };
const openWork = read<[project: string, now: number, maxFailures: number], OpenWork>({
  name: 'curationDiscovery.openWork',
  sql: `SELECT w.*,${IN_FLIGHT} AS live FROM spore_curation_work w INDEXED BY idx_curation_due
    WHERE w.project_id=?1 AND w.due_at IS NOT NULL AND (w.failures=0 OR w.due_at<=?2 OR w.failures>=?3 OR ${IN_FLIGHT}) LIMIT 1`,
});
const frontierRow = read<[project: string], { revision: number; pending_at: number | null }>({ name: 'curationDiscovery.frontier', sql: 'SELECT revision,pending_at FROM spore_curation_changes WHERE project_id=?1' });
interface CurationCursor { after_at: number; after_id: string; pass_revision: number; active: number; priority_at: number; history_complete: number; history_at: number; history_id: string }
const cursorRow = read<[project: string], CurationCursor>({ name: 'curationDiscovery.cursor', sql: 'SELECT after_at,after_id,pass_revision,active,priority_at,history_complete,history_at,history_id FROM spore_curation_cursor WHERE project_id=?1' });

interface CurationProjectState {
  enabled: boolean;
  open: OpenWork | null;
  frontier: { revision: number; pending_at: number | null } | null;
  cursor: CurationCursor | null;
  floor: number | null;
}

/** Everything one discovery pass decides from, read in one batch. */
export async function readCurationProjectState(db: RelationalStore, project: string, now: number): Promise<CurationProjectState> {
  const [enabled, open, frontier, cursor, floor] = await readSet(db, enabledRow.bind(project), openWork.bind(project, now, CURATION_MAX_FAILURES), frontierRow.bind(project), cursorRow.bind(project), floorRow.bind(project));
  const held = cursor[0] ?? null, seen = frontier[0] ?? null;
  const changedDuringHistory = held?.active === 1 && held.after_at < held.priority_at
    && seen !== null && seen.pending_at !== null && seen.revision > held.pass_revision;
  return { enabled: enabled[0]!.enabled === 1, open: open[0] ?? null, frontier: seen, cursor: changedDuringHistory ? null : held, floor: floor[0]!.floor };
}

const passStartSql = (admission = '1'): string => `SELECT
    CASE WHEN p.history_complete=1 THEN ?1 ELSE MAX(?1,COALESCE(${curationEnabledAtSql('?2')},0)) END AS after_at,
    '' AS after_id,c.revision AS pass_revision,1 AS active,
    CASE WHEN p.history_complete=1 THEN 0 ELSE MAX(?1,COALESCE(${curationEnabledAtSql('?2')},0)) END AS priority_at,
    COALESCE(p.history_complete,0) AS history_complete,
    MIN(?1,COALESCE(p.history_at,0)) AS history_at,
    CASE WHEN ?1<=COALESCE(p.history_at,0) THEN '' ELSE COALESCE(p.history_id,'') END AS history_id
  FROM spore_curation_changes c LEFT JOIN spore_curation_cursor p ON p.project_id=c.project_id
  WHERE c.project_id=?2 AND c.revision=?3 AND (${admission})`;
const passStart = read<[start: number, project: string, revision: number], CurationCursor>({
  name: 'curationDiscovery.passStart', sql: passStartSql(),
});
/** The next scheduled cursor projected without advancing discovery state. */
export const readCurationPassStart = (db: RelationalStore, options: { project: string; start: number; revision: number }) =>
  first(db, passStart.bind(options.start, options.project, options.revision));
const beginCursor = write<[start: number, project: string, revision: number], CurationCursor>({
  name: 'curationDiscovery.beginCursor',
  sql: `INSERT INTO spore_curation_cursor(project_id,after_at,after_id,pass_revision,active,priority_at,history_complete,history_at,history_id)
    SELECT ?2,after_at,after_id,pass_revision,active,priority_at,history_complete,history_at,history_id
    FROM (${passStartSql('c.dirty=1 AND (p.project_id IS NULL OR p.active=0 OR c.pending_at IS NOT NULL)')}) WHERE 1
    ON CONFLICT(project_id) DO UPDATE SET after_at=excluded.after_at,after_id=excluded.after_id,pass_revision=excluded.pass_revision,
      active=excluded.active,priority_at=excluded.priority_at,history_at=excluded.history_at,history_id=excluded.history_id
    RETURNING after_at,after_id,pass_revision,active,priority_at,history_complete,history_at,history_id`,
});
const clearPending = write<[project: string, revision: number, start: number]>({
  name: 'curationDiscovery.clearPending',
  sql: `UPDATE spore_curation_changes SET pending_at=NULL WHERE project_id=?1 AND revision=?2 AND EXISTS
    (SELECT 1 FROM spore_curation_cursor WHERE project_id=?1 AND active=1 AND pass_revision=?2 AND after_at>=?3 AND after_id='')`,
});

/** Starts a seed pass at this frontier, or answers null when another pass or a newer change got there first. */
export async function beginCurationPass(db: RelationalStore, project: string, start: number, revision: number): Promise<CurationCursor | null> {
  const committed = await commitNamed(db, { cursor: beginCursor.bind(start, project, revision), pending: clearPending.bind(project, revision, start) });
  return committed.cursor.results[0] ?? null;
}

type CurationSeed = { id: string; revision: number; stamp: number };
const SEED_STAMP = 'COALESCE(updated_at,created_at)';
const seedPageSql = ({ position, before }: { position: 'at' | 'after'; before: string | null }): string => `SELECT id,revision,${SEED_STAMP} AS stamp FROM spores INDEXED BY idx_spores_curation_seek
  WHERE project_id=?1 AND status='active' AND ${SEED_STAMP}${position === 'at' ? '=?2 AND id>?3' : '>?2'}${before === null ? '' : ` AND ${SEED_STAMP}<${before}`}
  ORDER BY ${SEED_STAMP},id LIMIT ${position === 'at' ? '?4' : '?3'}`;
const seedsAtStamp = read<[project: string, stamp: number, afterId: string, limit: number], CurationSeed>({
  name: 'curationDiscovery.seedsAtStamp', sql: seedPageSql({position:'at',before:null}),
});
const seedsAfterStamp = read<[project: string, stamp: number, limit: number], CurationSeed>({
  name: 'curationDiscovery.seedsAfterStamp', sql: seedPageSql({position:'after',before:null}),
});
const historicalAtStamp = read<[project: string, stamp: number, afterId: string, limit: number, before: number], CurationSeed>({
  name: 'curationDiscovery.historicalAtStamp', sql: seedPageSql({position:'at',before:'?5'}),
});
const historicalAfterStamp = read<[project: string, stamp: number, limit: number, before: number], CurationSeed>({
  name: 'curationDiscovery.historicalAfterStamp', sql: seedPageSql({position:'after',before:'?4'}),
});

/** Changed seeds precede the historical walk; a new frontier interrupts that walk on the next wake. */
export async function readCurationSeeds(db: RelationalStore, project: string, cursor: Pick<CurationCursor, 'after_at' | 'after_id' | 'priority_at' | 'history_at' | 'history_id'>, limit: number): Promise<CurationSeed[]> {
  const page = async (stamp: number, afterId: string, size: number, before: number | null) => {
    const [tied, later] = await readSet(db,
      before === null ? seedsAtStamp.bind(project, stamp, afterId, size) : historicalAtStamp.bind(project, stamp, afterId, size, before),
      before === null ? seedsAfterStamp.bind(project, stamp, size) : historicalAfterStamp.bind(project, stamp, size, before));
    return [...tied, ...later].slice(0, size);
  };
  if (cursor.priority_at === 0) return page(cursor.after_at, cursor.after_id, limit, null);
  if (cursor.after_at < cursor.priority_at) return page(cursor.after_at, cursor.after_id, limit, cursor.priority_at);
  const recent = await page(cursor.after_at, cursor.after_id, limit, null);
  return recent.length === limit ? recent : [...recent, ...await page(cursor.history_at, cursor.history_id, limit - recent.length, cursor.priority_at)];
}

export interface CurationSeedState {
  id: string; acked: number | null; receipt_id: string | null; updated_at: number | null; neighbor_mean: number | null; neighbor_std: number | null;
  /** The revision last searched without finding a group, and when. */
  alone_revision: number | null; alone_at: number | null;
}
const seedStates = read<[project: string, modelKey: string, seeds: string], CurationSeedState>({
  name: 'curationDiscovery.seedStates',
  sql: `SELECT seed.value AS id,(SELECT a.revision FROM spore_curation_receipts a WHERE a.project_id=?1 AND a.spore_id=seed.value) AS acked,
      r.id AS receipt_id,r.updated_at,r.neighbor_mean,r.neighbor_std,k.revision AS alone_revision,k.considered_at AS alone_at
    FROM json_each(?3) seed
    LEFT JOIN spore_curation_considerations k ON k.project_id=?1 AND k.spore_id=seed.value AND k.outcome='no_group'
    LEFT JOIN embedding_versions v ON v.project_id=?1 AND v.type='spore' AND v.record_id=seed.value
    LEFT JOIN embedding_receipts r INDEXED BY idx_embedding_receipts_source ON r.project_id=v.project_id AND r.model_key=?2 AND r.type=v.type AND r.record_id=v.record_id AND r.revision=v.revision AND r.ready=1`,
});

/** Each seed's curation receipt, ready vector and last search without a group, keyed by seed. */
export async function readCurationSeedStates(db: RelationalStore, project: string, modelKey: string, seeds: readonly string[]): Promise<Map<string, CurationSeedState>> {
  if (seeds.length === 0) return new Map();
  return new Map((await rows(db, seedStates.bind(project, modelKey, JSON.stringify(seeds)))).map(state => [state.id, state]));
}

interface CurationReceiptHit { id: string; record_id: string; revision: string; neighbor_mean: number | null; neighbor_std: number | null }
/** How many neighbours a seed's gate looks at, and so how many vector receipts one lookup names. */
export const CURATION_GATE_NEIGHBORS = 16;
const VECTOR_SLOTS = Array.from({ length: CURATION_GATE_NEIGHBORS }, (_, index) => `?${index + 3}`).join(',');
const receiptsByVector = read<[project: string, modelKey: string, ...ids: (string | null)[]], CurationReceiptHit>({
  name: 'curationDiscovery.receiptsByVector',
  sql: `SELECT id,record_id,revision,neighbor_mean,neighbor_std FROM embedding_receipts INDEXED BY idx_embedding_receipts_spore
    WHERE project_id=?1 AND model_key=?2 AND ready=1 AND type='spore' AND id IN (${VECTOR_SLOTS})`,
});
export const readCurationVectorReceipts = (db: RelationalStore, project: string, modelKey: string, ids: readonly string[]): Promise<CurationReceiptHit[]> =>
  ids.length === 0 ? Promise.resolve([]) : rows(db, receiptsByVector.bind(project, modelKey, ...Array.from({ length: CURATION_GATE_NEIGHBORS }, (_, index) => ids[index] ?? null)));

type CurationNeighbourRow = { id: string; revision: number; reviewed: number };
const neighbours = read<[project: string, hits: string], CurationNeighbourRow>({
  name: 'curationDiscovery.neighbours',
  sql: `SELECT s.id,s.revision,CASE WHEN ack.revision=s.revision THEN 1 ELSE 0 END AS reviewed
    FROM json_each(?2) hit CROSS JOIN spores s ON s.project_id=?1 AND s.id=json_extract(hit.value,'$.id')
    LEFT JOIN spore_curation_receipts ack ON ack.project_id=s.project_id AND ack.spore_id=s.id
    WHERE +s.status='active'
      AND EXISTS (SELECT 1 FROM embedding_versions WHERE project_id=s.project_id AND type='spore' AND record_id=s.id AND revision=json_extract(hit.value,'$.revision'))
      AND NOT EXISTS (SELECT 1 FROM spore_curation_owners WHERE project_id=s.project_id AND spore_id=s.id)`,
});

/** The named vector hits still current, unowned and at the revision their vector holds. */
export function readCurationNeighbours(db: RelationalStore, project: string, hits: readonly { record_id: string; revision: string }[]): Promise<CurationNeighbourRow[]> {
  if (hits.length === 0) return Promise.resolve([]);
  return rows(db, neighbours.bind(project, JSON.stringify(hits.map(hit => ({ id: hit.record_id, revision: hit.revision })))));
}

const offerWork = write<[project: string, key: string, members: string, at: number], { cluster_key: string }>({
  name: 'curationDiscovery.offerWork',
  sql: `INSERT OR IGNORE INTO spore_curation_work(project_id,cluster_key,members,due_at) SELECT ?1,?2,?3,?4
    WHERE NOT EXISTS (SELECT 1 FROM json_each(?3) j LEFT JOIN spores s ON s.project_id=?1 AND s.id=json_extract(j.value,'$.id') AND +s.status='active' AND s.revision=json_extract(j.value,'$.revision') WHERE s.id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM json_each(?3) j CROSS JOIN spore_curation_owners o ON o.project_id=?1 AND o.spore_id=json_extract(j.value,'$.id'))
    RETURNING cluster_key`,
});
const offerOwners = write<[project: string, key: string, members: string]>({
  name: 'curationDiscovery.offerOwners',
  sql: `INSERT OR IGNORE INTO spore_curation_owners(project_id,spore_id,cluster_key) SELECT ?1,json_extract(j.value,'$.id'),?2 FROM json_each(?3) j
    WHERE EXISTS (SELECT 1 FROM spore_curation_work WHERE project_id=?1 AND cluster_key=?2 AND decision IS NULL AND due_at IS NOT NULL)`,
});

const wakeLeftOut = write<[project: string, spores: string]>({
  name: 'curationDiscovery.wakeLeftOut',
  sql: "DELETE FROM spore_curation_considerations WHERE project_id=?1 AND outcome='no_group' AND spore_id IN (SELECT value FROM json_each(?2))",
});

interface OfferedCluster { key: string; members: readonly CurationSeedMember[]; /** Close notes the group had no room for: the next walk searches them again. */ leftOut?: readonly string[] }

/** Records a new assignment and its exclusive ownership in one commit; false when a member moved on or another group owns one. */
export async function offerCurationCluster(db: RelationalStore, project: string, { key, members, leftOut = [] }: OfferedCluster, now: number): Promise<boolean> {
  const encoded = JSON.stringify(members);
  const committed = await commitNamed(db, { work: offerWork.bind(project, key, encoded, now), owners: offerOwners.bind(project, key, encoded), considered: curationConsiderationWrite({ project, members, outcome: 'offered', at: now }),
    leftOut: leftOut.length === 0 ? [] : [wakeLeftOut.bind(project, JSON.stringify(leftOut))] });
  return committed.work.results.length === 1;
}

const advanceCursor = write<[stamp: number, id: string, active: number, project: string, pass: number, afterAt: number, afterId: string, completed: number]>({
  name: 'curationDiscovery.advanceCursor',
  sql: `UPDATE spore_curation_cursor SET after_at=?1,after_id=?2,active=?3,
    history_at=CASE WHEN priority_at>0 AND ?1<priority_at THEN ?1 ELSE history_at END,
    history_id=CASE WHEN priority_at>0 AND ?1<priority_at THEN ?2 ELSE history_id END,history_complete=CASE WHEN ?3=0 AND ?8=1 THEN 1 ELSE history_complete END WHERE project_id=?4 AND pass_revision=?5 AND active=1 AND after_at=?6 AND after_id=?7`,
});
const CHECKPOINT = (project: string, pass: string, stamp: string, id: string) => `EXISTS (SELECT 1 FROM spore_curation_cursor WHERE project_id=${project} AND active=0 AND pass_revision=${pass} AND after_at=${stamp} AND after_id=${id})`;
const deferredChange = write<[project: string, deferredAt: number, pass: number, stamp: number, id: string]>({
  name: 'curationDiscovery.deferredChange',
  sql: curationChangeSql('?1', '?2', CHECKPOINT('?1', '?3', '?4', '?5')).replace(/;$/, ''),
});
const finishedChange = write<[pass: number, project: string, stamp: number, id: string]>({
  name: 'curationDiscovery.finishedChange',
  sql: `UPDATE spore_curation_changes SET dirty=CASE WHEN revision=?1 THEN 0 ELSE 1 END WHERE project_id=?2 AND ${CHECKPOINT('?2', '?1', '?3', '?4')}`,
});

interface CurationPassProgress {
  project: string;
  pass: number;
  from: { after_at: number; after_id: string };
  to: { stamp: number; id: string };
  /** The pass found nothing more to do from this page. */
  finished: boolean;
  /** A vector is still applying: the pass stops here and the frontier returns to this instant. */
  deferredAt: number | null;
}

/** Saves a seed page's position; a finished pass rests unless the frontier moved while it ran. */
export async function commitCurationProgress(db: RelationalStore, progress: CurationPassProgress): Promise<void> {
  const { project, pass, from, to, finished, deferredAt } = progress;
  await commitNamed(db, {
    cursor: advanceCursor.bind(to.stamp, to.id, finished ? 0 : 1, project, pass, from.after_at, from.after_id, finished && deferredAt === null ? 1 : 0),
    change: deferredAt !== null ? [deferredChange.bind(project, deferredAt, pass, to.stamp, to.id)]
      : finished ? [finishedChange.bind(pass, project, to.stamp, to.id)] : [],
  });
}
