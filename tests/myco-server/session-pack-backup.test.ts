import { afterAll, expect, test } from 'bun:test';
import { backupSnapshot } from '@myco-server-worker/core/backup.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { sessionPacking } from '@myco-server-worker/core/session-pack.js';
import { SESSION_PACK_PART_BYTES } from '@myco-server-worker/core/session-pack-codec.js';
import { BLOB_RESERVATION_TTL_MS, D1_REWIND_RETENTION_MS, SESSION_PACK_FORMAT } from '@myco-server-worker/constants.js';
import { OBJECT_WALK_QUARANTINE_MS } from '@myco-server-worker/db/storage/object-reconciliation.js';
import { retirePackPage } from '@myco-server-worker/db/sessions/session-pack-retirement.js';
import { sessionPacks } from '@myco-server-worker/db/sessions/session-packs.js';
import { one } from './helpers/document-publication.js';
import { documentFileStores } from './helpers/document-stores.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { restoreThroughJob } from './helpers/restore-through-job.js';
import { tombstoneSession } from './helpers/session-deletion.js';
import { claimAt, sessionPackFixture } from './helpers/session-pack.js';
import { publishFixtureDocuments } from './helpers/fixtures.js';
import { failingStatement } from './helpers/store-faults.js';

const stores = documentFileStores(4);
afterAll(() => stores.close());
const now = claimAt + 2;
const cap = SESSION_PACK_PART_BYTES / 4096;

test('a portable pack restores atomically and re-verifies its original bytes against the live destination', () => stores(async (db, target) => {
  const { env, blobs, key } = await sessionPackFixture(db);
  const snapshot = () => backupSnapshot(db, blobs, { producer: 'pack-test', now });
  const restore = (bytes: Uint8Array) => restoreArtifact(db, { text: new TextDecoder().decode(bytes), blobs, now, authorization: { kind: 'recovery' } });
  const pack = () => one(db, 'SELECT pack_id,state,stale,verified_parts,parts FROM session_packs');
  const parts = () => db.prepare('SELECT part_no,blob_key FROM session_pack_parts ORDER BY part_no').all();
  const proofs = () => db.prepare("SELECT key,generation FROM registered_content_proofs WHERE source_kind='session-pack' ORDER BY key")
    .all<{ key: string; generation: string }>();
  const temperature = () => one(db, 'SELECT temperature,revision,pack_id FROM session_temperature');
  await sessionPacking(env, now - 1, cap);
  const pause = failingStatement(db, 'sessionPacks.directoryClosed', { error: () => new Error('pack producer stopped') });
  await expect(sessionPacking({ ...env, db: pause.store }, now, cap)).rejects.toThrow('pack producer stopped');
  expect(await pack(), target).toMatchObject({ state: 'producing' });
  expect((await proofs()).results.length, target).toBeGreaterThan(0);
  const producing = await snapshot();
  await sessionPacking(env, now, cap);
  const original = (await pack())!;
  const originalParts = (await parts()).results;
  const originalProofs = (await proofs()).results;
  expect(original, target).toMatchObject({ state: 'verified', stale: 0 });
  expect(originalParts.length, target).toBeGreaterThan(1);
  const verified = await snapshot();
  expect(verified.header.counts).toMatchObject({ session_temperature: 1, session_packs: 1, session_pack_parts: originalParts.length });

  const existing = await restore(verified.bytes);
  expect(existing.tables.session_packs, target).toEqual({ rows: 1, inserted: 0 });
  // A turn write invalidates the pack without changing the material its bytes describe.
  await db.prepare('UPDATE session_turn_totals SET files=files').run();
  const stale = await snapshot();
  const retiredAt = now + 2 * BLOB_RESERVATION_TTL_MS;
  await sessionPacking(env, retiredAt, cap);
  expect((await parts()).results, target).toEqual([]);
  expect((await proofs()).results, target).toEqual([]);
  for (const artifact of [producing, stale]) {
    const outcome = await restore(artifact.bytes);
    expect(outcome.tables.session_packs, target).toMatchObject({ inserted: 0, skipped: expect.stringContaining('non-stale') });
    expect((await parts()).results, target).toEqual([]);
    expect((await proofs()).results, target).toEqual([]);
  }

  const restored = await restoreThroughJob(db, { text: new TextDecoder().decode(verified.bytes), blobs, now: retiredAt + 2 });
  expect(restored.tables.session_packs, target).toMatchObject({ inserted: 1 });
  expect(restored.tables.session_pack_parts, target).toEqual({ rows: originalParts.length, inserted: originalParts.length });
  expect(restored.tables.registered_content_proofs?.inserted, target).toBe(originalProofs.length);
  expect(await pack(), target).toMatchObject({ state: 'restored', verified_parts: 0, pack_id: original.pack_id });
  expect(await temperature(), target).toMatchObject({ temperature: 'hot', pack_id: original.pack_id });
  expect((await parts()).results, target).toEqual(originalParts);
  expect((await proofs()).results, target).toEqual(originalProofs);
  await publishFixtureDocuments(env, retiredAt + 3);
  await sessionPacking(env, retiredAt + 3, cap);
  expect(await pack(), target).toMatchObject({ state: 'verified', pack_id: original.pack_id });
  expect(await temperature(), target).toMatchObject({ temperature: 'packed' });

  await tombstoneSession({ db }, { projectId: key.project_id }, key.session_id, 'restore-test', retiredAt + 4);
  await restore(verified.bytes);
  expect(await pack(), target).toBeNull();
  expect(await temperature(), target).toBeNull();
  expect((await parts()).results, target).toEqual([]);
  expect((await proofs()).results, target).toEqual([]);
}));

test('a restored pack that disagrees with the live turn statistics is retired', () => stores(async (db, target) => {
  const { env, blobs } = await sessionPackFixture(db);
  await sessionPacking(env, now - 1);
  await sessionPacking(env, now);
  const { bytes } = await backupSnapshot(db, blobs, { producer: 'pack-test', now });
  await db.prepare('UPDATE session_turn_totals SET files=files+1').run();
  await retirePackPage(db, (await sessionPacks.workPage(db))[0]!, now + 1);
  await restoreArtifact(db, { text: new TextDecoder().decode(bytes), blobs, now: now + 2, authorization: { kind: 'recovery' } });
  await publishFixtureDocuments(env, now + 3);
  await sessionPacking(env, now + 3);
  expect(await one(db, 'SELECT state,stale_reason FROM session_packs'), target).toEqual({ state: 'restored', stale_reason: 'mismatch' });
  await sessionPacking(env, now + 4);
  expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
  expect(await one(db, "SELECT count(*) AS n FROM registered_content_proofs WHERE source_kind='session-pack'"), target).toEqual({ n: 0 });
  const [header, ...lines] = new TextDecoder().decode(bytes).trimEnd().split('\n');
  const packOnly = lines.filter(line => ['session_packs', 'session_pack_parts', 'registered_content_proofs', 'blobs'].includes(JSON.parse(line).t));
  const replayed = await restoreArtifact(db, { text: [header, ...packOnly].join('\n'), blobs, now: now + 5, authorization: { kind: 'recovery' } });
  expect(replayed.tables.session_packs, target).toMatchObject({ inserted: 0, skipped: expect.stringContaining('generation and format') });
  expect(await one(db, 'SELECT pack_id FROM session_pack_parts'), target).toBeNull();
}));

test('another pack format is left out of capture and skipped on additive restore', () => stores(async (db, target) => {
  const { env, blobs, key } = await sessionPackFixture(db);
  await sessionPacking(env, now - 1);
  await sessionPacking(env, now);
  const carried = 'unrelated-session';
  await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
    SELECT project_id,?,machine_id,created_by_token_id,first_received_at,last_received_at FROM sessions WHERE session_id=?`)
    .bind(carried, key.session_id).run();
  const capture = () => backupSnapshot(db, blobs, { producer: 'pack-format-test', now });
  const current = await capture();
  const otherFormat = SESSION_PACK_FORMAT + 1;
  await db.prepare('UPDATE session_packs SET format_version=?').bind(otherFormat).run();
  expect((await capture()).header.counts, target).toMatchObject({ sessions: 2, session_packs: 0, session_pack_parts: 0 });
  expect(await one(db, 'SELECT state,stale FROM session_packs'), target).toEqual({ state: 'verified', stale: 0 });
  await db.prepare('UPDATE session_turn_totals SET files=files').run();
  await retirePackPage(db, (await sessionPacks.workPage(db))[0]!, now + 1);
  await db.prepare('DELETE FROM sessions WHERE session_id=?').bind(carried).run();
  const text = new TextDecoder().decode(current.bytes).trimEnd().split('\n').map(line => {
    const row = JSON.parse(line);
    return row.t === 'session_packs' ? JSON.stringify({ ...row, r: { ...row.r, format_version: otherFormat } }) : line;
  }).join('\n');
  const outcome = await restoreThroughJob(db, { text, blobs, now: now + 2 });
  expect(outcome.tables.session_packs, target).toMatchObject({ inserted: 0, skipped: 'session pack format is unsupported' });
  expect(outcome.tables.sessions, target).toMatchObject({ rows: 2, inserted: 1 });
  expect(await one(db, 'SELECT pack_id FROM session_pack_parts'), target).toBeNull();
  expect(await one(db, "SELECT key FROM registered_content_proofs WHERE source_kind='session-pack'"), target).toBeNull();

  const missingProof = new TextDecoder().decode(current.bytes).trimEnd().split('\n').filter(line => {
    const row = JSON.parse(line);
    return row.t !== 'registered_content_proofs' || row.r.source_kind !== 'session-pack';
  }).join('\n');
  const damaged = await restoreThroughJob(db, { text: missingProof, blobs, now: now + 3 });
  expect(damaged.tables.session_packs, target).toMatchObject({ inserted: 0, skipped: expect.stringContaining('without its exact registered proof') });
}));

test('a portable restore skips the whole pack when its registered objects were released', () => stores(async (db, target) => {
  const { env, blobs, key, append } = await sessionPackFixture(db);
  await sessionPacking(env, now - 1, cap);
  await sessionPacking(env, now, cap);
  const backdated = 'backdated-session';
  await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
    SELECT project_id,?,machine_id,created_by_token_id,first_received_at,last_received_at FROM sessions WHERE session_id=?`)
    .bind(backdated, key.session_id).run();
  const { bytes } = await backupSnapshot(db, blobs, { producer: 'pack-test', now });
  await db.prepare('DELETE FROM sessions WHERE session_id=?').bind(backdated).run();
  await db.prepare('DELETE FROM session_pack_rechecks WHERE session_id=?').bind(backdated).run();
  const part = (await one(db, "SELECT key,generation FROM registered_content_proofs WHERE source_kind='session-pack' LIMIT 1"))!;
  await append();
  const later = now + 2 * BLOB_RESERVATION_TTL_MS;
  await sessionPacking(env, later);
  await drainObjectReleases(env, later + OBJECT_WALK_QUARANTINE_MS);
  await drainObjectReleases(env, later + 2 * OBJECT_WALK_QUARANTINE_MS + D1_REWIND_RETENTION_MS);
  expect(await blobs.head(blobObjectKey(key.project_id, String(part.key), String(part.generation))), target).toBeNull();

  const outcome = await restoreThroughJob(db, { text: new TextDecoder().decode(bytes), blobs, now: later + 1 });
  expect(outcome.tables.session_packs, target).toMatchObject({ inserted: 0, skipped: expect.stringContaining('pack objects absent') });
  expect(outcome.tables.sessions, target).toMatchObject({ rows: 2, inserted: 1 });
  expect(await one(db, 'SELECT reason FROM session_pack_rechecks WHERE session_id=?', backdated), target).toEqual({ reason: 'receipt' });
  expect(await one(db, 'SELECT temperature,pack_id FROM session_temperature'), target).toEqual({ temperature: 'hot', pack_id: null });
  expect(await one(db, 'SELECT count(*) AS n FROM session_pack_parts'), target).toEqual({ n: 0 });
  expect(await one(db, "SELECT count(*) AS n FROM registered_content_proofs WHERE source_kind='session-pack'"), target).toEqual({ n: 0 });
}));
