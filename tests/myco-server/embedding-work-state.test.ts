import { prepareEmbeddingDue } from '@myco-server-worker/db/embeddings/work.js';
import { describe, expect, test } from 'bun:test';
import { hasEmbeddingWork } from '@myco-server-worker/core/embedding/work.js';
import { reconcileEmbedding } from '@myco-server-worker/core/embedding/reconcile.js';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import { withEmbeddingStore } from './helpers/embedding-work-store.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { indexFixture } from './helpers/vector-index.js';

const NOW = 10 ** 12;
const MODEL = 'm';
const plan = (db: RelationalStore, id: string, content = 'body') => db.prepare(`INSERT INTO plans
  (project_id,plan_key,session_id,event_id,machine_id,content,content_hash,status,created_at,updated_at,token_id,received_at)
  VALUES('p',?,'session','event','machine',?,'hash','active',1,1,'token',1)`).bind(id, content);
/** Registers and initializes the model's work for the Project, as its first embedding step does. */
const initialized = async (db: RelationalStore, model = MODEL) => { while ((await prepareEmbeddingDue(db, 'p', model)).more); };
const receipts = (db: RelationalStore) => db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
  SELECT project_id,'m',record_id,type,record_id,revision,1,1 FROM embedding_versions WHERE project_id='p'`);

describe.each(['native', 'D1'])('%s embedding work journal', (target) => {

  test('a concurrent source batch cannot be acknowledged by a drain that read an older revision', async () => {
    await withEmbeddingStore(target, async (db) => {
      await plan(db, 'initial').run();
      await receipts(db).run();
      await initialized(db);
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(false);
      await db.prepare("UPDATE embedding_work_state SET revision=revision+1 WHERE project_id='p' AND kind='embedding'").run();
      const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      // The drain parks at the commit that acknowledges the revision it read.
      const acknowledging = new WeakSet<PreparedStatement>();
      const draining: RelationalStore = {
        prepare: (sql) => {
          const statement = db.prepare(sql);
          if (!sql.startsWith('UPDATE embedding_work_state SET revision=revision+1,checked_revision')) return statement;
          return new Proxy(statement, { get: (target, key) => key === 'bind'
            ? (...values: unknown[]) => { const bound = target.bind(...values); acknowledging.add(bound); return bound; }
            : Reflect.get(target, key, target) });
        },
        batch: async (statements) => {
          if (statements.some((statement) => acknowledging.has(statement))) { reached.resolve(); await release.promise; }
          return db.batch(statements);
        },
      };
      const pending = hasEmbeddingWork(draining, 'p', MODEL, NOW);
      await reached.promise;
      try { await db.batch([plan(db, 'concurrent')]); } finally { release.resolve(); }
      expect(await pending).toBe(true);
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(true);
      const context = { db, blobs: memoryBlobStore(), vectors: cloudflareVectorStore(indexFixture()), provider: { modelKey: MODEL, embed: async () => [1, 0] } };
      expect((await reconcileEmbedding(context, 'p', NOW)).processed).toBe(1);
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(false);
    });
  }, 30_000);

  test('source writes and journal invalidation commit or roll back together', async () => {
    await withEmbeddingStore(target, async (db) => {
      await initialized(db);
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(false);
      const state = () => db.prepare("SELECT revision,checked_revision,pending FROM embedding_work_state WHERE project_id='p' AND kind='embedding'").first();
      const before = await state();
      await expect(db.batch([plan(db, 'rolled-back'), db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('p','duplicate',1)")])).rejects.toThrow();
      expect(await state()).toEqual(before);
      expect(await db.prepare("SELECT 1 FROM plans WHERE project_id='p' AND plan_key='rolled-back'").first()).toBeNull();
      await db.batch([plan(db, 'committed')]);
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(true);
      await receipts(db).run();
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(false);
      await db.prepare("UPDATE plans SET content='changed' WHERE project_id='p' AND plan_key='committed'").run();
      expect(await hasEmbeddingWork(db, 'p', MODEL, NOW)).toBe(true);
    });
  }, 30_000);
});
