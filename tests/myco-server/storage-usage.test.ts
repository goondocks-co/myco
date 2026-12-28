import { describe, expect, it } from 'bun:test';
import { recordCurrent, releaseNow } from './helpers/release-now.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { drainObjectReleases, releaseBlobs } from '@myco-server-worker/core/object-release.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import {
  assignRestoreGeneration,
  releaseAgedOrphans,
} from '@myco-server-worker/db/storage/release-queue.js';
import { freeOrphanedBlobs } from '@myco-server-worker/ingest/retention.js';
import { releaseHolders } from '@myco-server-worker/ingest/document-batch.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { BLOB_RESERVATION_TTL_MS } from '@myco-server-worker/constants.js';
import { schemaSqlite } from './helpers/schema-template.js';

const GENERATION = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const NOW = 2_000_000_000_000;
const PROJECTS = ['proj_a', 'proj_b', 'proj_c'];
const ALWAYS = { sql: '1=1', params: [] as unknown[] };
type Row = { project: string; key: string; size: number };

function objectStore() {
  const objects = new Set<string>();
  return { objects, blobs: { delete: async (key: string) => { objects.delete(key); } } as unknown as Parameters<typeof drainObjectReleases>[0]['blobs'] };
}

async function seedStore(db: RelationalStore) {
  await db.batch([
    db.prepare(`INSERT INTO members(id,label,created_at) VALUES('member','member',1)`),
    db.prepare(`INSERT INTO member_credentials(purpose,id,member_id,machine_id,token_hash,issued_at,expires_at,lineage_root,lineage_started_at)
      VALUES('person','credential','member','machine','hash',1,99999999,'credential',1)`),
    ...PROJECTS.map(p => db.prepare(`INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)`).bind(p, p)),
  ]);
}

/** A blob registered the way an upload registers it, under the statement's own condition. */
const registerRow = (db: RelationalStore, row: { projectId: string; key: string; size: number; mediaType: string; tokenId: string; receivedAt: number; generation: string; authority: { sql: string; params: unknown[] } }) =>
  db.prepare(`INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation) SELECT ?,?,?,?,?,?,? WHERE ${row.authority.sql} ON CONFLICT(project_id,key) DO NOTHING`)
    .bind(row.projectId, row.key, row.size, row.mediaType, row.tokenId, row.receivedAt, row.generation, ...row.authority.params);

const register = (db: RelationalStore, row: Row, generation: string) => db.batch([registerRow(db, {
  projectId: row.project, key: row.key, size: row.size, mediaType: 'text/plain', tokenId: 'credential', receivedAt: 1, generation, authority: ALWAYS,
})]);

async function recount(db: RelationalStore) {
  const per = (await db.prepare(`SELECT project_id,COUNT(*) blobs,SUM(size) bytes FROM blobs GROUP BY project_id ORDER BY project_id`).all<{ project_id: string; blobs: number; bytes: number }>()).results;
  const counters = (await db.prepare(`SELECT project_id,blobs,registered_logical_bytes bytes FROM storage_usage WHERE project_id<>'' AND (blobs<>0 OR registered_logical_bytes<>0) ORDER BY project_id`)
    .all<{ project_id: string; blobs: number; bytes: number }>()).results;
  const total = await db.prepare(`SELECT COUNT(*) blobs,COALESCE(SUM(size),0) bytes FROM blobs`).first<{ blobs: number; bytes: number }>();
  const deployment = await db.prepare(`SELECT blobs,registered_logical_bytes bytes FROM storage_usage WHERE project_id=''`).first<{ blobs: number; bytes: number }>();
  return { per, counters, total, deployment: deployment ?? { blobs: 0, bytes: 0 } };
}
async function expectExact(db: RelationalStore, label: string) {
  const r = await recount(db);
  expect(r.counters, label).toEqual(r.per);
  expect(r.deployment, label).toEqual(r.total!);
}

async function withStore<T>(body: (db: RelationalStore) => Promise<T>): Promise<T> {
  const native = schemaSqlite({ foreignKeys: false });
  try { const db = sqliteRelationalStore(native); await seedStore(db); return await body(db); } finally { native.close(); }
}

async function drain(db: RelationalStore, blobs: ReturnType<typeof objectStore>['blobs'], at: number) {
  for (let i = 0; i < 40; i += 1) {
    const reports = await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs }, at);
    if (reports.deleted === 0 && reports.decided === 0 && reports.expired === 0) break;
  }
}

describe('ordered release queues', () => {
  const journalOf = async (db: RelationalStore) => (await db.prepare('SELECT physical FROM object_releases ORDER BY physical').all<{ physical: string }>()).results.map(row => row.physical);
  const generationOf = async (db: RelationalStore, key: string) => (await db.prepare('SELECT generation FROM blobs WHERE project_id=? AND key=?').bind('proj_a', key).first<{ generation: string }>())?.generation ?? null;

  it('an orphan sweep that read an old generation never releases the registration that replaced it', async () => {
    await withStore(async db => {
      const store = objectStore();
      await register(db, { project: 'proj_a', key: 'orphan', size: 7 }, GENERATION(1));
      await db.prepare(`INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES('proj_a','gone',?,'fixture')`).bind(NOW).run();
      let batches = 0;
      const racing: RelationalStore = { prepare: db.prepare.bind(db), batch: async statements => {
        batches += 1;
        if (batches === 2) {
          await releaseNow(db, [{ projectId: 'proj_a', key: 'orphan' }], NOW);
          await drain(db, store.blobs, NOW + 1);
          await db.batch([registerRow(db, { projectId: 'proj_a', key: 'orphan', size: 7, mediaType: 'text/plain', tokenId: 'credential', receivedAt: NOW, generation: GENERATION(2), authority: ALWAYS })]);
        }
        return db.batch(statements);
      } };
      expect(await freeOrphanedBlobs({ db: racing }, NOW + 2)).toBe(0);
      expect(batches).toBeGreaterThanOrEqual(2);
      expect(await generationOf(db, 'orphan')).toBe(GENERATION(2));
      expect(await journalOf(db)).toEqual([]);
      await expectExact(db, 'after the raced sweep');
    });
  }, 120_000);

  it('refuses a registration newer than the age cutoff, and keeps an aged orphan through a hold', async () => {
    await withStore(async db => {
      await db.batch([registerRow(db, { projectId: 'proj_a', key: 'fresh', size: 2, mediaType: 'text/plain', tokenId: 'credential', receivedAt: NOW, generation: GENERATION(1), authority: ALWAYS })]);
      await register(db, { project: 'proj_a', key: 'aged', size: 2 }, GENERATION(2));
      expect(await releaseAgedOrphans(db, [{ projectId: 'proj_a', key: 'fresh', generation: GENERATION(1) }], NOW, NOW - 1)).toEqual({ released: 0, deferred: 0 });
      expect(await generationOf(db, 'fresh')).toBe(GENERATION(1));
      expect(await acquireRecoveryHold(db, 'hold-token', NOW)).toBe(true);
      expect(await releaseAgedOrphans(db, [{ projectId: 'proj_a', key: 'aged', generation: GENERATION(2) }], NOW, NOW - 1)).toEqual({ released: 0, deferred: 1 });
      expect(await releaseRecoveryHold(db, 'hold-token', NOW + 1, 'complete')).toBe(true);
      await drain(db, objectStore().blobs, NOW + 2);
      expect(await generationOf(db, 'aged')).toBeNull();
    });
  }, 120_000);

  it('a recorded candidate reaches only the generation it observed', async () => {
    await withStore(async db => {
      const store = objectStore();
      await register(db, { project: 'proj_a', key: 'reused', size: 4 }, GENERATION(1));
      await db.batch(await recordCurrent(db, [{ projectId: 'proj_a', key: 'reused' }], NOW));
      await drain(db, store.blobs, NOW + 1);
      expect(await generationOf(db, 'reused')).toBeNull();
      await db.batch([registerRow(db, { projectId: 'proj_a', key: 'reused', size: 4, mediaType: 'text/plain', tokenId: 'credential', receivedAt: NOW + 2, generation: GENERATION(2), authority: ALWAYS })]);
      expect(await releaseBlobs(db, [{ projectId: 'proj_a', key: 'reused' }], NOW + 3)).toEqual({ released: 0, deferred: 0 });
      expect(await generationOf(db, 'reused')).toBe(GENERATION(2));
      await db.prepare(`INSERT INTO blob_release_candidates(project_id,key,created_at,generation) VALUES('proj_a','reused',?,?)`).bind(NOW + 4, GENERATION(1)).run();
      await drain(db, store.blobs, NOW + 5);
      expect(await generationOf(db, 'reused')).toBe(GENERATION(2));
      expect(await journalOf(db)).toEqual([]);
      expect((await db.prepare('SELECT COUNT(*) n FROM blob_release_candidates').first<{ n: number }>())!.n).toBe(0);
    });
  }, 120_000);

  const LATER = NOW + BLOB_RESERVATION_TTL_MS + 1000;
  const proofFor = (db: RelationalStore, key: string, generation: string) => db.prepare(`INSERT INTO registered_content_proofs(project_id,key,generation,source_kind,source_id,event_id,envelope_hash,session_id,digest,size,verified_at,durable)
    VALUES('proj_a',?,?,'document','source','event','hash','s','digest',1,1,1)`).bind(key, generation).run();
  const holder = (db: RelationalStore, key: string) => db.prepare("INSERT INTO retired_objects(project_id,session_id,blob_key,source_id,retired_at) VALUES('proj_a','s',?,'source',1)").bind(key).run();

  it('a candidate held across a restore still reaches its renamed registration', async () => {
    await withStore(async db => {
      await register(db, { project: 'proj_a', key: 'kept', size: 1 }, GENERATION(1));
      await db.batch(await recordCurrent(db, [{ projectId: 'proj_a', key: 'kept' }], NOW));
      await assignRestoreGeneration(db, GENERATION(9));
      await drain(db, objectStore().blobs, NOW + 1);
      expect(await generationOf(db, 'kept')).toBeNull();
      expect(await journalOf(db)).toEqual([]);
    });
  });

  it('a stale holder release cannot authorize the replacement upload of the same key', async () => {
    await withStore(async db => {
      await register(db, { project: 'proj_a', key: 'held', size: 1 }, GENERATION(1));
      await proofFor(db, 'held', GENERATION(1));
      await holder(db, 'held');
      const holders = [{ p: 'proj_a', s: 's', k: 'held', i: 'source' }];
      await releaseHolders(db, holders, LATER);
      expect(await generationOf(db, 'held')).toBeNull();
      await register(db, { project: 'proj_a', key: 'held', size: 1 }, GENERATION(2));
      await releaseHolders(db, holders, LATER + 2);
      await drain(db, objectStore().blobs, LATER + 3);
      expect(await generationOf(db, 'held')).toBe(GENERATION(2));
      expect((await db.prepare('SELECT COUNT(*) n FROM blob_release_candidates').first<{ n: number }>())!.n).toBe(0);
    });
  }, 120_000);

  it('a holder releasing a blob inside the upload grace leaves it until the grace has passed, whoever registered it', async () => {
    await withStore(async db => {
      await db.batch([registerRow(db, { projectId: 'proj_a', key: 'young', size: 1, mediaType: 'text/plain', tokenId: 'credential', receivedAt: NOW, generation: GENERATION(4), authority: ALWAYS })]);
      await proofFor(db, 'young', GENERATION(4));
      await holder(db, 'young');
      await releaseHolders(db, [{ p: 'proj_a', s: 's', k: 'young', i: 'source' }], NOW);
      await drain(db, objectStore().blobs, NOW + 1);
      expect(await generationOf(db, 'young')).toBe(GENERATION(4));
      expect(await journalOf(db)).toEqual([]);
      expect((await db.prepare('SELECT COUNT(*) n FROM retired_objects').first<{ n: number }>())!.n).toBe(0);
      await drain(db, objectStore().blobs, LATER);
      expect(await generationOf(db, 'young')).toBeNull();
      expect((await db.prepare('SELECT COUNT(*) n FROM blob_release_candidates').first<{ n: number }>())!.n).toBe(0);
    });
  }, 120_000);

  it('a holder whose pass never registered its key cannot release a fresh upload of the same bytes', async () => {
    await withStore(async db => {
      await register(db, { project: 'proj_a', key: 'same', size: 1 }, GENERATION(3));
      await holder(db, 'same');
      await releaseHolders(db, [{ p: 'proj_a', s: 's', k: 'same', i: 'source' }], NOW);
      await drain(db, objectStore().blobs, NOW + 1);
      expect(await generationOf(db, 'same')).toBe(GENERATION(3));
      expect(await journalOf(db)).toEqual([]);
    });
  }, 120_000);

  it('releases only an unreferenced candidate, keeps a crash between journal and delete retryable, and never loses the row a live reference holds', async () => {
    await withStore(async db => {
      const store = objectStore();
      await register(db, { project: 'proj_a', key: 'held', size: 5 }, GENERATION(1));
      await register(db, { project: 'proj_a', key: 'free', size: 9 }, GENERATION(2));
      const [heldKey, freeKey] = [blobObjectKey('proj_a', 'held', GENERATION(1)), blobObjectKey('proj_a', 'free', GENERATION(2))];
      store.objects.add(heldKey); store.objects.add(freeKey);
      await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_a','s','m','credential',1,1)`).run();
      await db.prepare(`INSERT INTO attachments(project_id,attachment_id,session_id,event_id,blob_key,media_type,byte_size,created_at,token_id,received_at)
        VALUES('proj_a','a','s','e','held','text/plain',5,1,'credential',1)`).run();
      expect(await releaseNow(db, [{ projectId: 'proj_a', key: 'held' }, { projectId: 'proj_a', key: 'free' }], NOW)).toEqual({ released: 1, deferred: 0 });
      expect((await db.prepare(`SELECT key FROM blobs ORDER BY key`).all<{ key: string }>()).results).toEqual([{ key: 'held' }]);
      expect((await db.prepare(`SELECT physical FROM object_releases`).all<{ physical: string }>()).results).toEqual([{ physical: freeKey }]);
      expect(store.objects.has(freeKey)).toBe(true);
      await expectExact(db, 'after the decision, before the physical delete');
      await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs: store.blobs }, NOW + 1);
      expect(store.objects.has(freeKey)).toBe(false);
      expect(store.objects.has(heldKey)).toBe(true);
      expect((await db.prepare(`SELECT COUNT(*) n FROM object_releases`).first<{ n: number }>())!.n).toBe(0);
      await expectExact(db, 'after the physical delete');
    });
  }, 120_000);
});
