import { SESSION_PACK_FORMAT } from '../../constants.js';
import type { SessionPackIdentity, SessionPackPartDirectory } from '../../content/session-pack.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { DerivedContentSource, VerifiedContent } from '../../core/registered-content.js';
import { assertion, commit, commitNamed, first, read, refusalCode, rows, write } from '../index.js';
import { packCursor, readPackKey } from './session-pack-rows.js';
import { restoredPackReadySql, type SessionPack } from './session-packs.js';

type PackKey = [project: string, pack: string];
type Progress = [...PackKey, session: string, state: SessionPack['state'], generation: number, revision: number, parts: number,
  verified: number, owner: string | null, kind: string | null, name: string | null, manifest: string | null];
export const sessionPackMoved = refusalCode('session_pack_moved');
const incomplete = refusalCode('session_pack_incomplete');

export const packIdentity = (pack: SessionPack): SessionPackIdentity => ({
  project: pack.project_id, session: pack.session_id, generation: pack.generation, revision: pack.transition_revision, pack: pack.pack_id,
});

const packKey = (pack: SessionPack): PackKey => [pack.project_id, pack.pack_id];
const scope = (alias: string) => `${alias}.project_id=?1 AND ${alias}.pack_id=?2`;
const transition = (pack: string, t: string) =>
  `(${t}.project_id,${t}.session_id,${t}.pack_id)=(${pack}.project_id,${pack}.session_id,${pack}.pack_id)`;
const live = (pack: string) => `NOT EXISTS (SELECT 1 FROM session_tombstones z
  WHERE (z.project_id,z.session_id)=(${pack}.project_id,${pack}.session_id))`;

const progress = (pack: SessionPack): Progress => {
  const cursor = packCursor(pack);
  return [...packKey(pack), pack.session_id, pack.state, pack.generation, pack.transition_revision, pack.parts, pack.verified_parts,
    cursor?.[0] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, pack.manifest_digest];
};
const matchesProgress = (s: string[]) => `EXISTS(SELECT 1 FROM session_packs p JOIN session_temperature t ON ${transition('p', 't')}
  JOIN session_documents d ON (d.project_id,d.session_id)=(p.project_id,p.session_id)
  WHERE (p.project_id,p.pack_id,p.session_id,p.state,p.generation,p.transition_revision,p.parts,p.verified_parts)=
    (${s.slice(0, 8).join(',')}) AND p.after_owner IS ${s[8]} AND p.after_kind IS ${s[9]} AND p.after_name IS ${s[10]}
    AND p.manifest_digest IS ${s[11]} AND p.stale=0 AND p.format_version=${SESSION_PACK_FORMAT}
    AND t.revision=p.transition_revision AND t.temperature='hot' AND d.generation=p.generation AND ${live('p')})`;
const numberedProgress = Array.from({ length: 12 }, (_, index) => `?${index + 1}`);
const continuing = assertion<Progress>({
  name: 'sessionPacks.progressUnchanged', refusal: sessionPackMoved, when: matchesProgress(numberedProgress),
});

const restoredReady = assertion<[project: string, session: string, generation: number]>({
  name: 'sessionPacks.restoredReady', refusal: sessionPackMoved, when: restoredPackReadySql('?1', '?2', '?3'),
});
const verificationGuards = (pack: SessionPack) => [
  continuing.bind(...progress(pack)),
  ...(pack.state === 'restored' ? [restoredReady.bind(pack.project_id, pack.session_id, pack.generation)] : []),
];

export interface StoredPackPart extends SessionPackPartDirectory {
  sourceId: string;
  state: 'uploading' | 'stored';
  proved: 0 | 1;
  generation: string | null;
}

const proofJoin = (part: string, p: string) => `${p}.project_id=${part}.project_id AND ${p}.source_kind='session-pack'
  AND ${p}.source_id=${part}.source_id AND ${p}.session_id=${part}.session_id
  AND ${p}.event_id=${part}.source_id AND ${p}.envelope_hash=${part}.source_id
  AND ${p}.key=${part}.blob_key AND ${p}.digest=${p}.key AND ${p}.size=${part}.stored_bytes AND ${p}.durable=1`;
const registered = (part: string) => `SELECT p.generation FROM registered_content_proofs p
  JOIN blobs b ON b.project_id=p.project_id AND b.key=p.key AND b.generation IS p.generation AND b.size=p.size
  WHERE ${proofJoin(part, 'p')}`;
const directory = `q.part_no AS part,q.blob_key AS blobKey,q.stored_bytes AS storedBytes,q.decoded_bytes AS decodedBytes,
  q.decoded_digest AS decodedDigest,q.entry_rows AS entryRows,q.total_rows AS totalRows,q.first_key AS firstKey,q.last_key AS lastKey,
  q.source_id AS sourceId,q.state,EXISTS(${registered('q')}) AS proved,(${registered('q')}) AS generation`;

const partAt = read<[...PackKey, part: number], StoredPackPart>({
  name: 'sessionPacks.partAt', sql: `SELECT ${directory} FROM session_pack_parts q WHERE ${scope('q')} AND q.part_no=?3`,
});
const allParts = read<PackKey, StoredPackPart>({
  name: 'sessionPacks.directory', sql: `SELECT ${directory} FROM session_pack_parts q WHERE ${scope('q')} ORDER BY q.part_no`,
});

export const packPartAt = (db: RelationalStore, pack: SessionPack, part: number) => first(db, partAt.bind(...packKey(pack), part));
export const packDirectory = (db: RelationalStore, pack: SessionPack) => rows(db, allParts.bind(...packKey(pack)));

type PartKey = [...PackKey, part: number, session: string, source: string, blob: string, bytes: number, decoded: string];
const heldPart = (s: string[], state: StoredPackPart['state'], alias: string) =>
  `(${alias}.project_id,${alias}.pack_id,${alias}.part_no,${alias}.session_id,${alias}.source_id,${alias}.blob_key,
    ${alias}.stored_bytes,${alias}.decoded_digest)=(${s.join(',')}) AND ${alias}.state='${state}'`;
const partKey = (pack: SessionPack, part: StoredPackPart): PartKey =>
  [...packKey(pack), part.part, pack.session_id, part.sourceId, part.blobKey, part.storedBytes, part.decodedDigest];
const numberedPart = Array.from({ length: 8 }, (_, index) => `?${index + 1}`);

/** Both the reservation and publication require the same pack progress and the exact uploading holder. */
export function packUploadGuard(pack: SessionPack, part: StoredPackPart) {
  const parameters = (prefix: string, count: number) => Array.from({ length: count }, (_, n) => `${prefix}${n}`);
  const p = parameters('a', numberedProgress.length);
  const q = parameters('b', numberedPart.length);
  return {
    sql: `EXISTS(SELECT 1 FROM (SELECT ${[...p, ...q].map(a => `? AS ${a}`).join(',')})
      WHERE ${matchesProgress(p)} AND EXISTS(SELECT 1 FROM session_pack_parts q WHERE ${heldPart(q, 'uploading', 'q')}))`,
    params: [...progress(pack), ...partKey(pack, part)],
  };
}

type Hold = [...PartKey, decodedBytes: number, entries: number, totals: number, first: string, last: string, owner: string];
const holdPart = write<Hold>({
  name: 'sessionPacks.holdPart',
  sql: `INSERT INTO session_pack_parts(project_id,pack_id,part_no,session_id,source_id,blob_key,stored_bytes,decoded_digest,
      decoded_bytes,entry_rows,total_rows,first_key,last_key,last_owner,state)
    VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,'uploading')
    ON CONFLICT(project_id,pack_id,part_no) DO UPDATE SET blob_key=excluded.blob_key,stored_bytes=excluded.stored_bytes
    WHERE session_pack_parts.state='uploading' AND session_pack_parts.decoded_digest=excluded.decoded_digest
      AND NOT EXISTS(${registered('session_pack_parts')})`,
});
const storePart = write<PartKey>({
  name: 'sessionPacks.storePart',
  sql: `UPDATE session_pack_parts AS q SET state='stored' WHERE ${heldPart(numberedPart, 'uploading', 'q')}`,
});
const provedPart = assertion<[...PartKey, generation: string | null]>({
  name: 'sessionPacks.provedPart', refusal: sessionPackMoved,
  when: `EXISTS(SELECT 1 FROM session_pack_parts q WHERE ${heldPart(numberedPart, 'uploading', 'q')}
    AND EXISTS(SELECT 1 FROM (${registered('q')}) r WHERE r.generation IS ?9))`,
});
const advancePart = write<[...PackKey, owner: string, kind: string | null, name: string | null, entries: number, totals: number,
  decoded: number, stored: number, now: number], SessionPack>({
  name: 'sessionPacks.advancePart',
  sql: `UPDATE session_packs SET after_owner=?3,after_kind=?4,after_name=?5,totals_through=?3,parts=parts+1,
    entry_rows=entry_rows+?6,total_rows=total_rows+?7,decoded_bytes=decoded_bytes+?8,stored_bytes=stored_bytes+?9,updated_at=?10
    WHERE ${scope('session_packs')} AND state='producing' AND stale=0 RETURNING *`,
});

export function packPartSourceId(pack: SessionPack, part: number) {
  const { session, generation, revision, pack: id } = packIdentity(pack);
  return `pack:${session}:${generation}:${revision}:${id}:${part}`;
}

export function packPartSource(pack: SessionPack, part: number, token: string): DerivedContentSource {
  const { project, session } = packIdentity(pack);
  const source = packPartSourceId(pack, part);
  return { projectId: project, sessionId: session, tokenId: token, sourceKind: 'session-pack',
    resourceId: source, eventId: source, envelopeHash: source };
}

async function hold(db: RelationalStore, pack: SessionPack, part: SessionPackPartDirectory) {
  if (pack.state !== 'producing' || part.part !== pack.parts) throw new Error('session_pack_invalid_part');
  const sourceId = packPartSourceId(pack, part.part);
  const [owner] = readPackKey(part.lastKey);
  const [, , result] = await commit(db, continuing.bind(...progress(pack)),
    holdPart.bind(...packKey(pack), part.part, pack.session_id, sourceId, part.blobKey, part.storedBytes, part.decodedDigest,
      part.decodedBytes, part.entryRows, part.totalRows, part.firstKey, part.lastKey, owner), partAt.bind(...packKey(pack), part.part));
  return result.results[0]!;
}

async function store(db: RelationalStore, pack: SessionPack, part: StoredPackPart, content: VerifiedContent, now: number) {
  if (pack.state !== 'producing' || part.part !== pack.parts) throw new Error('session_pack_invalid_part');
  if (content.key !== part.blobKey || content.size !== part.storedBytes || content.digest !== content.key)
    throw new Error('session_pack_registration_mismatch');
  const [owner, kind = null, name = null] = readPackKey(part.lastKey);
  const key = partKey(pack, part);
  const [, , , result] = await commit(db, continuing.bind(...progress(pack)), provedPart.bind(...key, content.generation), storePart.bind(...key),
    advancePart.bind(...packKey(pack), owner, kind, name, part.entryRows, part.totalRows, part.decodedBytes, part.storedBytes, now));
  return result.results[0]!;
}

const directoryClosed = assertion<[...PackKey, count: number]>({
  name: 'sessionPacks.directoryClosed', refusal: incomplete,
  when: `(SELECT COUNT(*) FROM session_pack_parts q WHERE ${scope('q')})=?3 AND NOT EXISTS(
    SELECT 1 FROM session_pack_parts q WHERE ${scope('q')}
    AND (q.part_no>=?3 OR q.state<>'stored' OR NOT EXISTS(${registered('q')})))`,
});
const seal = write<[...PackKey, digest: string, now: number], SessionPack>({
  name: 'sessionPacks.seal',
  sql: `UPDATE session_packs SET state='produced',manifest_digest=?3,produced_at=?4,updated_at=?4
    WHERE ${scope('session_packs')} AND state='producing' AND stale=0 RETURNING *`,
});
const advanceVerification = write<[...PackKey, now: number], SessionPack>({
  name: 'sessionPacks.verifyPart',
  sql: `UPDATE session_packs SET verified_parts=verified_parts+1,updated_at=?3 WHERE ${scope('session_packs')}
    AND state IN ('produced','restored') AND stale=0 AND verified_parts<parts RETURNING *`,
});
const verifiedPartStands = assertion<[...PartKey, generation: string | null]>({
  name: 'sessionPacks.verifiedPartStands', refusal: sessionPackMoved,
  when: `EXISTS(SELECT 1 FROM session_pack_parts q WHERE ${heldPart(numberedPart, 'stored', 'q')}
    AND EXISTS(SELECT 1 FROM (${registered('q')}) r WHERE r.generation IS ?9))`,
});
const verificationComplete = assertion<PackKey>({
  name: 'sessionPacks.verificationComplete', refusal: incomplete,
  when: `EXISTS(SELECT 1 FROM session_packs WHERE ${scope('session_packs')} AND verified_parts=parts)`,
});
const verify = write<[...PackKey, now: number]>({
  name: 'sessionPacks.verify',
  sql: `UPDATE session_packs SET state='verified',verified_at=?3,updated_at=?3 WHERE ${scope('session_packs')}
    AND state IN ('produced','restored') AND stale=0 AND verified_parts=parts`,
});
const recordPacked = write<[...PackKey, now: number, session: string]>({
  name: 'sessionPacks.recordPacked', sql: `UPDATE session_temperature AS t SET temperature='packed',revision=revision+1,changed_at=?3
    WHERE t.project_id=?1 AND t.pack_id=?2 AND t.session_id=?4 AND EXISTS(SELECT 1 FROM session_packs p WHERE ${scope('p')}
      AND ${transition('p', 't')} AND p.state='verified' AND p.stale=0 AND t.revision=p.transition_revision AND t.temperature='hot')`,
});

/** Each transition commits only against the pack progress and live ownership its caller observed. */
export const packParts = {
  hold, store,
  async seal(db: RelationalStore, pack: SessionPack, digest: string, now: number) {
    if (pack.state !== 'producing') throw new Error('session_pack_invalid_state');
    const key = packKey(pack);
    const [, , result] = await commit(db, continuing.bind(...progress(pack)), directoryClosed.bind(...key, pack.parts), seal.bind(...key, digest, now));
    return result.results[0]!;
  },
  async verifiedPart(db: RelationalStore, pack: SessionPack, part: StoredPackPart, now: number) {
    if ((pack.state !== 'produced' && pack.state !== 'restored') || part.part !== pack.verified_parts || part.part >= pack.parts)
      throw new Error('session_pack_invalid_part');
    const { advanced } = await commitNamed(db, { guards: verificationGuards(pack),
      part: verifiedPartStands.bind(...partKey(pack, part), part.generation),
      advanced: advanceVerification.bind(...packKey(pack), now) });
    return advanced.results[0]!;
  },
  async verify(db: RelationalStore, pack: SessionPack, now: number) {
    if (pack.state !== 'produced' && pack.state !== 'restored') throw new Error('session_pack_invalid_state');
    const key = packKey(pack);
    await commit(db, ...verificationGuards(pack), verificationComplete.bind(...key), directoryClosed.bind(...key, pack.parts),
      verify.bind(...key, now), recordPacked.bind(...key, now, pack.session_id));
  },
};
