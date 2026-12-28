import { setAgents } from './helpers/agents-list.js';
import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { describe, expect, it } from 'bun:test';
import { createServer } from '@myco-server-worker/pipeline.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { applyRunUpdate } from '@myco-server-worker/db/runs/change.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { claimNextRun, expireLeases } from '@myco-server-worker/core/harness.js';
import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { WORKER_LEASE_MS } from '@myco-server-worker/constants.js';
import { MAX_REFUSAL_REASON_CHARS, PROFILE_UNAPPLIED } from '@goondocks/myco-shared/execution-profile';
import { memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { BASE64_SECRET, OPENAI_KEY } from '../helpers/secret-corpus.ts';

const NOW = 4_000_000_000_000;
const scope = { projectId: 'proj_1' };
const usage = { inputTokens: 100, outputTokens: 20, cachedTokens: 40, costUsd: null, estimatedCostUsd: 0.25 };

async function rig(harness = 'claude-code') {
  const e = sqliteEnv({ workerLogin: true });
  turnOnGatedCapabilities(e.sqlite);
  let now = NOW;
  const server = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  await ensureMember(e.db, 'mem_worker', NOW, 'admin', 'worker');
  const token = await runnerCredential(e.db, 'm1', NOW);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','myco-agent','built-in',1,?)`, [NOW]);
  e.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,queued_at,held_by,dispatch_spec,run_context,instruction)
    VALUES ('proj_1','run_usage','myco-agent','title-summary','queued',?,'worker',?,'{}','do it')`,
    [NOW, JSON.stringify({ params: { session_id: 'fixture-session', mode: 'claim' }, serverUrl: 'https://s', actor: 'deployment', timeoutSeconds: 300 })]);
  await setAgents(e.db, [{ agent: 'claude-code' }, { agent: 'codex', models: { default: 'gpt-5.4-mini' } }, { agent: 'opencode', models: { default: 'openai/gpt-5.4-mini' } }], NOW);
  await settingsWriter(e.db).setLeaf('agent.tasks', { 'title-summary': { reasoningLevel: 'default' } }, 'mem_worker', NOW);
  const claim = () => claimNextRun(e.serverEnv, { principal: runnerWorker(token.tokenId, 'm1'), harnesses: [offeredHarness(harness)], now });
  const claimed = await claim();
  if (!claimed.claimed) throw new Error('run was not claimed');
  const end = async (extra: Record<string, unknown>) => {
    const response = await server.handleRequest(new Request('https://s/worker/end', {
      method: 'POST', headers: memberHeaders(token.token),
      body: JSON.stringify({ ...scope, runId: 'run_usage', status: 'failed', attemptId: claimed.run.attemptId, ...extra }),
    }), e.serverEnv);
    return response.json();
  };
  const detail = () => getRunDetail(e.db, scope, 'run_usage', Date.now(), 'mem_viewer');
  return { e, token, claimed, claim, end, detail, advance: (value: number) => { now = value; } };
}

describe('worker accounting on the Deployment', () => {
  it('persists estimated spend and totals with a failed run, and ignores duplicate completion', async () => {
    const r = await rig();
    try {
      expect(await r.end({ usage, error: 'harness failed' })).toMatchObject({ ended: true, status: 'failed' });
      const detail = await r.detail();
      expect(detail?.run).toMatchObject({ tokensUsed: 120, costUsd: 0.25, estimatedCostUsd: 0.25, actualCostUsd: null, costSource: 'estimated' });
      expect(JSON.parse(detail!.run.usageData!)).toEqual(usage);
      expect(await r.end({ usage: { ...usage, estimatedCostUsd: 9 } })).toMatchObject({ ended: false });
      expect((await r.detail())?.run.costUsd).toBe(0.25);
      // The lease ends with the run; the worker that ran it stays named.
      expect(r.e.sqlite.query('SELECT leased_runner_id IS NOT NULL AS named, lease_expires_at FROM agent_runs WHERE id=?').get('run_usage')).toEqual({ named: 1, lease_expires_at: null });
    } finally { r.e.sqlite.close(); }
  });

  it('refuses an old attempt even when the same worker reclaims the run', async () => {
    const r = await rig();
    try {
      r.advance(NOW + WORKER_LEASE_MS);
      await expireLeases(r.e.serverEnv, NOW + WORKER_LEASE_MS);
      const next = await r.claim();
      if (!next.claimed) throw new Error('run was not reclaimed');
      expect(next.run.attemptId).not.toBe(r.claimed.run.attemptId);
      expect(await r.end({ usage })).toMatchObject({ ended: false });
      expect((await r.detail())?.run).toMatchObject({ status: 'running', usageData: null });
      expect(await r.end({ usage, attemptId: next.run.attemptId })).toMatchObject({ ended: true });
    } finally { r.e.sqlite.close(); }
  });

  it('guards the accounting write itself against an attempt that changed after admission', async () => {
    const r = await rig();
    try {
      const old = await getRun(r.e.db, scope, 'run_usage');
      r.advance(NOW + WORKER_LEASE_MS);
      await expireLeases(r.e.serverEnv, NOW + WORKER_LEASE_MS);
      await r.claim();
      expect(await applyRunUpdate(r.e.db, scope, 'run_usage', { status: 'failed', cost_usd: 1 }, {
        worker: runnerWorker(r.token.tokenId, 'm1'), dispatchedBy: old!.dispatchedBy!, now: NOW + WORKER_LEASE_MS,
      })).toBe(0);
      expect((await r.detail())?.run).toMatchObject({ status: 'running', costUsd: null });
    } finally { r.e.sqlite.close(); }
  });
});

const identity = (model: string, reported: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null; estimatedCostUsd: number | null; cachedTokens: number } = usage) => ({ status: 'reported', source: 'fixture.result', primary: { provider: 'openai', model },
  models: [{ provider: 'openai', model, source: 'fixture.result', usage: reported }] });

describe('model-specific execution accounting', () => {
  it('closes an opaque future accounting version and leaves identity not recorded', async () => {
    const r = await rig();
    try {
      expect(await r.end({ status: 'failed', accountingVersion: 2, identity: { future: 'opaque' }, usage })).toMatchObject({ ended: true, status: 'failed' });
      expect((await r.detail())?.run).toMatchObject({ status: 'failed', identity: { status: 'not_recorded' }, costUsd: 0.25 });
    } finally { r.e.sqlite.close(); }
  });
  describe('a run whose agent could not use its model, or skipped its effort, end to end (#1608)', () => {
    it('stores a refusal of any other code, or with no reason, as no more than it says', async () => {
      for (const [refusal, code, reason] of [
        [{ code: 'something_else', reason: 'it offers no model x' }, 'agent_failed', null],
        [{ code: PROFILE_UNAPPLIED, reason: '   ' }, 'model_not_applied', null],
        [{ code: PROFILE_UNAPPLIED, reason: 'it offers no model x'.padEnd(MAX_REFUSAL_REASON_CHARS + 50, 'x') }, 'model_not_applied', null],
        // A reason in any words but a worker's own sentence, naming a value no model has, is never kept.
        [{ code: PROFILE_UNAPPLIED, reason: `Invalid API key ${OPENAI_KEY}` }, 'model_not_applied', null],
        [{ code: PROFILE_UNAPPLIED, reason: `it refused the model ${BASE64_SECRET}` }, 'model_not_applied', null],
      ] as const) {
        const r = await rig('opencode');
        try {
          expect(await r.end({ error: 'the run could not start', refusal })).toMatchObject({ ended: true });
          expect((await r.detail())?.run).toMatchObject({ errorCode: code, errorReason: reason });
        } finally { r.e.sqlite.close(); }
      }
    });
  });
  it('prices each model from its own counts and retains versioned pricing evidence', async () => {
    const r = await rig();
    const models = [identity('gpt-5.4-mini', { ...usage, estimatedCostUsd: null }).models[0]!,
      identity('gpt-5.4-nano', { ...usage, inputTokens: 200, estimatedCostUsd: null }).models[0]!];
    try {
      expect(await r.end({ accountingVersion: 1, identity: { ...identity('gpt-5.4-mini'), models }, usage: { ...usage, inputTokens: 300, outputTokens: 40, estimatedCostUsd: null } })).toMatchObject({ ended: true });
      expect((await r.detail())?.run.costUsd).toBeCloseTo(0.0001958, 12);
      expect((await r.detail())?.run.costProvenance).toBe('model_pricing');
      const cost = r.e.sqlite.query('SELECT cost_data FROM agent_runs WHERE id=?').get('run_usage') as { cost_data: string };
      expect(JSON.parse(cost.cost_data).models).toMatchObject([{ model: 'gpt-5.4-mini', costUsd: 0.000138, pricingVersion: 'openai-api-pricing-2026-04-16' }, { model: 'gpt-5.4-nano', costUsd: expect.closeTo(0.0000578, 12) }]);
    } finally { r.e.sqlite.close(); }
  });
});
