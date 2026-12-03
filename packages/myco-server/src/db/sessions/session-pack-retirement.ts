import { BLOB_RESERVATION_TTL_MS, SESSION_PACK_FORMAT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { PackManifest } from '../../core/session-pack-snapshot.js';
import { assertion, commit, first, read, refusalCode, refused, rows, write } from '../index.js';
import { RESTORE_RUNNING_SQL } from '../recovery/restore-jobs.js';
import { HOLD_OPEN, holderReleaseCandidatesSql, RELEASE_PAGE } from '../storage/release-queue.js';

type Key = [project: string, pack: string];
type SnapshotPack = PackManifest & { verified_parts: number; updated_at: number };
const scope = (p: string) => `${p}.project_id=?1 AND ${p}.pack_id=?2`;
const untombstoned = `NOT EXISTS (SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(p.project_id,p.session_id))`;
const retirementAvailable = `NOT ${HOLD_OPEN} AND NOT ${RESTORE_RUNNING_SQL}`;
const retiringPacks = `FROM session_packs p WHERE ${retirementAvailable} AND ${untombstoned}`;
const retirementMoved = refusalCode('session_pack_retirement_moved');

const pending = read<[], { pending: number }>({
  name: 'sessionPacks.retirementPending',
  sql: `SELECT 1 AS pending ${retiringPacks} LIMIT 1`,
});
export const packRetirementPending = async (db: RelationalStore) => await first(db, pending.bind()) !== null;

const page = read<[limit: number], { project_id: string; pack_id: string; session_id: string }>({
  name: 'sessionPacks.retirementPage',
  sql: `SELECT p.project_id,p.pack_id,p.session_id ${retiringPacks} ORDER BY p.project_id,p.pack_id LIMIT ?1`,
});
export const packRetirementPage = (db: RelationalStore, limit: number) => rows(db, page.bind(limit));

const canRetire = assertion<[...Key, session: string]>({
  name: 'sessionPacks.canRetire',
  refusal: retirementMoved,
  when: `EXISTS(SELECT 1 ${retiringPacks} AND ${scope('p')} AND p.session_id=?3)`,
});
const markRetiring = write<Key>({
  name: 'sessionPacks.markRetiring',
  sql: `UPDATE session_packs AS p SET stale=1,stale_reason='abandoned' WHERE ${scope('p')} AND p.stale=0`,
});

const snapshotMismatch = write<[...Key, session: string, generation: number, revision: number, contentRevision: number | null,
  manifest: string | null, parts: number, verified: number, updated: number, now: number]>({
  name: 'sessionPacks.markSnapshotMismatch',
  sql: `UPDATE session_packs AS p SET stale=1,stale_reason='mismatch',updated_at=?11
    WHERE ${scope('p')} AND ${untombstoned} AND p.state='verified' AND p.stale=0 AND p.format_version=${SESSION_PACK_FORMAT}
      AND (p.session_id,p.generation,p.transition_revision,p.parts,p.verified_parts,p.updated_at)=(?3,?4,?5,?8,?9,?10)
      AND p.content_revision IS ?6 AND p.manifest_digest IS ?7`,
});

/** Marks the exact pack revision seen by the snapshot, after its read has finished. */
export const markSnapshotPackMismatch = (db: RelationalStore, pack: SnapshotPack, now: number) =>
  commit(db, snapshotMismatch.bind(pack.project_id, pack.pack_id, pack.session_id, pack.generation, pack.transition_revision,
    pack.content_revision, pack.manifest_digest, pack.parts, pack.verified_parts, pack.updated_at, now));

const retirePage = `SELECT q.part_no,q.project_id,q.session_id,q.source_id,q.blob_key FROM session_pack_parts q
  WHERE ${scope('q')} ORDER BY q.part_no LIMIT ${RELEASE_PAGE}`;
const record = write<[...Key, now: number, cutoff: number]>({
  name: 'sessionPacks.recordPartCandidates',
  sql: holderReleaseCandidatesSql(`(${retirePage}) q JOIN registered_content_proofs p
      ON p.project_id=q.project_id AND p.session_id=q.session_id AND p.source_kind='session-pack'
      AND p.source_id=q.source_id AND p.key=q.blob_key
    JOIN blobs b ON b.project_id=p.project_id AND b.key=p.key AND b.generation IS p.generation`, '?3', '?4'),
});
const proofs = write<Key>({
  name: 'sessionPacks.dropPartProofs',
  sql: `DELETE FROM registered_content_proofs WHERE project_id=?1 AND source_kind='session-pack'
    AND (source_id,key) IN (SELECT source_id,blob_key FROM (${retirePage}))`,
});
const parts = write<Key>({
  name: 'sessionPacks.dropParts',
  sql: `DELETE FROM session_pack_parts WHERE ${scope('session_pack_parts')}
    AND part_no IN (SELECT part_no FROM (${retirePage}))`,
});
const noParts = `NOT EXISTS(SELECT 1 FROM session_pack_parts q WHERE ${scope('q')})`;
const recordHot = write<[...Key, now: number, session: string]>({
  name: 'sessionPacks.recordHot', sql: `UPDATE session_temperature AS t SET temperature='hot',revision=revision+1,pack_id=NULL,changed_at=?3
    WHERE ${scope('t')} AND t.session_id=?4 AND ${noParts}`,
});
const retire = write<Key, { stale_reason: string; parts: number }>({
  name: 'sessionPacks.retire', sql: `DELETE FROM session_packs WHERE ${scope('session_packs')} AND stale=1 AND ${noParts}
    RETURNING stale_reason,parts`,
});

/** Retires one release page, with proofs removed only after their candidates are recorded. */
export async function retirePackPage(db: RelationalStore, pack: { project_id: string; pack_id: string; session_id: string }, now: number) {
  const k: Key = [pack.project_id, pack.pack_id];
  try {
    const [, , , , , , retired] = await commit(db, canRetire.bind(...k, pack.session_id), markRetiring.bind(...k),
      record.bind(...k, now, now - BLOB_RESERVATION_TTL_MS), proofs.bind(...k), parts.bind(...k),
      recordHot.bind(...k, now, pack.session_id), retire.bind(...k));
    return retired.results[0] ?? null;
  } catch (error) {
    if (refused(error, retirementMoved)) return null;
    throw error;
  }
}
