import { afterAll, expect, test } from 'bun:test';
import { backupSnapshot } from '@myco-server-worker/core/backup.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { retireSessionPacks } from '@myco-server-worker/core/session-pack.js';
import { SESSION_PACK_JOB } from '@myco-server-worker/core/jobs.js';
import { runTick } from '@myco-server-worker/core/tick.js';
import { BLOB_RESERVATION_TTL_MS, D1_REWIND_RETENTION_MS, SESSION_PACK_FORMAT } from '@myco-server-worker/constants.js';
import { OBJECT_WALK_QUARANTINE_MS } from '@myco-server-worker/db/storage/object-reconciliation.js';
import { one } from './helpers/document-publication.js';
import { documentFileStores } from './helpers/document-stores.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { restoreThroughJob } from './helpers/restore-through-job.js';
import { tombstoneSession } from './helpers/session-deletion.js';
import { idleAt, seedLegacyPack, sessionPackFixture } from './helpers/session-pack.js';

const stores = documentFileStores(3);
afterAll(() => stores.close());
const now = idleAt;

test('a verified pack in a portable backup is imported with its objects and then retires', () => stores(async (db, target) => {
  const fixture = await sessionPackFixture(db);
  const { env, blobs, key } = fixture;
  const original = await seedLegacyPack(fixture, { partCount: 2 });
  const artifact = await backupSnapshot(db, blobs, { producer: 'pack-test', now });
  expect(artifact.header.counts, target).toMatchObject({ session_temperature: 1, session_packs: 1, session_pack_parts: 2 });

  // Turn writes still invalidate a held pack.
  await db.prepare('UPDATE session_turn_totals SET files=files+1').run();
  expect(await one(db, 'SELECT stale_reason FROM session_packs'), target).toEqual({ stale_reason: 'write' });
  expect(await retireSessionPacks(env, now), target).toEqual({ changed: 1, more: false });
  const restored = await restoreThroughJob(db, { text: new TextDecoder().decode(artifact.bytes), blobs, now: now + 1 });
  expect(restored.tables.session_packs, target).toMatchObject({ inserted: 1 });
  expect(restored.tables.session_pack_parts, target).toEqual({ rows: 2, inserted: 2 });
  expect(restored.tables.registered_content_proofs?.inserted, target).toBe(2);
  expect(await one(db, 'SELECT state,pack_id FROM session_packs'), target).toEqual({ state: 'restored', pack_id: original.pack });
  for (let pass = 0, retirement = { changed: 0, more: true, failed: null as string | null }; retirement.more && pass < 5; pass++) { const job = (await runTick(env, now + 2 + pass)).jobs.find(j => j.name === SESSION_PACK_JOB); retirement = { changed: retirement.changed + (job?.changed ?? 0), more: job?.more ?? false, failed: retirement.failed ?? job?.failed ?? null }; if (!retirement.more) expect(retirement, target).toEqual({ changed: 1, more: false, failed: null }); }
  expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
  expect(await one(db, 'SELECT part_no FROM session_pack_parts'), target).toBeNull();
  expect(await one(db, 'SELECT temperature,pack_id FROM session_temperature'), target).toEqual({ temperature: 'hot', pack_id: null });

  await tombstoneSession({ db }, { projectId: key.project_id }, key.session_id, 'restore-test', now + 3);
  await restoreArtifact(db, { text: new TextDecoder().decode(artifact.bytes), blobs, now: now + 4, authorization: { kind: 'recovery' } });
  expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
  expect(await one(db, 'SELECT temperature FROM session_temperature'), target).toBeNull();
}));

test('another pack format is left out of capture and skipped on additive restore', () => stores(async (db, target) => {
  const fixture = await sessionPackFixture(db);
  const { env, blobs, key } = fixture;
  await seedLegacyPack(fixture);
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
  await retireSessionPacks(env, now + 1);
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
  const fixture = await sessionPackFixture(db);
  const { env, blobs, key } = fixture;
  await seedLegacyPack(fixture);
  const backdated = 'backdated-session';
  await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
    SELECT project_id,?,machine_id,created_by_token_id,first_received_at,last_received_at FROM sessions WHERE session_id=?`)
    .bind(backdated, key.session_id).run();
  const { bytes } = await backupSnapshot(db, blobs, { producer: 'pack-test', now });
  await db.prepare('DELETE FROM sessions WHERE session_id=?').bind(backdated).run();
  const part = (await one(db, "SELECT key,generation FROM registered_content_proofs WHERE source_kind='session-pack' LIMIT 1"))!;
  const later = now + 2 * BLOB_RESERVATION_TTL_MS;
  await retireSessionPacks(env, later);
  await drainObjectReleases(env, later + OBJECT_WALK_QUARANTINE_MS);
  await drainObjectReleases(env, later + 2 * OBJECT_WALK_QUARANTINE_MS + D1_REWIND_RETENTION_MS);
  expect(await blobs.head(blobObjectKey(key.project_id, String(part.key), String(part.generation))), target).toBeNull();

  const outcome = await restoreThroughJob(db, { text: new TextDecoder().decode(bytes), blobs, now: later + 1 });
  expect(outcome.tables.session_packs, target).toMatchObject({ inserted: 0, skipped: expect.stringContaining('pack objects absent') });
  expect(outcome.tables.sessions, target).toMatchObject({ rows: 2, inserted: 1 });
  expect(await one(db, 'SELECT reason FROM session_pack_rechecks WHERE session_id=?', backdated), target).toBeNull();
  expect(await one(db, 'SELECT temperature,pack_id FROM session_temperature'), target).toEqual({ temperature: 'hot', pack_id: null });
  expect(await one(db, 'SELECT count(*) AS n FROM session_pack_parts'), target).toEqual({ n: 0 });
  expect(await one(db, "SELECT count(*) AS n FROM registered_content_proofs WHERE source_kind='session-pack'"), target).toEqual({ n: 0 });
}));
