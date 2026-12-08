/**
 * The write fence at the wake: while an operator holds a maintenance claim, the hosted clock and the self-hosted wake
 * loop start nothing — no run row, no launched work — and record one line; once released, the same backlog launches.
 */
import { afterEach, expect, it, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { DeploymentClock } from '@myco-server-worker/platform/cloudflare/deployment-clock.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { startBunWake } from '@myco-server-worker/platform/bun/wake.js';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { cloudflareEmbeddingProvider, EMBEDDING_MODEL } from '@myco-server-worker/platform/cloudflare/embedding.js';
import { cloudflareEmbeddingLaunch } from '@myco-server-worker/platform/cloudflare/embedding-runtime.js';
import { runStaleSweep } from '@myco-server-worker/core/jobs-run.js';
import { dispatchEmbeddingWork } from '@myco-server-worker/core/embedding/jobs.js';
import { staleAfter } from '@myco-server-worker/core/run-deadline.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { MAINTENANCE_CLAIM_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import * as telemetry from '@myco-server-worker/telemetry.js';
import { seededSqlite } from './helpers/d1.js';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { indexFixture } from './helpers/vector-index.js';

const CLAIM = JSON.stringify({ owner: 'tok_fixture', operation: 'update', claimed_at: 1 });
const emitted = spyOn(telemetry, 'emit');
afterEach(() => emitted.mockClear());
const fencedLines = () => emitted.mock.calls.filter(([event]) => event.kind === 'wake_fenced').length;

/** A Deployment with one spore no embedding covers: an unfenced wake dispatches and launches a run for it. */
function withBacklog(base: ServerEnv, sqlite: Database) {
  const launched: string[] = [];
  sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','agent','built-in',1,?)", [Date.now()]);
  sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','spore','myco-agent','project architecture','decision',?)", [Date.now()]);
  sqlite.run('INSERT INTO schema_meta(key,value) VALUES(?,?)', [MAINTENANCE_CLAIM_KEY, CLAIM]);
  const env: ServerEnv = { ...base, origin: 'https://myco.example', vectors: cloudflareVectorStore(indexFixture()), harnessLaunch: async (spec) => { launched.push(spec.runId); },
    embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey: JSON.stringify(['cloudflare', EMBEDDING_MODEL]) }) };
  return { env, launched, runs: () => (sqlite.query('SELECT COUNT(*) AS n FROM agent_runs').get() as { n: number }).n,
    release: () => sqlite.run('DELETE FROM schema_meta WHERE key=?', [MAINTENANCE_CLAIM_KEY]) };
}

it('the hosted clock starts nothing while fenced', async () => {
  const f = sqliteEnv();
  const d = withBacklog(f.serverEnv, f.sqlite);
  const ctx = { waitUntil: () => {}, storage: { get: async () => undefined, put: async () => {}, delete: async () => true, getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {} } };
  const clock = Object.assign(new (class extends DeploymentClock { protected override clockEnv() { return d.env; } })(ctx as never, {} as never), { ctx, env: { CLOCK_MODE: 'manual' } });
  expect(await clock.wake()).toEqual({ ticked: false, heldBy: 'write_fenced' });
  expect({ runs: d.runs(), launched: d.launched.length, lines: fencedLines() }).toEqual({ runs: 0, launched: 0, lines: 1 });
  f.sqlite.close();
});

it('the self-hosted wake loop starts nothing while fenced, and launches once released', async () => {
  const sqlite = seededSqlite();
  const d = withBacklog(serverEnvFromBunConfig({ sqlite, blobDir: '/nonexistent-blobs' }), sqlite);
  const wakeUntil = async (done: () => boolean) => {
    const loop = startBunWake(d.env);
    for (let waited = 0; !done() && waited < 5_000; waited += 10) await Bun.sleep(10);
    await loop.stop();
  };
  await wakeUntil(() => fencedLines() > 0);
  expect({ runs: d.runs(), launched: d.launched.length, lines: fencedLines() }).toEqual({ runs: 0, launched: 0, lines: 1 });
  d.release();
  await wakeUntil(() => d.launched.length > 0);
  expect({ runs: d.runs(), launched: d.launched.length }).toEqual({ runs: 1, launched: 1 });
  sqlite.close();
});

it('settles a hosted embedding run interrupted by maintenance and dispatches the work again', async () => {
  const f = sqliteEnv(), d = withBacklog(f.serverEnv, f.sqlite);
  const entered = Promise.withResolvers<void>(), answerReady = Promise.withResolvers<void>();
  const work: Promise<void>[] = [], closeAnswers: number[] = [];
  let calls = 0, now = Date.now();
  const pipeline = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  const env: ServerEnv = {
    ...d.env,
    embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => {
      if (++calls === 1) { entered.resolve(); await answerReady.promise; }
      return { data: [[1, 0]] };
    } }, { model: EMBEDDING_MODEL, modelKey: JSON.stringify(['cloudflare', EMBEDDING_MODEL]) }),
    harnessLaunch: cloudflareEmbeddingLaunch(d.env.origin!, pending => { work.push(pending); }, {
      lifetime: 'clock',
      fetcher: async (url, init) => {
        const answer = await pipeline.handleRequest(new Request(url, init), env);
        if (url.endsWith('/runs/update')) closeAnswers.push(answer.status);
        return answer;
      },
    }),
  };
  const runs = () => f.sqlite.query<{ status: string; started_at: number; run_context: string; leased_runner_id: string | null }, []>(
    "SELECT status, started_at, run_context, leased_runner_id FROM agent_runs WHERE task='embedding-reconcile' ORDER BY started_at",
  ).all();
  try {
    turnOnGatedCapabilities(f.sqlite);
    d.release();
    expect(await dispatchEmbeddingWork(env, now)).toBe(1);
    await entered.promise;
    expect(runs()).toMatchObject([{ status: 'running', leased_runner_id: null }]);
    f.sqlite.run('INSERT INTO schema_meta(key,value) VALUES(?,?)', [MAINTENANCE_CLAIM_KEY, CLAIM]);
    answerReady.resolve();
    await Promise.all(work.splice(0));
    expect(closeAnswers).toEqual([503]);
    expect(runs()[0]?.status).toBe('running');
    d.release();
    now = staleAfter(runs()[0]!.started_at, runs()[0]!.run_context) + 1;
    await runStaleSweep(env, now);
    expect(runs()[0]?.status).toBe('failed');
    expect(await dispatchEmbeddingWork(env, now)).toBe(1);
    await Promise.all(work);
    expect(runs().map(run => run.status)).toEqual(['failed', 'completed']);
    expect(calls).toBeGreaterThan(1);
  } finally { answerReady.resolve(); f.sqlite.close(); }
});
