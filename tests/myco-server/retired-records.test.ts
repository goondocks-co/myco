import { expect, test } from 'bun:test';
import { retireRecords } from '@myco-server-worker/core/retired-records.js';
import { pageSegments } from '@myco-server-worker/read/transcript.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { backupArtifact, createBackup } from '@myco-server-worker/core/backup.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { archiveRawSources as earlierArchive } from '../fixtures/vault-evolution/pre-pause-archive.js';
import { withDocumentStores, captureDocumentTranscript } from './helpers/document-stores.js';
import { restoreThroughJob } from './helpers/restore-through-job.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { user } from './helpers/document-publication.js';

const DAY = 86_400_000;
const NOW = Date.now();
const TX = 'tx_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const all = async (db: RelationalStore, sql: string) => (await db.prepare(sql).all<Record<string, unknown>>()).results;
const PIECES = 'SELECT * FROM transcript_segments ORDER BY project_id,transcript_id,base_offset';
const EVIDENCE = "SELECT source_kind FROM registered_content_proofs WHERE source_kind IN ('transcript','view') OR source_id LIKE 'transcript:%'";

/** A session whose one transcript piece an earlier server archived. */
async function archivedSession(db: RelationalStore, blobs: ReturnType<typeof memoryBlobStore>, session = 'session', transcript = TX) {
  const env = await captureDocumentTranscript(db, blobs, session, transcript, user('turn', `prompt of ${session}`), NOW, 0, 'codex');
  await publishDocuments(env, NOW + DAY, { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
  const captured = await all(db, PIECES);
  await db.prepare('UPDATE transcripts SET parsed_offset=size').run();
  for (let pass = 0; pass < 12; pass++) await earlierArchive(env, NOW + 100 * DAY, 30);
  expect(await all(db, PIECES)).toEqual([]);
  return { env, captured };
}
const retireAll = async (env: Parameters<typeof retireRecords>[0]) => {
  for (let pass = 0; pass < 6; pass++) if (!(await retireRecords(env, NOW + 101 * DAY)).more) return;
};

test('an archived piece returns as the row capture wrote, and only its receipt leaves storage', () => withDocumentStores(async (db, target) => {
  const blobs = memoryBlobStore();
  const { env, captured } = await archivedSession(db, blobs);
  const receipts = await all(db, "SELECT b.project_id,b.key,b.generation FROM registered_content_proofs p JOIN blobs b ON b.project_id=p.project_id AND b.key=p.key WHERE p.source_id LIKE 'transcript:%'");
  expect(receipts, target).toHaveLength(1);
  await retireAll(env);
  expect(await all(db, PIECES), target).toEqual(captured);
  expect(await all(db, 'SELECT * FROM raw_archive_refs'), target).toEqual([]);
  expect(await all(db, EVIDENCE), target).toEqual([]);
  const segments = (await pageSegments(db, { projectId: 'project' }, TX)).rows;
  expect(segments.map(row => row.availability), target).toEqual(['hot']);
  const released = (await all(db, "SELECT physical FROM object_releases WHERE kind='blob'")).map(row => row.physical);
  for (const row of receipts) expect(released, target).toContain(blobObjectKey(String(row.project_id), String(row.key), String(row.generation)));
  expect(await all(db, `SELECT key FROM blobs WHERE key='${segments[0]!.blobKey}'`), target).toHaveLength(1);
  expect(await retireRecords(env, NOW + 101 * DAY), target).toEqual({ changed: 0, more: false });
}));

test('a recovery hold and a session deletion each keep archived records as they are', () => withDocumentStores(async (db, target) => {
  const { env } = await archivedSession(db, memoryBlobStore());
  const before = [await all(db, 'SELECT * FROM raw_archive_refs'), await all(db, EVIDENCE)];
  await db.prepare("INSERT INTO recovery_holds(token,acquired_at) VALUES('hold',1)").run();
  expect(await retireRecords(env, NOW + 101 * DAY), target).toEqual({ changed: 0, more: false });
  await db.prepare('UPDATE recovery_holds SET released_at=2').run();
await db.prepare("INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES('project','session',1,'owner')").run();
  expect(await retireRecords(env, NOW + 101 * DAY), target).toEqual({ changed: 0, more: false });
  expect([await all(db, 'SELECT * FROM raw_archive_refs'), await all(db, EVIDENCE)], target).toEqual(before);
}));

test('proofs of a retired view go with the objects only they held, and an object still in use stays', () => withDocumentStores(async (db, target) => {
  const blobs = memoryBlobStore();
  const env = await captureDocumentTranscript(db, blobs, 'session', TX, user('turn', 'a prompt'), NOW, 0, 'codex');
  const used = (await all(db, 'SELECT blob_key FROM transcript_segments'))[0]!.blob_key;
  const generation = '00000000-0000-4000-8000-000000000001';
  await db.prepare("INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation) VALUES('project',?,1,'application/json','token',1,?)").bind('f'.repeat(64), generation).run();
  await db.prepare(`INSERT INTO registered_content_proofs(project_id,key,generation,source_kind,source_id,event_id,envelope_hash,session_id,digest,size,verified_at,durable)
    SELECT project_id,key,generation,'view','session','e','h','session',key,size,1,1 FROM blobs`).run();
  await retireAll(env);
  expect(await all(db, EVIDENCE), target).toEqual([]);
  expect((await all(db, 'SELECT key FROM blobs')).map(row => row.key), target).toEqual([used]);
  expect(await all(db, 'SELECT physical FROM object_releases'), target).toEqual([{ physical: blobObjectKey('project', 'f'.repeat(64), generation) }]);
}));

test('an export made while pieces were archived still imports after their receipts are gone', () => withDocumentStores(async (db, target) => {
  const blobs = memoryBlobStore();
  const { env, captured } = await archivedSession(db, blobs);
  const backup = await createBackup(db, blobs, { producer: 'test', now: NOW });
  const { text } = (await backupArtifact(db, blobs, backup.id))!;
  await retireAll(env);
  await db.prepare('DELETE FROM transcript_segments').run();
  await restoreThroughJob(db, { text, blobs, authorization: { kind: 'recovery' } });
  expect(await all(db, 'SELECT * FROM raw_archive_refs'), target).toEqual([]);
  expect(await all(db, PIECES), target).toEqual(captured);
  expect((await pageSegments(db, { projectId: 'project' }, TX)).rows, target).toHaveLength(1);
}));

test('an import an earlier server accepted finishes in the form its position counts, and its pieces then return', () => withDocumentStores(async (db, target) => {
  const blobs = memoryBlobStore();
  const { env, captured } = await archivedSession(db, blobs);
  const refs = await all(db, 'SELECT source_id,archive_key FROM raw_archive_refs');
  const { text } = (await backupArtifact(db, blobs, (await createBackup(db, blobs, { producer: 'test', now: NOW })).id))!;
  await db.prepare('DELETE FROM raw_archive_refs').run();
  await db.prepare("DELETE FROM registered_content_proofs WHERE source_kind='transcript' OR source_id LIKE 'transcript:%'").run();
  await restoreThroughJob(db, { text, blobs, rowsPerPass: 5, accepted: () => db.prepare("UPDATE restore_jobs SET cursor=json_remove(cursor,'$.currentRecords')").run() });
  expect(await all(db, 'SELECT source_id,archive_key FROM raw_archive_refs'), target).toEqual(refs);
  await retireAll(env);
  expect(await all(db, PIECES), target).toEqual(captured);
}));
