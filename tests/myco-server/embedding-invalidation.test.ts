import { describe, expect, test } from 'bun:test';
import { withEmbeddingStore } from './helpers/embedding-work-store.js';
import { WORK_PREDICATE_VERSION } from '@myco-server-worker/core/embedding/work-state.js';
import { hasEmbeddingWork } from '@myco-server-worker/core/embedding/work.js';
import { prepareEmbeddingDue } from '@myco-server-worker/db/embeddings/work.js';

const NOW = 10 ** 12;

describe.each(['native', 'D1'])('%s embedding invalidation paths', (target) => {

  test('predicate upgrades recheck clean markers and session eligibility transitions remain atomic', async () => {
    await withEmbeddingStore(target, async (db) => {
      while ((await prepareEmbeddingDue(db, 'p', 'm')).more);
      expect(await hasEmbeddingWork(db, 'p', 'm', NOW)).toBe(false);
      const scopes = (await db.prepare("SELECT scope FROM embedding_work_state WHERE project_id='p'").all<{ scope: string }>()).results;
      for (const row of scopes) expect(JSON.parse(row.scope).predicate).toBe(WORK_PREDICATE_VERSION);
      await db.prepare("UPDATE embedding_work_state SET scope='old-predicate' WHERE project_id='p'").run();
      expect(await hasEmbeddingWork(db, 'p', 'm', NOW + 1)).toBe(false);
      for (const row of (await db.prepare("SELECT scope FROM embedding_work_state WHERE project_id='p'").all<{ scope: string }>()).results) {
        expect(JSON.parse(row.scope).predicate).toBe(WORK_PREDICATE_VERSION);
      }
      await db.prepare("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('p','s','machine','token',1,1)").run();
      expect(await hasEmbeddingWork(db, 'p', 'm', NOW + 2)).toBe(false);
      await db.batch([db.prepare("UPDATE sessions SET summary='eligible' WHERE project_id='p' AND session_id='s'")]);
      expect(await hasEmbeddingWork(db, 'p', 'm', NOW + 3)).toBe(true);
      await db.prepare(`INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
        SELECT project_id,'m',record_id,type,record_id,revision,1,1 FROM embedding_versions WHERE project_id='p'`).run();
      expect(await hasEmbeddingWork(db, 'p', 'm', NOW + 4)).toBe(false);
      await db.batch([db.prepare("UPDATE sessions SET summary=NULL WHERE project_id='p' AND session_id='s'")]);
      expect(await hasEmbeddingWork(db, 'p', 'm', NOW + 5)).toBe(true);
    });
  }, 30_000);
});
