import { expect, test } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { indexFixture } from './helpers/vector-index.js';
import { cloudflareVectorStore } from '../../packages/myco-server/src/platform/cloudflare/vectors.js';
import { cloudflareEmbeddingProvider, EMBEDDING_MODEL } from '../../packages/myco-server/src/platform/cloudflare/embedding.js';
import { dispatchEmbeddingWork, embeddingKeepsAwake, embeddingSweepPending, runEmbeddingJob } from '../../packages/myco-server/src/core/embedding/jobs.js';
import { advanceEmbedding } from '../../packages/myco-server/src/core/embedding/step.js';
import { POWER_THRESHOLDS, runTick, tickPacer } from '../../packages/myco-server/src/core/tick.js';
import { stampRequest } from '../../packages/myco-server/src/core/activity.js';
import { settingsWriter } from '../../packages/myco-server/src/core/settings.js';
import { vectorId } from '@myco-server-worker/core/embedding/vectors.js';
import type { ServerEnv } from '../../packages/myco-server/src/core/adapters.js';

test('embedding backlog dispatches once without LLM credentials and respects the idle setting', async () => {
  const f = sqliteEnv();
  try {
    const now = Date.now(), launched: string[] = [];
    f.sqlite.query("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','agent','built-in',1,?)").run(now);
    f.sqlite.query("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','spore','myco-agent','project architecture','decision',?)").run(now);
    const env: ServerEnv = { ...f.serverEnv, origin: 'https://myco.example', vectors: cloudflareVectorStore(indexFixture()),
      embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey: JSON.stringify(['cloudflare', EMBEDDING_MODEL]) }),
      harnessLaunch: async (spec) => { launched.push(spec.runId); },
    };
    expect(await embeddingKeepsAwake(env, now)).toBe(true);
    const attempts = await Promise.all([dispatchEmbeddingWork(env, now), dispatchEmbeddingWork(env, now)]);
    expect(attempts.reduce((a, b) => a + b)).toBe(1);
    expect(launched).toHaveLength(1);
    expect(f.sqlite.query('SELECT task, provider, project_id FROM agent_runs').all()).toEqual([{ task: 'embedding-reconcile', provider: 'embedding', project_id: 'proj_1' }]);
    expect(await dispatchEmbeddingWork(env, now + 60_000)).toBe(0);
    await settingsWriter(f.db).setLeaf('embedding.prevent_deep_sleep', false, 'operator', now);
    expect(await embeddingKeepsAwake(env, now)).toBe(false);
    expect(await dispatchEmbeddingWork({ ...env, embeddingProvider: async () => null }, now)).toBe(0);
  } finally { f.sqlite.close(); }
});

test('keeps one embedding run in flight across the Deployment: the next Project waits for it to close', async () => {
  const f = sqliteEnv();
  try {
    const now = Date.now(), launched: string[] = [];
    f.sqlite.query("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','agent','built-in',1,?)").run(now);
    f.sqlite.query("INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES('proj_2','two',?)").run(now);
    for (const project of ['proj_1', 'proj_2']) {
      f.sqlite.query("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES(?,'spore','myco-agent','project architecture','decision',?)").run(project, now);
    }
    const env: ServerEnv = { ...f.serverEnv, origin: 'https://myco.example', vectors: cloudflareVectorStore(indexFixture()),
      embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey: JSON.stringify(['cloudflare', EMBEDDING_MODEL]) }),
      harnessLaunch: async (spec) => { launched.push(spec.runId); },
    };
    const runs = () => f.sqlite.query("SELECT project_id FROM agent_runs WHERE task = 'embedding-reconcile' ORDER BY started_at, project_id").all();
    expect(await dispatchEmbeddingWork(env, now)).toBe(1);
    expect(runs()).toEqual([{ project_id: 'proj_1' }]);
    // A chained tick while that run is still in flight starts nothing, for this Project or another.
    expect(await dispatchEmbeddingWork(env, now + 2_000)).toBe(0);
    expect(await dispatchEmbeddingWork(env, now + 120_000)).toBe(0);
    expect(launched).toHaveLength(1);
    f.sqlite.query("UPDATE agent_runs SET status = 'completed', completed_at = ? WHERE task = 'embedding-reconcile'").run(now + 130_000);
    expect(await dispatchEmbeddingWork(env, now + 140_000)).toBe(1);
    expect(runs()).toEqual([{ project_id: 'proj_1' }, { project_id: 'proj_2' }]);
  } finally { f.sqlite.close(); }
});


for (const restore of [false, true]) test(`archived vector housekeeping stays retire-only ${restore ? 'across restoration' : 'across duplicate wakes'}`, async () => {
  let restored = false;
  const f = sqliteEnv({ onSql: (sql, sqlite) => {
    if (restore && !restored && sql.startsWith('SELECT COALESCE(queued_at, started_at) AS at FROM agent_runs')) {
      sqlite.run("UPDATE projects SET archived_at=NULL WHERE project_id='proj_1'");
      restored = true;
    }
  } });
  try {
    const now = Date.now(), launched: string[] = [];
    f.sqlite.run("UPDATE projects SET archived_at=?", [now]);
    f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','agent','built-in',1,?)", [now]);
    f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','unbuilt','myco-agent','pending source','decision',?)", [now]);
    const modelKey = JSON.stringify(['cloudflare', EMBEDDING_MODEL]);
    const id = await vectorId({ projectId: 'proj_1', modelKey }, 'spore', 'gone', 'v');
    f.sqlite.run("INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at) VALUES('proj_1',?,?,'spore','gone','v',1,1)", [modelKey, id]);
    const env: ServerEnv = { ...f.serverEnv, origin: 'https://myco.example', vectors: cloudflareVectorStore(indexFixture()),
      embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey: JSON.stringify(['cloudflare', EMBEDDING_MODEL]) }),
      harnessLaunch: async (spec) => { launched.push(spec.runId); },
    };
    expect(await embeddingKeepsAwake(env, now)).toBe(true);
    expect(await embeddingSweepPending(env, now)).toBe(false);
    const attempts = await Promise.all(Array.from({ length: restore ? 1 : 2 }, () => dispatchEmbeddingWork(env, now)));
    expect(attempts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(restored).toBe(restore);
    expect(f.sqlite.query('SELECT ready FROM embedding_receipts').get()).toEqual({ ready: -1 });
    if (!restore) expect(await runEmbeddingJob(env, now)).toEqual({ changed: 0, more: false });
    expect(launched).toEqual([]);
    expect(f.sqlite.query('SELECT count(*) AS n FROM embedding_receipts').get()).toEqual({ n: 1 });
  } finally { f.sqlite.close(); }
});


for (const archived of [['proj_1'], ['proj_0', 'proj_1']]) test(`archived retirement of five orphans per Project (${archived.length} Projects) does not delay a live Project embedding launch`, async () => {
  const f = sqliteEnv();
  try {
    const now = Date.now(), launched: string[] = [];
    for (const projectId of archived) {
      f.sqlite.run('INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES(?,?,?)', [projectId, projectId, now]);
      f.sqlite.run('UPDATE projects SET archived_at=? WHERE project_id=?', [now, projectId]);
    }
    f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','agent','built-in',1,?)", [now]);
    f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_2','unbuilt','myco-agent','pending source','decision',?)", [now]);
    const modelKey = JSON.stringify(['cloudflare', EMBEDDING_MODEL]);
    for (const projectId of archived) for (let n = 0; n < 5; n++) {
      const id = await vectorId({ projectId, modelKey }, 'spore', 'gone_' + n, 'v');
      f.sqlite.run("INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at) VALUES(?,?,?,'spore',?,'v',1,1)", [projectId, modelKey, id, 'gone_' + n]);
    }
    const env: ServerEnv = { ...f.serverEnv, origin: 'https://myco.example', vectors: cloudflareVectorStore(indexFixture()),
      embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey }),
      harnessLaunch: async (spec) => { launched.push(spec.runId); },
    };
    await dispatchEmbeddingWork(env, now);
    expect(launched).toHaveLength(1);
    expect(f.sqlite.query('SELECT project_id FROM agent_runs').all()).toEqual([{ project_id: 'proj_2' }]);
    expect(f.sqlite.query('SELECT count(*) AS n FROM embedding_receipts WHERE ready=1').get()).toEqual({ n: archived.length * 5 - 1 });
  } finally { f.sqlite.close(); }
});

/** One session on a server nobody uses afterwards, its clock followed wake by wake while the vector store refuses writes, or the reads a plan's sections or the scoring of two spores need, until `refusing` says otherwise. */
async function afterOneSession(hours: number, options: { keepAwake: boolean; refusing: (at: number) => boolean; refuses?: 'reads' | 'scoring'; projects?: number }) {
  const f = sqliteEnv();
  try {
    const start = Date.now();
    let now = start;
    f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','agent','built-in',1,?)", [now]);
    f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','spore','myco-agent','project architecture','decision',?)", [now]);
    if (options.refuses === 'scoring') f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','second','myco-agent','project tests','decision',?)", [now]);
    for (let n = 2; n <= (options.projects ?? 1); n++) {
      f.sqlite.run('INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES(?,?,?)', [`proj_${n}`, `project ${n}`, now]);
      for (const id of ['spore', 'second']) f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES(?,?,'myco-agent','project architecture','decision',?)", [`proj_${n}`, `${id}_${n}`, now]);
    }
    if (options.refuses === 'reads') f.sqlite.run(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content,content_hash,status,created_at,updated_at,token_id,received_at)
      VALUES('proj_1','plan','session','event','machine',?,'hash','active',1,1,'token',1)`, ['# One\n\nfirst part\n\n# Two\n\nsecond part\n']);
    await settingsWriter(f.db).setLeaf('embedding.prevent_deep_sleep', options.keepAwake, 'operator', now);
    await stampRequest(f.db, now);
    const store = cloudflareVectorStore(indexFixture());
    const started: number[] = [], waiting: string[] = [];
    const awake: number[] = [];
    const refused = (what: 'reads' | 'writes') => { if (what === (options.refuses === undefined ? 'writes' : 'reads') && options.refusing(now - start)) throw new Error('index unavailable'); };
    const env: ServerEnv = { ...f.serverEnv, origin: 'https://myco.example',
      vectors: { ...store, upsert: async (...args: Parameters<typeof store.upsert>) => { refused('writes'); return store.upsert(...args); },
        get: async (...args: Parameters<typeof store.get>) => { refused('reads'); return store.get(...args); } },
      embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey: JSON.stringify(['cloudflare', EMBEDDING_MODEL]) }),
      harnessLaunch: async (spec) => { started.push(now - start); waiting.push(spec.runId); },
    };
    const pacer = tickPacer();
    const states = new Set<string>();
    let indexedAt: number | null = null;
    const unscored = "SELECT 1 FROM embedding_receipts WHERE type='spore' AND neighbor_mean IS NULL";
    const unindexed = () => (options.refuses === 'scoring' ? f.sqlite.query(unscored).get() : null) ?? f.sqlite.query('SELECT 1 FROM embedding_versions v WHERE NOT EXISTS (SELECT 1 FROM embedding_receipts r WHERE r.project_id=v.project_id AND r.type=v.type AND r.record_id=v.record_id AND r.ready=1)').get();
    while (now - start < hours * 60 * 60_000) {
      const { state, nextWakeMs } = await runTick(env, now, { wake: 'clock', pacer });
      states.add(state);
      for (const id of waiting.splice(0)) {
        const { project_id: project } = f.sqlite.query('SELECT project_id FROM agent_runs WHERE id=?').get(id) as { project_id: string };
        const outcome = await advanceEmbedding(env, project, now).then(() => 'completed', () => 'failed');
        f.sqlite.run('UPDATE agent_runs SET status=?,completed_at=? WHERE id=?', [outcome, now, id]);
        if (unindexed() === null) indexedAt ??= now - start;
      }
      if (await embeddingKeepsAwake(env, now)) awake.push(now - start);
      if (nextWakeMs === null) break;
      now += Math.max(1_000, nextWakeMs);
    }
    return { started, states, indexedAt, awake, endedAfter: now - start };
  } finally { f.sqlite.close(); }
}

test.each(['writes', 'reads', 'scoring'] as const)('%s the vector store keeps refusing are tried less and less often, the server rests in between, and they land once it takes them', async (refuses) => {
  const recovers = 8 * 60 * 60_000;
  const { started, states, indexedAt } = await afterOneSession(10, { keepAwake: true, refusing: (at) => at < recovers, ...(refuses === 'writes' ? {} : { refuses }) });
  const waits = started.slice(1).map((at, n) => at - started[n]!);
  expect(waits.length).toBeGreaterThan(4);
  expect(waits[0]).toBeLessThan(5 * 60_000);
  expect(Math.max(...waits)).toBeGreaterThanOrEqual(60 * 60_000);
  expect(started.length).toBeLessThan(20);
  expect(states).toContain('sleep');
  expect(indexedAt).toBeGreaterThanOrEqual(recovers);
  expect(indexedAt).toBeLessThan(recovers + 70 * 60_000);
});

test('with more projects than one page of waiting work, a store that answers no scoring read still lets the server rest between tries', async () => {
  const { started, awake } = await afterOneSession(8, { keepAwake: true, refusing: () => true, refuses: 'scoring', projects: 40 });
  const late = started.filter((at) => at > 4 * 60 * 60_000);
  expect(late.length).toBeGreaterThan(0);
  expect(late.length).toBeLessThan(10);
  expect(awake.filter((at) => at > 4 * 60 * 60_000).length).toBeLessThan(10);
});

test('indexing does not count as someone using the server: told not to stay awake for it, the server goes to deep sleep on time', async () => {
  const { started, states, endedAfter } = await afterOneSession(6, { keepAwake: false, refusing: () => true });
  expect(started.length).toBeGreaterThan(0);
  expect(states).toContain('deep_sleep');
  expect(endedAfter).toBeLessThan(POWER_THRESHOLDS.deepSleepMs + 10 * 60_000);
});
