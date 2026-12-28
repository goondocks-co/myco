/** What a search by meaning answers from the vector store's matches: only what the Project still holds, as it now reads. */
import { expect, test } from 'bun:test';
import { embedding_semanticSearch as semanticSearch, type embedding_SemanticSearch as SemanticSearch } from '@myco-server-worker/read/catalog/embedding.js';
import { seededSqlite, sqliteD1 } from './helpers/d1.js';

const MODEL = 'hydration-model';

test('answers no other Project\'s, deleted, outdated, unready or missing match, and narrows to one kind of note', async () => {
  const sqlite = seededSqlite();
  try {
    const db = sqliteD1(sqlite);
    sqlite.exec(`INSERT INTO agents(id,name,source,enabled,created_at) VALUES('agent','a','built-in',1,0);
      INSERT INTO sessions(holds_content,project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,title,summary,started_at,ended_at)
      VALUES (1,'proj_1','session','machine','token',1,1,'Session title','Summary',10,20),(1,'proj_1','deleted','machine','token',1,1,'Deleted','Still summarized',10,20),
      (1,'proj_2','foreign','machine','token',1,1,'Other','Other summary',10,20);
      INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES('proj_1','deleted',1,'token')`);
    for (const id of ['live', 'outdated', 'unready', 'other-model', 'superseded']) {
      sqlite.run(`INSERT INTO spores(project_id,id,agent_id,session_id,content,observation_type,status,created_at)
        VALUES('proj_1',?,'agent','session',?,'gotcha',?,1)`, [id, `body of ${id}`, id === 'superseded' ? 'superseded' : 'active']);
    }
    sqlite.run(`INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at,neighbor_mean,neighbor_std)
      SELECT project_id,?,record_id,type,record_id,revision,1,1,0.4,0.1 FROM embedding_versions`, [MODEL]);
    sqlite.exec(`UPDATE embedding_receipts SET revision='stale' WHERE record_id='outdated';
      UPDATE embedding_receipts SET ready=0 WHERE record_id='unready';
      UPDATE embedding_receipts SET model_key='other' WHERE record_id='other-model'`);
    const matches = [...sqlite.query('SELECT id FROM embedding_receipts ORDER BY id').all() as { id: string }[], { id: 'missing' }].map(({ id }, i) => ({ id, score: 0.9 - i / 100 }));
    expect(matches.map(({ id }) => id)).toEqual(expect.arrayContaining(['session', 'deleted', 'foreign', 'live', 'outdated', 'unready', 'other-model', 'superseded']));
    const semantic: SemanticSearch = {
      provider: { modelKey: MODEL, embed: async () => [1, 0] },
      vectors: { query: async () => matches, get: async () => [], upsert: async () => {}, delete: async () => {} },
    };
    const found = async (filters: Record<string, string> = {}) => (await semanticSearch(db, { projectId: 'proj_1' }, semantic, ['spore', 'plan', 'session'], { query: 'fixture prompt', ...filters }, 100))
      .hits.map((hit) => hit.id).sort();
    expect(await found()).toEqual(['live', 'session']);
    expect(await found({ observation_type: 'gotcha' })).toEqual(['live']);
  } finally { sqlite.close(); }
});
