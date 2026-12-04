import { gzipSync } from 'node:zlib';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { sha256Hex, sha256HexOf } from '@myco-server-worker/hash.js';
import { RAW_RETENTION_DEFAULT_DAYS } from '@myco-server-worker/ingest/retention.js';
import { captureDocumentTranscript } from './document-stores.js';
import { MIN, ran, reply, tx, user } from './document-publication.js';
import { memoryBlobStore, publishFixtureDocuments } from './fixtures.js';

export const received = Date.UTC(2026, 0, 1);
export const idleAt = received + RAW_RETENTION_DEFAULT_DAYS * 24 * 60 * MIN + 1;

export async function sessionPackFixture(db: RelationalStore, project = 'project') {
  const session = 'pack-session';
  const key = { project_id: project, session_id: session };
  const blobs = memoryBlobStore();
  const env = await captureDocumentTranscript(db, blobs, session, tx,
    user('turn', 'first prompt') + ran('first') + reply('first reply'), received, 0, 'codex', project);
  await publishFixtureDocuments(env, received + 20 * MIN);
  return { key, env, blobs };
}

type PackState = 'producing' | 'produced' | 'verified' | 'restored';

export async function seedLegacyPack({ env: { db }, blobs, key: { project_id: project, session_id: originalSession } }: Awaited<ReturnType<typeof sessionPackFixture>>,
  { session = originalSession, state = 'verified', stale = false, partCount = 1 }: {
    session?: string; state?: PackState; stale?: boolean; partCount?: number;
  } = {}) {
  const pack = `legacy-${session}`;
  const generation = 1;
  const revision = 2;
  const format = 1;
  const creator = await db.prepare('SELECT created_by_token_id AS token FROM sessions WHERE project_id=? AND session_id=?')
    .bind(project, originalSession).first<{ token: string }>();
  if (!creator) throw new Error('fixture session is missing');
  if (session !== originalSession) {
    await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      SELECT project_id,?,machine_id,created_by_token_id,first_received_at,last_received_at FROM sessions
      WHERE project_id=? AND session_id=?`).bind(session, project, originalSession).run();
  }
  const directory = [];
  const keys = [];
  for (let part = 0; part < partCount; part++) {
    const owner = `turn-${String(part).padStart(3, '0')}`;
    const header = JSON.stringify(['myco-session-pack', format, { project, session, generation, revision, pack, part }]);
    const decoded = `${header}\n${JSON.stringify(['t', owner, 0, 0])}\n`;
    const bytes = gzipSync(decoded);
    const digest = await sha256HexOf(Uint8Array.from(bytes));
    const decodedDigest = await sha256Hex(decoded);
    const rowKey = JSON.stringify([owner]);
    const source = `pack:${session}:${generation}:${revision}:${pack}:${part}`;
    const blobGeneration = crypto.randomUUID();
    blobs.seed(blobObjectKey(project, digest, blobGeneration), { size: bytes.length, bytes });
    await db.batch([
      db.prepare(`INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation)
        VALUES(?,?,?,'application/json',?,?,?)`).bind(project, digest, bytes.length, creator.token, received, blobGeneration),
      db.prepare(`INSERT INTO session_pack_parts(project_id,pack_id,part_no,session_id,blob_key,source_id,stored_bytes,
        decoded_bytes,decoded_digest,entry_rows,total_rows,first_key,last_key,last_owner,state)
        VALUES(?,?,?,?,?,?,?,?,?,0,1,?,?,?,?)`).bind(project, pack, part, session, digest, source,
        bytes.length, Buffer.byteLength(decoded), decodedDigest, rowKey, rowKey, owner, state === 'producing' ? 'uploading' : 'stored'),
      db.prepare(`INSERT INTO registered_content_proofs(project_id,key,generation,source_kind,source_id,event_id,
        envelope_hash,session_id,digest,size,verified_at,durable) VALUES(?,?,?,'session-pack',?,?,?,?,?,?,?,1)`)
        .bind(project, digest, blobGeneration, source, source, source, session, digest, bytes.length, received),
    ]);
    directory.push([part, digest, bytes.length, Buffer.byteLength(decoded), decodedDigest, 0, 1, rowKey, rowKey] as const);
    keys.push(digest);
  }
  const manifest = state === 'producing' ? null
    : await sha256Hex(JSON.stringify([format, project, session, generation, revision, pack, 0, directory.length, directory]));
  await db.batch([
    db.prepare(`INSERT INTO session_packs(project_id,pack_id,session_id,generation,transition_revision,format_version,state,
      stale,stale_reason,parts,verified_parts,total_rows,stored_bytes,decoded_bytes,manifest_digest,created_at,updated_at,produced_at,verified_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(project, pack, session, generation, revision, format, state,
      Number(stale), stale ? 'write' : null, directory.length, state === 'verified' ? directory.length : 0, directory.length,
      directory.reduce((sum, part) => sum + part[2], 0), directory.reduce((sum, part) => sum + part[3], 0), manifest, received,
      received, manifest === null ? null : received, state === 'verified' ? received : null),
    db.prepare(`INSERT INTO session_temperature(project_id,session_id,temperature,revision,pack_id,changed_at)
      VALUES(?,?,?,?,?,?)`).bind(project, session, state === 'verified' ? 'packed' : 'hot', revision, pack, received),
  ]);
  return { pack, keys };
}
