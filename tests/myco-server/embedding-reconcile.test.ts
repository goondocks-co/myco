import { previewPromptItems } from '@myco-server-worker/core/injection.js';
import { VECTOR_QUERY_LIMIT } from '@myco-server-worker/core/embedding/vectors.js';
import { DIAGNOSTIC_PAYLOADS } from '../helpers/secret-corpus.ts';
import { afterEach, expect, test } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import type { ServerEnv } from '../../packages/myco-server/src/core/adapters.js';
import { configureSqliteLibrary } from '../../packages/myco-server/src/platform/bun/sqlite-library.js';
import { sqliteVectorStore } from '../../packages/myco-server/src/platform/bun/vectors.js';
import { reconcileEmbedding } from '../../packages/myco-server/src/core/embedding/reconcile.js';
import { resetEmbeddingIndex } from '../../packages/myco-server/src/db/embeddings/work.js';
import { EmbeddingUnavailable, type EmbeddingProvider } from '../../packages/myco-server/src/core/embedding/provider.js';
import {
  searchDeployment,
} from '../../packages/myco-server/src/core/search.js';
import { hasEmbeddingWork } from '../../packages/myco-server/src/core/embedding/work.js';
import { catchUpProjections } from '../../packages/myco-server/src/db/projections/catchup.js';
import { modelReadiness } from '../../packages/myco-server/src/db/embeddings/status.js';
import { tombstoneSession } from './helpers/session-deletion.js';
import { changePlanStatus } from '@myco-server-worker/core/plans.js';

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

test('plan sections keep unchanged vectors on edit and disappear with their session', async () => {
  const f = fixture();
  f.insert('plans', { project_id: 'p', plan_key: 'plan-1', session_id: 's', event_id: 'e-plan', machine_id: 'm', token_id: 't', title: 'Operations', content: '## Start\nDrain the queue.\n## Stop\nunrelated', content_hash: 'h', status: 'active', updated_by: 'm', created_at: 1, updated_at: 1, received_at: 1 });
  for (let i = 0; i < 4; i++) await f.step();
  expect((await f.search('architecture')).hits.map(hit => hit.title)).toEqual(['Operations / Start']);
  f.calls.length = 0;
  f.sqlite.run("UPDATE plans SET event_id='edit', content_hash='new', content=replace(content,'unrelated','Pause the worker.')");
  for (let i = 0; i < 4; i++) await f.step();
  expect(f.calls.sort()).toEqual(['Operations\n## Start\nDrain the queue.\n## Stop\nPause the worker.', 'Operations / Stop\nPause the worker.']);
  expect((await f.search('architecture')).hits.map(hit => hit.title).sort()).toEqual(['Operations / Start', 'Operations / Stop']);
  f.insert('session_tombstones', { project_id: 'p', session_id: 's', created_at: 2, created_by: 'operator' });
  expect(await f.search('Operations', 'auto', { query: 'Operations', limit: 1 })).toMatchObject({ hits: [], nextCursor: null });
});

test('prompt preview still attaches a headed plan after section indexing', async () => {
  const f = fixture();
  for (const [i, status] of ['abandoned', 'in_progress', 'completed', 'active', 'active'].entries()) {
    f.spore('note-' + i, 'Batch ' + i);
    f.insert('plans', { project_id: 'p', plan_key: 'plan-' + i, session_id: 's', event_id: 'e', machine_id: 'm', token_id: 't',
      title: 'Delivery ' + i, content: '## Retry\nKeep pending batches', content_hash: 'h', status, created_at: 1, updated_at: 1, received_at: 1 });
  }
  f.context.provider.embed = async text => {
    if (text.startsWith('Batch')) return [1, 1 + Number(text[6]) / 100, 0];
    if (!text.startsWith('Delivery')) return [1, 0, 0];
    const i = Number(text['Delivery '.length]);
    const x = 0.8 - i / 100, y = Math.sqrt(1 - x * x);
    return [x, y * Math.cos(i / 5), y * Math.sin(i / 5)];
  };
  await f.index();
  const preview = await previewPromptItems(f.db, { projectId: 'p' }, { enabled: true, maxPerPrompt: 7 }, true,
    { prompt: 'Preserve pending batches while a disconnected member reconnects and retries delivery.', now: 10000 }, async () => f.context);
  expect(preview.attached.map(item => item.id)).toContain('plan-1');
});

test('history finds both current and completed headed plans by meaning alone', async () => {
  const f = fixture();
  for (const status of ['active', 'completed']) f.insert('plans', { project_id: 'p', plan_key: status, session_id: 's', event_id: 'e', machine_id: 'm',
    token_id: 't', title: 'Operations', content: '## Start\nDrain the queue.', content_hash: 'h', status, created_at: 1, updated_at: 1, received_at: 1 });
  await f.index();
  const query = 'architecture';
  const history = await f.search(query, 'semantic', { query, type: 'plan', status: 'all' });
  expect(history.hits.map(hit => hit.id).sort()).toEqual(['active', 'completed']);
  expect(history.hits.every(hit => !hit.section)).toBe(true);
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

test('a plan status edit stamps the plan once and invalidates indexed metadata', async () => {
  const f = fixture();
  f.insert('plans', { project_id: 'p', plan_key: 'plan', session_id: 's', event_id: 'e', machine_id: 'm', title: 'architecture', content: 'a plan', content_hash: 'hash', status: 'active', created_at: 1, updated_at: 1, token_id: 't', received_at: 1 });
  await f.step();
  expect((await f.search('architecture')).hits).toHaveLength(1);
  expect(await changePlanStatus({ db: f.db, blobs: f.bucket }, { projectId: 'p' }, 'plan', 'completed', 'operator', 2)).toMatchObject({ status: 'completed', updatedAt: 2 });
  expect((await f.search('architecture')).hits).toEqual([]);
  expect(await changePlanStatus({ db: f.db, blobs: f.bucket }, { projectId: 'p' }, 'plan', 'completed', 'operator', 3)).toMatchObject({ status: 'completed', updatedAt: 2 });
  expect((await f.step()).phase).toBe('stale');
  expect((await f.search('architecture')).hits).toEqual([]);
});

test('indexes summaries only, invalidates source edits immediately and reconciles a changed model', async () => {
  const f = fixture();
  f.spore('one', 'a durable decision');
  expect(await f.step()).toEqual({ phase: 'missing', processed: 1 });
  expect(f.calls).toHaveLength(1);
  expect((await f.search('architecture')).hits.map((r) => r.id)).toEqual(['one']);
  f.sqlite.query("UPDATE spores SET content = 'unrelated decision' WHERE id = 'one'").run();
  expect((await f.search('architecture')).hits).toEqual([]);
  expect(await f.step()).toEqual({ phase: 'stale', processed: 1 });
  expect((await f.search('architecture')).hits).toEqual([]);
  f.context.provider = { ...f.provider, modelKey: 'model-two' };
  expect((await f.search('unrelated')).hits.map(r => r.id)).toEqual(['one']);
  expect(await f.step()).toEqual({ phase: 'stale', processed: 1 });
  expect((await f.search('unrelated')).hits.map((r) => r.id)).toEqual(['one']);
  expect((await f.step()).phase).toBe('orphans');
  expect((await f.step()).phase).toBe('orphans');
  expect((await f.step()).phase).toBe('settled');
});

test('falls back explicitly for empty vectors, cards and unavailable providers, while propagating other errors', async () => {
  const f = fixture();
  f.spore('one', 'unrelated architecture');
  await f.step();
  const zero = await f.search('architecture', 'auto');
  expect(zero).toMatchObject({ mode: 'fts', fallback_reason: 'empty_semantic', provider_unavailable: false, hits: [{ id: 'one' }] });
  f.context.provider = { modelKey: f.provider.modelKey, embed: async () => { throw new EmbeddingUnavailable('offline'); } };
  expect(await f.search('architecture', 'auto')).toMatchObject({ mode: 'fts', provider_unavailable: true, hits: [{ id: 'one' }] });
  expect(await f.search('architecture', 'semantic')).toMatchObject({ mode: 'fts', fallback_reason: 'provider_unavailable', provider_unavailable: true, hits: [{ id: 'one' }] });
  f.insert('turn_cards', { project_id: 'p', session_id: 's', turn_key: 'prompt', state: 'carded', card: 'architecture conversation', created_at: 1 });
  expect(await f.search('architecture', 'semantic', { query: 'architecture', type: 'card' }))
    .toMatchObject({ mode: 'fts', fallback_reason: 'no_vectors', provider_unavailable: false, hits: [{ id: 'prompt' }] });
  f.context.provider = { modelKey: f.provider.modelKey, embed: async () => { throw new Error('invalid vector'); } };
  await expect(f.search('architecture', 'auto')).rejects.toThrow('invalid vector');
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

test('calibrates in bounded operations, waits for vector visibility, and takes a new spore in without recomputing every pair', async () => {
  const f = fixture();
  for (let i = 0; i < 52; i++) f.spore(`spore-${i}`, i < 26 ? 'architecture' : 'unrelated');
  for (let i = 0; i < 52; i++) expect((await f.step()).phase).toBe('missing');
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 1000)).toBe(true);
  const native = f.context.vectors;
  f.context.vectors = { ...native, get: async () => [] };
  expect(await f.step()).toEqual({ phase: 'visibility', processed: 0 });
  expect(f.sqlite.query('SELECT * FROM embedding_hubness_members').all()).toEqual([]);
  f.context.vectors = native;
  // Operations of 20 spores join over 0, 20 and 40 settled members: one page each.
  expect(await f.step()).toEqual({ phase: 'hubness', processed: 1 });
  expect(f.sqlite.query('SELECT state, COUNT(*) AS n FROM embedding_hubness_members GROUP BY state').all()).toEqual([{ state: 0, n: 20 }]);
  expect(await f.step()).toEqual({ phase: 'hubness', processed: 1 });
  expect(await f.step()).toEqual({ phase: 'hubness', processed: 1 });
  // At rest, a full page of the settled members moves to storage and the rest stay inline.
  expect(await f.step()).toEqual({ phase: 'hubness', processed: 1 });
  expect(f.sqlite.query("SELECT COUNT(*) AS n FROM embedding_hubness_members WHERE page_id IS NOT NULL AND vector = ''").get()).toEqual({ n: 50 });
  expect(await f.step()).toEqual({ phase: 'settled', processed: 0 });
  const stats = () => f.sqlite.query(`SELECT r.neighbor_mean, r.neighbor_std, s.content FROM embedding_receipts r
    JOIN spores s ON s.project_id = r.project_id AND s.id = r.record_id WHERE r.ready = 1`).all() as Array<{ neighbor_mean: number; neighbor_std: number; content: string }>;
  expect(stats()).toHaveLength(52);
  for (const r of stats()) {
    expect(r.neighbor_mean).toBeCloseTo(26 / 51, 9);
    expect(r.neighbor_std).toBeCloseTo(Math.sqrt((26 / 51) * (25 / 51)), 9);
  }
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 1000)).toBe(false);
  f.spore('new-spore', 'architecture');
  expect((await f.step()).phase).toBe('missing');
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 1000)).toBe(true);
  expect(await f.step()).toEqual({ phase: 'hubness', processed: 1 });
  expect(f.sqlite.query('SELECT hubness_count, hubness_cursor FROM embedding_cursors').get()).toEqual({ hubness_count: 52, hubness_cursor: expect.any(String) });
  expect(await f.step()).toEqual({ phase: 'hubness', processed: 1 });
  expect(await f.step()).toEqual({ phase: 'settled', processed: 0 });
  expect(f.sqlite.query('SELECT hubness_count, hubness_cursor FROM embedding_cursors').get()).toEqual({ hubness_count: 53, hubness_cursor: null });
  for (const r of stats()) {
    const mean = r.content === 'architecture' ? 26 / 52 : 27 / 52;
    expect(r.neighbor_mean).toBeCloseTo(mean, 9);
    expect(r.neighbor_std).toBeCloseTo(Math.sqrt(mean * (1 - mean)), 9);
  }
  expect(await hasEmbeddingWork(f.db, 'p', f.provider.modelKey, 1000)).toBe(false);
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

test('current plan states narrow vector selection while all admits completed plans', async () => {
  const f = fixture();
  f.context.provider = { ...f.provider, embed: async text => text.includes('current') ? [0.8,0.6] : [1,0] };
  for (const [id,status] of [...Array.from({length:VECTOR_QUERY_LIMIT},(_,i)=>[`past-${i}`,'completed']), ['open','active'], ['working','in_progress']]) {
    f.insert('plans', { project_id:'p',plan_key:id,session_id:'s',event_id:'e',machine_id:'m',token_id:'t',title:'architecture',
      content:status==='completed'?'architecture past':'architecture current',content_hash:id,status,created_at:1,updated_at:1,received_at:1 });
  }
  await f.index();
  const current = await f.search('architecture','semantic',{query:'architecture',type:'plan',limit:2});
  expect(current.mode).toBe('semantic');
  expect(current.hits.map(hit=>hit.id).sort()).toEqual(['open','working']);
  const all = await f.search('architecture','semantic',{query:'architecture',type:'plan',status:'all',limit:2});
  expect(all.mode).toBe('semantic');
  expect(all.hits.every(hit=>hit.status==='completed')).toBe(true);
});

test('a saturated vector query shortened by a branch filter falls through to all matching words', async () => {
  const f = fixture();
  f.sqlite.run("UPDATE sessions SET branch='wanted' WHERE project_id='p' AND session_id='s'");
  f.insert('sessions',{project_id:'p',session_id:'other',machine_id:'m',created_by_token_id:'t',first_received_at:1,last_received_at:1,branch:'elsewhere'});
  f.context.provider={...f.provider,embed:async text=>text.includes('other')?[0.99,0.14]:text.includes('far')?[0.8,0.6]:[1,0]};
  for (const id of [...Array.from({length:VECTOR_QUERY_LIMIT},(_,i)=>`other-${i}`),'near','far']) {
    f.spore(id,`architecture ${id}`);
    f.sqlite.run("UPDATE spores SET session_id=? WHERE project_id='p' AND id=?",[id.startsWith('other')?'other':'s',id]);
  }
  await f.index();
  const result=await f.search('architecture','semantic',{query:'architecture',type:'spore',branch:'wanted',limit:2});
  expect(result).toMatchObject({mode:'fts',fallback_reason:'filtered',provider_unavailable:false});
  expect(result.hits.map(hit=>hit.id).sort()).toEqual(['far','near']);
});
