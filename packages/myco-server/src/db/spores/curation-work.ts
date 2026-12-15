import type { RelationalStore } from '../../core/adapters.js';
import { curationChangeSql } from '../curation-changes.js';
import { CLAIM_SELECTION_REFUSED } from '../runs/claim-refusals.js';
import { assertion, commitNamed, first, read, write, type Bound } from '../index.js';

/** One curation assignment: the row a run holds, and the commit that settles it. */
export interface CurationMember { id: string; revision: number }
export interface CurationWork {
  cluster_key: string; members: string; final_members: string | null; read_bytes: number; due_at: number | null;
  failures: number; run_id: string | null; decision: string | null; write_refusal: string | null;
}
export type CurationSeedMember = CurationMember & { closeness: number };

/** An assignment's members in slot `members` beside what the Project holds of each now. */
export const heldMembersSql = (project: string, members: string): string => `SELECT json_extract(j.value,'$.id') AS id,json_extract(j.value,'$.revision') AS expected,s.status,s.revision
    FROM json_each(${members}) j LEFT JOIN spores s ON s.project_id=${project} AND s.id=json_extract(j.value,'$.id')`;
/** A held member that is gone, retired or changed since it was assigned. */
export const MEMBER_MOVED = "(status IS NULL OR status<>'active' OR revision<>expected)";

/** A claim hands out its members' words only while every one of them is still as it was read. */
export const claimedMembersCurrent = assertion<[project: string, members: string]>({
  name: 'curation.claimedMembersCurrent', refusal: CLAIM_SELECTION_REFUSED,
  with: `WITH held AS (${heldMembersSql('?1', '?2')})`, when: `NOT EXISTS (SELECT 1 FROM held WHERE ${MEMBER_MOVED})`,
});

const workRow = read<[project: string, key: string], CurationWork>({ name: 'curation.work', sql: 'SELECT * FROM spore_curation_work WHERE project_id=?1 AND cluster_key=?2' });
export const readCurationWork = (db: RelationalStore, project: string, key: string): Promise<CurationWork | null> => first(db, workRow.bind(project, key));

const WORK_OPEN = `EXISTS (SELECT 1 FROM spore_curation_work WHERE project_id=?1 AND cluster_key=?2 AND decision IS NULL AND run_id IS ?3)`;
type CloseSlots = [project: string, key: string, run: string | null];
const reviewedMembersSql = (selection:string):string=>`COALESCE(${selection},(SELECT members FROM spore_curation_work WHERE project_id=?1 AND cluster_key=?2 AND run_id IS ?3))`;

const closeReceipts = write<[...CloseSlots, members: string|null]>({
  name: 'curation.closeReceipts',
  sql: `INSERT INTO spore_curation_receipts(project_id,spore_id,revision,cluster_key)
    SELECT ?1,json_extract(j.value,'$.id'),json_extract(j.value,'$.revision'),?2 FROM json_each(${reviewedMembersSql('?4')}) j WHERE ${WORK_OPEN}
    ON CONFLICT(project_id,spore_id) DO UPDATE SET revision=excluded.revision,cluster_key=excluded.cluster_key`,
});
const closeOwners = write<CloseSlots>({ name: 'curation.closeOwners', sql: `DELETE FROM spore_curation_owners WHERE project_id=?1 AND cluster_key=?2 AND ${WORK_OPEN}` });
const closeDirty = write<[...CloseSlots, members: string]>({
  name: 'curation.closeDirty',
  sql: curationChangeSql('?1', `(SELECT COALESCE(MIN(COALESCE(s.updated_at,s.created_at)),0) FROM json_each(?4) j CROSS JOIN spores s ON s.project_id=?1 AND s.id=json_extract(j.value,'$.id'))`, WORK_OPEN).replace(/;$/, ''),
});
const closeWork = write<[decision: string, reason: string, at: number, reviewed: string|null, project: string, key: string, run: string | null], { cluster_key: string }>({
  name: 'curation.closeWork',
  sql: `UPDATE spore_curation_work SET decision=?1,reason=?2,decided_at=?3,due_at=NULL,final_members=COALESCE(?4,members),write_refusal=NULL
    WHERE project_id=?5 AND cluster_key=?6 AND decision IS NULL AND run_id IS ?7 RETURNING cluster_key`,
});

export interface CurationClose {
  projectId: string;
  work: Pick<CurationWork, 'cluster_key' | 'run_id' | 'members'>;
  decision: string;
  reason: string;
  now: number;
  /** Final members taking a receipt; omitted means the assignment's current stored members. A seed left out remains eligible. */
  reviewed?: readonly CurationMember[];
}

/**
 * Settle one assignment. Every statement holds only while the assignment is still open under this run, and the decision lands last, so a close that loses to
 * another moves nothing. A `changed` close marks the Project for rediscovery from the seeds' earliest stamp.
 */
export function curationCloseWrites(close: CurationClose): { receipts: Bound; dirty: Bound[]; owners: Bound; work: Bound<{ cluster_key: string }, 'write'> } {
  const { projectId, work, decision, reason, now, reviewed } = close;
  const key = work.cluster_key, run = work.run_id;
  const encoded = reviewed===undefined?null:JSON.stringify(reviewed.map(({ id, revision }) => ({ id, revision })));
  return {
    receipts: closeReceipts.bind(projectId, key, run, encoded),
    dirty: decision === 'changed' ? [closeDirty.bind(projectId, key, run, work.members)] : [],
    owners: closeOwners.bind(projectId, key, run),
    work: closeWork.bind(decision, reason, now, encoded, projectId, key, run),
  };
}

/** Whether this close settled the assignment; false when the assignment had already moved on. */
export async function commitCurationClose(db: RelationalStore, close: CurationClose): Promise<boolean> {
  return (await commitNamed(db, curationCloseWrites(close))).work.results.length === 1;
}
