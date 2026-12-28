import { expect, it } from 'bun:test';
import { registerBlob } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { ORPHAN_AUDIT_REST_MS, resetOrphanAudit } from '@myco-server-worker/db/storage/blob-orphan-audit.js';
import { freeOrphanedBlobs } from '@myco-server-worker/ingest/retention.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { OBJECT_WALK_QUARANTINE_MS } from '@myco-server-worker/db/storage/object-reconciliation.js';
import { BLOB_RESERVATION_TTL_MS } from '@myco-server-worker/constants.js';

const key = (n: number): string => n.toString(16).padStart(64, '0');
const NOW = BLOB_RESERVATION_TTL_MS + 2;
type Env = ReturnType<typeof sqliteEnv>;
const armFrom = (e: Env, at: number) => e.sqlite.run('UPDATE orphan_sweep_state SET armed_at=?', [at]);
const blobExists = (e: Env, digest: string) => e.sqlite.query('SELECT 1 FROM blobs WHERE key=?').get(digest) !== null;
const orphan = (e: Env, n: number, receivedAt = 1) => { registerBlob(e.sqlite, { projectId: 'proj_1', key: key(n), size: 1, receivedAt }); return key(n); };

it('leaves everything that landed before this database armed the audit, however unreferenced', async () => {
  const e = sqliteEnv();
  armFrom(e, NOW - 1);
  const old = orphan(e, 1, 1);
  expect(await freeOrphanedBlobs(e.serverEnv, NOW)).toBe(0);
  expect(blobExists(e, old)).toBe(true);
  e.sqlite.close();
});

it('a restored database audits only what it registers after the restore', async () => {
  const e = sqliteEnv();
  armFrom(e, -1);
  await resetOrphanAudit(e.db, NOW);
  const restored = orphan(e, 1, 1);
  expect(await freeOrphanedBlobs(e.serverEnv, NOW)).toBe(0);
  expect(blobExists(e, restored)).toBe(true);
  e.sqlite.close();
});

it('keeps a recent upload available for its event until the reservation window passes', async () => {
  const e = sqliteEnv();
  armFrom(e, -1);
  const recent = orphan(e, 9, NOW);
  expect(await freeOrphanedBlobs(e.serverEnv, NOW)).toBe(0);
  expect(blobExists(e, recent)).toBe(true);
  expect(await freeOrphanedBlobs(e.serverEnv, NOW + ORPHAN_AUDIT_REST_MS + BLOB_RESERVATION_TTL_MS)).toBe(1);
  e.sqlite.close();
});

it('delays the store delete of what it found by the quarantine, so a rollback has a way back', async () => {
  const e = sqliteEnv();
  armFrom(e, -1);
  const lost = orphan(e, 3);
  const object = e.sqlite.query("SELECT project_id||'/'||key||'~'||generation AS physical FROM blobs WHERE key=?").get(lost) as { physical: string };
  e.bucket.seed(object.physical, { size: 1, bytes: new Uint8Array([1]) });
  expect(await freeOrphanedBlobs(e.serverEnv, NOW)).toBe(1);
  await drainObjectReleases(e.serverEnv, NOW + 1);
  expect(e.bucket.objects.has(object.physical)).toBe(true);
  await drainObjectReleases(e.serverEnv, NOW + OBJECT_WALK_QUARANTINE_MS);
  expect(e.bucket.objects.has(object.physical)).toBe(false);
  e.sqlite.close();
});
