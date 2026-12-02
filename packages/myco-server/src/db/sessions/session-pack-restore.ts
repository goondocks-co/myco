import type { RelationalStore } from '../../core/adapters.js';
import type { PortablePack } from '../../core/session-pack-snapshot.js';
import { utf8 } from '../../hash.js';
import { assertion, commit, first, read, refusalCode, refused, write, type Bound } from '../index.js';
import { verifiedContentProofSql } from '../storage/content-source.js';
import { claimedPackRecheck } from './session-pack-rechecks.js';
import { PACK_FAILURE_TABLE } from './session-pack-recheck-schema.js';

const destinationOwnsPack = refusalCode('restore_session_pack_conflict');
const objectsAbsent = refusalCode('restore_session_pack_registration_missing');
const proofConflict = refusalCode('restore_session_pack_proof_conflict');
const failedAtDestination = refusalCode('restore_session_pack_failed_at_destination');
const liveSession = `EXISTS(SELECT 1 FROM sessions WHERE (project_id,session_id)=(?1,?2))
  AND NOT EXISTS(SELECT 1 FROM session_tombstones WHERE (project_id,session_id)=(?1,?2))`;

const temperature = write<[project: string, session: string, revision: number, changedAt: number]>({
  name: 'sessionPacks.restoreTemperature',
  sql: `INSERT INTO session_temperature(project_id,session_id,temperature,revision,pack_id,changed_at)
    SELECT ?1,?2,'hot',?3,NULL,?4 WHERE ${liveSession}
    ON CONFLICT(project_id,session_id) DO NOTHING RETURNING session_id`,
});

export function restorePackTemperature(row: Readonly<Record<string, unknown>>) {
  const { project_id, session_id, revision, changed_at } = row;
  if (typeof project_id !== 'string' || typeof session_id !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision)
    || revision < 1 || typeof changed_at !== 'number' || !Number.isSafeInteger(changed_at)) return null;
  return temperature.bind(project_id, session_id, revision, changed_at);
}

type PackKey = [project: string, session: string, pack: string];
const free = assertion<PackKey>({
  name: 'sessionPacks.restoreUnowned', refusal: destinationOwnsPack,
  when: `${liveSession}
    AND EXISTS(SELECT 1 FROM session_temperature WHERE (project_id,session_id)=(?1,?2) AND temperature='hot' AND pack_id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM session_packs WHERE (project_id,session_id)=(?1,?2))
    AND NOT EXISTS(SELECT 1 FROM session_packs WHERE (project_id,pack_id)=(?1,?3))
    AND NOT EXISTS(SELECT 1 FROM session_pack_parts WHERE (project_id,pack_id)=(?1,?3))`,
});
const noFailure = assertion<[project: string, session: string, generation: number, format: number]>({
  name: 'sessionPacks.restoreGenerationAllowed', refusal: failedAtDestination,
  when: `NOT EXISTS(SELECT 1 FROM ${PACK_FAILURE_TABLE} WHERE (project_id,session_id,generation,format_version)=(?1,?2,?3,?4))`,
});
const alreadyHeld = read<[...PackKey, manifest: string], { held: number }>({
  name: 'sessionPacks.restoreAlreadyHeld',
  sql: `SELECT 1 AS held FROM session_packs WHERE (project_id,session_id,pack_id,manifest_digest)=(?1,?2,?3,?4)
    AND state IN ('restored','verified') AND stale=0`,
});

type Directory = [...PackKey, parts: string];
const field = (name: keyof PortablePack['parts'][number]) => `(d.value ->> '$.${name}')`;
const directory = 'json_each(?4) d';
const registered = `FROM ${directory} JOIN blobs b ON (b.project_id,b.key,b.size)=(?1,${field('blobKey')},${field('storedBytes')})`;
const available = assertion<Directory>({
  name: 'sessionPacks.restoreObjectsHeld', refusal: objectsAbsent,
  when: `(SELECT count(*) ${registered})=(SELECT count(*) FROM ${directory}) AND ?2 IS NOT NULL AND ?3 IS NOT NULL`,
});
const parts = write<Directory>({
  name: 'sessionPacks.restoreParts',
  sql: `INSERT INTO session_pack_parts(project_id,session_id,pack_id,part_no,blob_key,source_id,stored_bytes,decoded_bytes,
      decoded_digest,entry_rows,total_rows,first_key,last_key,last_owner,state)
    SELECT ?1,?2,?3,${field('part')},${field('blobKey')},${field('sourceId')},${field('storedBytes')},${field('decodedBytes')},
      ${field('decodedDigest')},${field('entryRows')},${field('totalRows')},${field('firstKey')},${field('lastKey')},${field('lastOwner')},'stored'
    FROM ${directory}`,
});
const proofs = write<Directory>({
  name: 'sessionPacks.restoreProofs',
  sql: `INSERT INTO registered_content_proofs(project_id,key,generation,source_kind,source_id,event_id,envelope_hash,session_id,digest,size,verified_at,durable)
    SELECT ?1,b.key,b.generation,'session-pack',${field('sourceId')},${field('sourceId')},${field('sourceId')},?2,b.key,b.size,${field('verifiedAt')},1
    ${registered} WHERE ?3 IS NOT NULL ON CONFLICT(project_id,source_kind,source_id,key) DO NOTHING`,
});
const proofHeld = assertion<Directory>({
  name: 'sessionPacks.restoreProofsHeld', refusal: proofConflict,
  when: `NOT EXISTS(SELECT 1 FROM ${directory} WHERE
    NOT EXISTS(${verifiedContentProofSql({
      project: '?1', session: '?2', kind: "'session-pack'", source: field('sourceId'), event: field('sourceId'),
      envelope: field('sourceId'), key: field('blobKey'), size: field('storedBytes'),
    })})
    OR EXISTS(SELECT 1 FROM registered_content_proofs p WHERE (p.project_id,p.source_kind,p.source_id)=(?1,'session-pack',${field('sourceId')})
      AND p.key<>${field('blobKey')})) AND ?3 IS NOT NULL`,
});

const restore = write<[...PackKey, generation: number, contentRevision: number, format: number, parts: number,
  entries: number, totals: number, decodedBytes: number, storedBytes: number, manifest: string, created: number,
  produced: number | null, now: number]>({
  name: 'sessionPacks.restore',
  sql: `INSERT INTO session_packs(project_id,session_id,pack_id,generation,transition_revision,content_revision,format_version,state,
      parts,entry_rows,total_rows,decoded_bytes,stored_bytes,manifest_digest,created_at,produced_at,updated_at)
    SELECT ?1,?2,?3,?4,revision,?5,?6,'restored',?7,?8,?9,?10,?11,?12,?13,?14,?15
    FROM session_temperature WHERE (project_id,session_id)=(?1,?2)`,
});

const ownTemperature = write<[...PackKey, now: number]>({
  name: 'sessionPacks.restoreTransition',
  sql: 'UPDATE session_temperature SET pack_id=?3,changed_at=?4 WHERE (project_id,session_id)=(?1,?2)',
});

// A directory may span several bound values. All its pages share a single transaction.
const DIRECTORY_BIND_BYTES = 512 * 1024;

export async function restoreSessionPack(db: RelationalStore, { pack, parts: directoryParts }: PortablePack, now: number) {
  const key: PackKey = [pack.project_id, pack.session_id, pack.pack_id];
  const statements: Bound[] = [free.bind(...key), noFailure.bind(pack.project_id, pack.session_id, pack.generation, pack.format_version)];
  let page: string[] = [];
  let bytes = 2;
  const flush = () => {
    if (page.length === 0) return;
    const input: Directory = [...key, `[${page.join(',')}]`];
    statements.push(available.bind(...input), parts.bind(...input), proofs.bind(...input), proofHeld.bind(...input));
    page = [];
    bytes = 2;
  };
  for (const part of directoryParts) {
    const serialized = JSON.stringify(part);
    const size = utf8(serialized).length + 1;
    if (bytes + size > DIRECTORY_BIND_BYTES) flush();
    page.push(serialized);
    bytes += size;
  }
  flush();
  statements.push(restore.bind(...key, pack.generation, pack.content_revision ?? pack.transition_revision, pack.format_version,
    pack.parts, pack.entry_rows, pack.total_rows, pack.decoded_bytes, pack.stored_bytes, pack.manifest_digest,
    pack.created_at, pack.produced_at, now), ownTemperature.bind(...key, now), claimedPackRecheck(pack.project_id, pack.session_id));
  try {
    await commit(db, ...statements);
    return { inserted: true } as const;
  } catch (error) {
    if (refused(error, objectsAbsent)) return { skipped: 'pack objects absent or different; the pack job can produce them again' } as const;
    if (refused(error, failedAtDestination)) return { skipped: 'destination recorded a pack failure for this generation and format' } as const;
    if (refused(error, destinationOwnsPack)) {
      if (await first(db, alreadyHeld.bind(...key, pack.manifest_digest)) !== null) return { inserted: false } as const;
      return { skipped: 'destination already owns the pack or its transition' } as const;
    }
    if (refused(error, proofConflict)) return { skipped: 'destination holds a different pack proof' } as const;
    throw error;
  }
}
