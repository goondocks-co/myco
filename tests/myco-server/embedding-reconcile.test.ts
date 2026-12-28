import { DIAGNOSTIC_PAYLOADS } from '../helpers/secret-corpus.ts';
import { afterEach, expect, test } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import type { ServerEnv } from '../../packages/myco-server/src/core/adapters.js';
import { configureSqliteLibrary } from '../../packages/myco-server/src/platform/bun/sqlite-library.js';
import { sqliteVectorStore } from '../../packages/myco-server/src/platform/bun/vectors.js';
import { reconcileEmbedding } from '../../packages/myco-server/src/core/embedding/reconcile.js';
import { resetEmbeddingIndex } from '../../packages/myco-server/src/db/embeddings/work.js';
import { EmbeddingUnavailable, type EmbeddingProvider } from '../../packages/myco-server/src/core/embedding/provider.js';
import { searchDeployment } from './helpers/search-fixture.js';
import { hasEmbeddingWork } from '../../packages/myco-server/src/core/embedding/work.js';
import { catchUpProjections } from '../../packages/myco-server/src/db/projections/catchup.js';
import { modelReadiness } from '../../packages/myco-server/src/db/embeddings/status.js';
import { tombstoneSession } from './helpers/session-deletion.js';

configureSqliteLibrary();
const opened: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });
function fixture() {
  const f = sqliteEnv(); opened.push(f);
  const insert = (table: string, row: Record<string, unknown>) => f.sqlite.query(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row) as never[]);
  insert('projects', { project_id: 'p', name: 'project', created_at: 1 });
  insert('agents', { id: 'a', name: 'agent', source: 'built-in', enabled: 1, created_at: 1 });
  insert('sessions', { project_id: 'p', session_id: 's', machine_id: 'm', created_by_token_id: 't', first_received_at: 1, last_received_at: 1, holds_content: 1, title: 'an unsummarized session' });
  const spore = (id: string, content: string) => insert('spores', { project_id: 'p', id, agent_id: 'a', content, observation_type: 'decision', created_at: 1 });
  const calls: string[] = [];
  const provider: EmbeddingProvider = { modelKey: 'test-model', embed: async (text) => { calls.push(text); return text.includes('unrelated') ? [0, 1] : [1, 0]; } };
  const vectors = sqliteVectorStore(f.sqlite);
  const context = { db: f.db, blobs: f.bucket, vectors, provider };
  const search = (query: string, mode = 'semantic', options: import('@goondocks/myco-shared/search-types').SearchOptions = { query }) => searchDeployment({ db: f.db, vectors, embeddingProvider: async () => context.provider } as unknown as ServerEnv, { projectId: 'p' }, { ...options, query, mode }, 'member:test');
  const step = (now = 1000) => reconcileEmbedding(context, 'p', now);
  const index = async () => { while (await hasEmbeddingWork(f.db, 'p', context.provider.modelKey, 10000)) await step(10000); };
  return { ...f, spore, calls, provider, context, search, step, insert, index };
}

test('deleted sessions are hidden by both searches while saved knowledge remains, then their vectors are reclaimed', async () => {
  const f = fixture();
  f.sqlite.run("UPDATE sessions SET title='architecture', summary='architecture summary' WHERE project_id='p' AND session_id='s'");
  f.spore('kept', 'architecture decision');
  f.sqlite.run("UPDATE spores SET session_id='s' WHERE project_id='p' AND id='kept'");
  for (let i = 0; i < 4; i++) await f.step();
  for (const mode of ['semantic', 'fts']) expect((await f.search('architecture', mode)).hits.map((r) => r.id).sort()).toEqual(['kept', 's']);
  const question = 'Explain the architecture decisions concerning storage capture delivery events sessions titles summaries projects members authentication records retention indexing embeddings';
  expect(await f.search(question)).toMatchObject({ mode: 'semantic', hits: expect.arrayContaining([expect.objectContaining({ id: 'kept' })]) });
  expect(f.calls).toContain(question);
  f.insert('session_tombstones', { project_id: 'p', session_id: 's', created_at: 2, created_by: 'operator' });
  for (const mode of ['semantic', 'fts']) expect((await f.search('architecture', mode)).hits.map((r) => r.id)).toEqual(['kept']);
  await tombstoneSession(f.serverEnv, { projectId: 'p' }, 's', 'operator', 3);
  for (let i = 0; i < 4; i++) await f.step();
  expect(f.sqlite.query("SELECT metadata_json FROM local_vectors WHERE project_id='p'").all()).toHaveLength(1);
  expect((await f.search('architecture')).hits.map((r) => r.id)).toEqual(['kept']);
});

test('rebuilds a recovered empty index without changing source knowledge or another project', async () => {
  const f = fixture();
  f.spore('one', 'durable architecture');
  f.spore('two', 'unrelated observation');
  for (let i = 0; i < 6; i++) await f.step();
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 1000)).toBe(false);
  const sources = f.sqlite.query('SELECT * FROM spores ORDER BY id').all();
  const versions = f.sqlite.query('SELECT project_id, type, record_id, revision FROM embedding_versions ORDER BY record_id').all();
  f.sqlite.run("INSERT INTO embedding_cursors(project_id,hubness_model,hubness_count) VALUES ('proj_1','other-model',4)");
  f.sqlite.run("DELETE FROM local_vectors WHERE project_id = 'p'");
  expect((await f.search('architecture')).hits.map(r => r.id)).toEqual(['one']);
  expect(await f.step()).toEqual({ phase: 'settled', processed: 0 });
  const retire = async () => { while ((await catchUpProjections(f.db, { budget: { calls: 200, wallMs: 10_000 } })).more); };
  await resetEmbeddingIndex(f.db, 'p');
  expect(await modelReadiness(f.db, 'p', f.provider.modelKey, 2000)).toMatchObject({ state: 'building' });
  await retire();
  expect(await modelReadiness(f.db, 'p', f.provider.modelKey, 2000)).toMatchObject({ state: 'ready', ready: 0 });
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 2000)).toBe(true);
  await resetEmbeddingIndex(f.db, 'p');
  await retire();
  for (let i = 0; i < 6; i++) await f.step(2000);
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 2000)).toBe(false);
  expect((await f.search('architecture')).hits.map((row) => row.id)).toEqual(['one']);
  expect(f.sqlite.query('SELECT * FROM spores ORDER BY id').all()).toEqual(sources);
  expect(f.sqlite.query('SELECT project_id, type, record_id, revision FROM embedding_versions ORDER BY record_id').all()).toEqual(versions);
  expect(f.sqlite.query("SELECT hubness_model,hubness_count FROM embedding_cursors WHERE project_id='proj_1'").get())
    .toEqual({ hubness_model: 'other-model', hubness_count: 4 });
});

test('a status change during the provider call never publishes an eligible vector and is swept', async () => {
  const f = fixture();
  f.spore('one', 'architecture');
  f.context.provider = { ...f.provider, embed: async () => {
    f.sqlite.query("UPDATE spores SET status = 'superseded' WHERE id = 'one'").run();
    return [1, 0];
  } };
  await f.step();
  expect((await f.search('architecture')).hits).toEqual([]);
  expect((await f.step()).phase).toBe('orphans');
  expect(f.sqlite.query('SELECT COUNT(*) AS n FROM local_vectors').get()).toEqual({ n: 0 });
  expect((await f.step()).phase).toBe('settled');
});

test('journals interrupted writes and advances fairly to the next namespace before retrying', async () => {
  const f = fixture();
  f.sqlite.query("UPDATE sessions SET summary = 'session summary' WHERE session_id = 's'").run();
  f.spore('one', 'spore decision');
  f.context.provider = { ...f.provider, embed: async () => { throw new EmbeddingUnavailable('offline'); } };
  await expect(f.step()).rejects.toThrow('offline');
  expect(f.sqlite.query('SELECT type, ready FROM embedding_receipts').all()).toEqual([{ type: 'session', ready: 0 }]);
  f.context.provider = f.provider;
  await f.step(61_000);
  expect(f.calls[0]).toContain('spore decision');
  await f.step(61_000);
  expect(f.calls[1]).toContain('session summary');
  expect((await f.search('decision')).hits.map((r) => r.type).sort()).toEqual(['session', 'spore']);
});

for (const leak of DIAGNOSTIC_PAYLOADS) {
  test(`source failure storage omits ${leak.name} and retains the HTTP status`, async () => {
    const f = fixture();
    f.spore('refused', 'source knowledge');
    f.context.provider = { ...f.provider, embed: async () => { throw new EmbeddingUnavailable('failed', { kind: 'http', status: 400, retryAfterMs: null, detail: leak.command }); } };
    expect(await f.step()).toEqual({ phase: 'passed-over', processed: 1 });
    const stored = JSON.stringify(f.sqlite.query('SELECT reason FROM embedding_source_failures').all());
    expect(stored).toContain('HTTP 400');
    for (const secret of leak.secrets) expect(stored).not.toContain(secret);
    expect(await f.step()).toEqual({ phase: 'settled', processed: 0 });
  });
}

test('semantic hits honor agent and branch, lead with the spore line and retain its earliest consolidated source date', async () => {
  const f = fixture();
  f.sqlite.run("UPDATE sessions SET agent='codex',branch='wanted',started_at=1000 WHERE project_id='p' AND session_id='s'");
  f.insert('sessions', { project_id: 'p', session_id: 'other', machine_id: 'm', created_by_token_id: 't', first_received_at: 1, last_received_at: 1, agent: 'claude-code', branch: 'elsewhere' });
  f.spore('wanted', 'architecture decision');
  f.spore('other', 'architecture elsewhere');
  f.sqlite.run("UPDATE spores SET session_id='other',agent_line='Keep architecture bounded.' WHERE project_id='p'");
  f.sqlite.run("UPDATE spores SET session_id='s',created_at=5000,updated_at=9000 WHERE project_id='p' AND id='wanted'");
  f.spore('source', 'architecture source');
  f.sqlite.run("UPDATE spores SET status='consolidated',created_at=500 WHERE id='source'");
  f.insert('resolution_events', {project_id:'p',id:'merged',agent_id:'a',spore_id:'source',action:'consolidate',new_spore_id:'wanted',created_at:9000});
  await f.step(10000);
  await f.step(10000);
  for (const filters of [{ agent: 'codex' }, { branch: 'wanted' }]) {
    const options = { query: 'architecture', type: 'spore', ...filters };
    const semantic = await f.search('architecture', 'semantic', options);
    expect(semantic).toMatchObject({ mode: 'semantic', hits: [{ id: 'wanted', title: 'Keep architecture bounded.', observation_type: 'decision', status: 'active', learned_at: new Date(500).toISOString() }] });
    const words = await f.search('architecture', 'fts', options);
    expect(words.hits[0]!.learned_at).toBe(new Date(500).toISOString());
    expect(semantic.hits.map(r => r.id)).toEqual(words.hits.map(r => r.id));
  }
});
