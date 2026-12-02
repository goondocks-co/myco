import { BLOB_RESERVATION_TTL_MS, SESSION_PACK_FORMAT } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, first, write } from '../index.js';
import { holderReleaseCandidatesSql, RELEASE_PAGE } from '../storage/release-queue.js';
import { enqueuePackRecheckSql, PACK_FAILURE_TABLE, PACK_MISMATCH, PACK_RECHECK_DELAY_MS, packReceiptBehindSql } from './session-pack-recheck-schema.js';
import { recordPackFailureSql } from './session-pack-rechecks.js';
import { sessionPackMoved, type SessionPack } from './session-packs.js';

type Key = [project: string, pack: string];
type Reason = 'format' | 'mismatch' | 'abandoned';
const key = (pack: SessionPack): Key => [pack.project_id, pack.pack_id];
const scope = (p: string) => `${p}.project_id=?1 AND ${p}.pack_id=?2`;
const untombstoned = `NOT EXISTS (SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(p.project_id,p.session_id))`;
const stalePack = assertion<Key>({
  name: 'sessionPacks.stalePack', refusal: sessionPackMoved,
  when: `EXISTS(SELECT 1 FROM session_packs p WHERE ${scope('p')} AND p.stale=1 AND ${untombstoned})`,
});
const markable = `${scope('p')} AND p.stale=0 AND ${untombstoned}
  AND ((?3='format' AND p.format_version<${SESSION_PACK_FORMAT})
    OR (?3<>'format' AND (p.state,p.parts,p.verified_parts)=(?5,?6,?7)))`;
type Mark = [...Key, reason: Reason, now: number, state: SessionPack['state'] | null, parts: number | null, verified: number | null];
const mark = write<Mark, { stale_reason: Reason }>({
  name: 'sessionPacks.markStale',
  sql: `UPDATE session_packs AS p SET stale=1,stale_reason=?3,updated_at=?4 WHERE ${markable} RETURNING stale_reason`,
});
export const markPackStale = (db: RelationalStore, pack: SessionPack, reason: Reason, now: number) =>
  first(db, mark.bind(...key(pack), reason, now, pack.state, pack.parts, pack.verified_parts));
export const markOldPack = (db: RelationalStore, project: string, pack: string, now: number) =>
  first(db, mark.bind(project, pack, 'format', now, null, null, null));

const snapshotMismatch = write<[...Key, session: string, generation: number, revision: number, contentRevision: number | null,
  manifest: string | null, parts: number, verified: number, updated: number, now: number]>({
  name: 'sessionPacks.markSnapshotMismatch',
  sql: `UPDATE session_packs AS p SET stale=1,stale_reason='mismatch',updated_at=?11
    WHERE ${scope('p')} AND ${untombstoned} AND p.state='verified' AND p.stale=0 AND p.format_version=${SESSION_PACK_FORMAT}
      AND (p.session_id,p.generation,p.transition_revision,p.parts,p.verified_parts,p.updated_at)=(?3,?4,?5,?8,?9,?10)
      AND p.content_revision IS ?6 AND p.manifest_digest IS ?7`,
});

/** Marks the exact pack revision seen by the snapshot, after its read has finished. */
export const markSnapshotPackMismatch = (db: RelationalStore, pack: SessionPack, now: number) =>
  commit(db, snapshotMismatch.bind(...key(pack), pack.session_id, pack.generation, pack.transition_revision,
    pack.content_revision ?? null, pack.manifest_digest, pack.parts, pack.verified_parts, pack.updated_at, now));

const defect = write<[...Mark, code: string]>({
  name: 'sessionPacks.recordRetiringDefect',
  sql: recordPackFailureSql(`SELECT p.project_id,p.session_id,p.format_version,p.generation,0,?8
    FROM session_packs p WHERE ${markable}`),
});

export async function markPackDefect(db: RelationalStore, pack: SessionPack, code: string, now: number) {
  const args: Mark = [...key(pack), 'abandoned', now, pack.state, pack.parts, pack.verified_parts];
  const [, marked] = await commit(db, defect.bind(...args, code), mark.bind(...args));
  return marked.results[0] ?? null;
}

const defer = write<[...Key, now: number, updated: number, part: number, verified: number], { updated_at: number }>({
  name: 'sessionPacks.defer', sql: `UPDATE session_packs AS p SET updated_at=?3 WHERE ${scope('p')} AND p.stale=0
    AND p.updated_at=?4 AND p.updated_at<?3 AND (p.parts,p.verified_parts)=(?5,?6)
    AND ${untombstoned} RETURNING updated_at`,
});

/** Gives the next work page a chance while this pack waits for its material to settle. */
export const deferPack = (db: RelationalStore, pack: SessionPack, now: number) =>
  first(db, defer.bind(...key(pack), now, pack.updated_at, pack.parts, pack.verified_parts));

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
const parts = write<Key, { part_no: number }>({
  name: 'sessionPacks.dropParts',
  sql: `DELETE FROM session_pack_parts WHERE ${scope('session_pack_parts')}
    AND part_no IN (SELECT part_no FROM (${retirePage})) RETURNING part_no`,
});
const empty = assertion<Key>({
  name: 'sessionPacks.noRetiringParts', refusal: sessionPackMoved,
  when: `NOT EXISTS(SELECT 1 FROM session_pack_parts q WHERE ${scope('q')})`,
});
const recordMismatch = write<[...Key, retryAfter: number]>({
  name: 'sessionPacks.recordMismatchFailure',
  sql: `INSERT INTO ${PACK_FAILURE_TABLE}(project_id,session_id,format_version,generation,retry_after,error_code)
    SELECT p.project_id,p.session_id,p.format_version,p.generation,?3,NULL FROM session_packs p
      WHERE ${scope('p')} AND p.stale=1 AND p.stale_reason='mismatch' AND ${untombstoned}
    ON CONFLICT(project_id,session_id) DO UPDATE SET
      error_code=CASE WHEN ${PACK_FAILURE_TABLE}.format_version=excluded.format_version THEN
        COALESCE(${PACK_FAILURE_TABLE}.error_code,
          CASE WHEN ${PACK_FAILURE_TABLE}.generation=excluded.generation THEN '${PACK_MISMATCH}' END) END,
      format_version=excluded.format_version,generation=excluded.generation,retry_after=excluded.retry_after
    WHERE ${PACK_FAILURE_TABLE}.format_version<=excluded.format_version`,
});
const requeue = write<[...Key, checkAt: number]>({
  name: 'sessionPacks.recheckRetired',
  sql: enqueuePackRecheckSql(`SELECT p.project_id,p.session_id,
    CASE WHEN p.stale_reason='mismatch' AND f.error_code IS NULL THEN MAX(?3,COALESCE(f.retry_after,0)) ELSE ?3 END,
    CASE WHEN f.error_code IS NOT NULL THEN 'defect' WHEN p.stale_reason='mismatch' THEN 'mismatch' ELSE 'retired' END,
    f.error_code,CASE WHEN f.error_code IS NULL THEN 0 ELSE f.format_version END,
    CASE WHEN p.stale_reason='mismatch' AND f.error_code IS NULL THEN ${PACK_RECHECK_DELAY_MS} ELSE 0 END
    FROM session_packs p JOIN sessions s USING(project_id,session_id)
    LEFT JOIN ${PACK_FAILURE_TABLE} f ON (f.project_id,f.session_id)=(p.project_id,p.session_id) AND f.format_version=${SESSION_PACK_FORMAT}
    WHERE ${scope('p')} AND p.stale=1 AND ${untombstoned} AND ${packReceiptBehindSql('s')}`),
});
const retire = write<Key, { session_id: string; stale_reason: NonNullable<SessionPack['stale_reason']>; parts: number }>({
  name: 'sessionPacks.retire', sql: `DELETE FROM session_packs WHERE ${scope('session_packs')} AND stale=1
    RETURNING session_id,stale_reason,parts`,
});
const recordHot = write<[...Key, now: number, session: string]>({
  name: 'sessionPacks.recordHot', sql: `UPDATE session_temperature AS t SET temperature='hot',revision=revision+1,pack_id=NULL,changed_at=?3
    WHERE t.project_id=?1 AND t.pack_id=?2 AND t.session_id=?4 AND t.temperature IN ('hot','packed')
    AND NOT EXISTS(SELECT 1 FROM session_packs p WHERE ${scope('p')})`,
});

/** Retires one release page, with proofs removed only after their candidates are recorded. */
export async function retirePackPage(db: RelationalStore, pack: SessionPack, now: number) {
  const k = key(pack);
  const [, , , page] = await commit(db, stalePack.bind(...k), record.bind(...k, now, now - BLOB_RESERVATION_TTL_MS),
    proofs.bind(...k), parts.bind(...k));
  if (page.results.length === RELEASE_PAGE) return null;
  const [, , , , retired] = await commit(db, stalePack.bind(...k), empty.bind(...k),
    recordMismatch.bind(...k, now + PACK_RECHECK_DELAY_MS), requeue.bind(...k, now),
    retire.bind(...k), recordHot.bind(...k, now, pack.session_id));
  return retired.results[0]!;
}
