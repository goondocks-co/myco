import { effectiveSettings } from '@myco-server-worker/core/settings-policies.js';
import { queuedWaits } from '@myco-server-worker/db/runs/queue.js';
import { reportRunnerContact, runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { afterEach, describe, expect, it } from 'bun:test';
import * as catalogue from '@myco-server-worker/core/task-catalogue.js';
import { claimNextRun, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { type OfferedHarness, taskExecutionHold } from '@myco-server-worker/core/worker-selection.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { handleAgent } from '@myco-server-worker/mcp/tools/agent.js';
import { recordTaskHolder } from '@myco-server-worker/db/runs/queue.js';
import { recordModelCatalog } from '@myco-server-worker/core/model-catalogs.js';
import { agentMissing, agentSignedOut, installationRefused, modelNotOffered, runnerUpdateNeeded, PROFILE_HOLD_PREFIXES, sourceReadUnavailable, credentialUnavailable, holdSentence, invalidTaskTier, noModelForTier, profileUnsupported } from '@goondocks/myco-shared/run-holds';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { resolveExecutionProfile } from '@myco-server-worker/core/execution-profile.js';
import { MODEL_CATALOG_FRESH_MS, PROFILE_HARNESSES, REASONING_TIERS, type ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import { connectRepository, githubFixture, withApp } from './helpers/github-app.js';
import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
import { HARNESSES } from '@myco/runner/harnesses.js';
import { retiredRunnerHold } from '@goondocks/myco-shared/runner-fleet';
import { type Database } from 'bun:sqlite';
import { NEXT_RETIRED_RUNNER_HARNESSES } from '@myco-server-worker/db/schema-vNEXT-retired-runner-harnesses.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { schemaSqlite } from './helpers/schema-image.js';
import { sqliteD1 } from './helpers/d1.js';

const NOW = 4_000_000_000_000;
const OFFER = { id: 'claude-code', authenticated: true, profile: { model: 'flag' as const, efforts: ['low', 'medium', 'high', 'xhigh'] } };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function rig(workerLogin = true, sqlite?: Database) {
  const f = sqliteEnv({ workerLogin, sqlite });
  cleanups.push(() => f.sqlite.close());
  turnOnGatedCapabilities(f.sqlite, ['proj_1']);
  await ensureMember(f.db, 'mem_worker', NOW, 'admin', 'worker');
  const token = await runnerCredential(f.db, 'fixture', NOW);
  f.sqlite.run(`INSERT INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','a','built-in',1,?)`, [NOW]);
  await connectRepository(withApp(f.serverEnv, githubFixture()), 'proj_1', { actor: 'mem_worker', now: NOW });
  const queue = (id: string, task = 'vault-seed') => f.sqlite.run(`INSERT INTO agent_runs
    (project_id,id,agent_id,task,status,queued_at,held_by,instruction,run_context)
    VALUES ('proj_1',?,'myco-agent',?,'queued',?,'worker','read the project','{}')`, [id, task, NOW]);
  const claim = (harnesses: readonly OfferedHarness[] = [OFFER], capabilities: readonly string[] = capabilitiesRequiredBy('vault-seed')) => claimNextRun(f.serverEnv, { principal: runnerWorker(token.tokenId, 'fixture'), harnesses, capabilities, now: NOW });
  const writer = settingsWriter(f.db);
  return { ...f, queue, claim, writer, token };
}

async function holds(r:Awaited<ReturnType<typeof rig>>,ids:readonly string[]) {
  const waits=await queuedWaits(r.db,{projectId:'proj_1'},ids);
  return ids.map(id=>({id,held_by:waits.get(id)?.reason ?? null}));
}
async function hold(r:Awaited<ReturnType<typeof rig>>,id:string) {
  return {held_by:(await holds(r,[id]))[0]!.held_by};
}

describe('task execution profiles', () => {
  it('renders and clears every registered execution-profile hold', async () => {
    const r = await rig();
    const cases = [
      ['unsupported', profileUnsupported('claude-code'), 'That machine’s Myco is too old to use the chosen model with Claude Code. Update it.'],
      ['invalid_tier', invalidTaskTier('vault-seed'), 'This task’s tier setting isn’t valid. Correct it in Settings, or reset the task’s tier.'],
      ['missing_model', noModelForTier('opencode', 'high'), 'OpenCode has no model chosen for the high tier. Choose one in Settings.'],
      ['missing_credential', credentialUnavailable('claude-code'), 'Claude Code has no sign-in this server can use. Add one in Settings.'],
      ['unbounded_source', sourceReadUnavailable('antigravity'), 'Google Antigravity cannot safely read repository source. Choose another agent for this task.'],
      ['retired_agent', retiredRunnerHold('cursor')!, 'Cursor is no longer a runner: choose another agent.'],
      ['agent_missing', agentMissing('codex'), 'Codex isn’t installed on its runner. Install it there, or choose another agent in Settings.'],
      ['signed_out', agentSignedOut('claude-code'), 'The background service on its runner has no working sign-in for Claude Code. A terminal there can still look signed in. Run claude, then /login on this runner. Or store a key for it in Settings → Connections, which does not run out the way a sign-in can.'],
      ['install_refused', installationRefused('codex'), 'Myco won’t run Codex from where it is installed on its runner. Install it somewhere narrower, then check myco runner status there.'],
      ['model_unlisted', modelNotOffered('codex', 'gpt-6.2-sol'), 'Codex on its runner doesn’t list gpt-6.2-sol, the model Myco uses for it by default. Choose a model for Codex in Settings.'],
      ['runner_old', runnerUpdateNeeded('codex'), 'The Myco on its runner is too old to run Codex with its default models. Update Myco there, or choose a model for Codex in Settings.'],
    ] as const;
    expect(PROFILE_HOLD_PREFIXES).toHaveLength(cases.length);
    for (const [id, holder, words] of cases) {
      r.queue(id);
      r.sqlite.run('UPDATE agent_runs SET held_by=? WHERE id=?', [holder, id]);
      expect(holdSentence(holder)).toBe(words);
      expect(PROFILE_HOLD_PREFIXES.some((prefix) => holder.startsWith(prefix))).toBe(true);
    }
    await recordTaskHolder(r.db, ['vault-seed'], ['worker'], 'worker', true);
    for (const [id] of cases) {
      expect(await hold(r,id)).toEqual({ held_by: 'worker' });
    }
  });

  it('keeps both explicit retired choices held after upgrading even when a supported runner offers work', async () => {
    const sqlite = schemaSqlite({ through: NEXT_RETIRED_RUNNER_HARNESSES - 1 });
    sqlite.run("INSERT INTO projects (project_id,name,created_at) VALUES ('proj_1','a',0)");
    for (const [leaf, value] of Object.entries({
      'worker.harness': 'cursor',
      'worker.harness_fallback': ['cursor', 'claude-code'],
      'agent.tasks': { 'canopy-map': { harness: 'grok-build', model: 'grok-fixture' } },
    })) {
      sqlite.run("INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES (?,?,1,'fixture')", [leaf, JSON.stringify(value)]);
    }
    await applySchemaSteps(sqliteD1(sqlite));
    const r = await rig(true, sqlite);
    r.queue('deployment_choice');
    r.queue('task_pin', 'canopy-map');
    const detail = (id: string) => getRunDetail(r.db, { projectId: 'proj_1' }, id, NOW, 'mem_worker');
    const runs = await handleAgent({ op: 'runs' }, {
      db: r.db, key: { projectId: 'proj_1' }, now: NOW, viewer: 'mem_worker', content: { db: r.db, blobs: r.bucket },
    });
    expect(runs).toMatchObject({ ok: true, data: { runs: expect.arrayContaining([
      expect.objectContaining({ id: 'deployment_choice', wait_reason_note: 'Cursor is no longer a runner: choose another agent.' }),
      expect.objectContaining({ id: 'task_pin', wait_reason_note: 'Grok Build is no longer a runner: choose another agent.' }),
    ]) } });
    expect(await r.claim()).toMatchObject({ claimed: false });
    expect(await holds(r, ['deployment_choice', 'task_pin'])).toEqual([
      { id: 'deployment_choice', held_by: 'retired_runner:cursor' },
      { id: 'task_pin', held_by: 'retired_runner:grok-build' },
    ]);
    expect(await r.writer.setLeaf('worker.harness', 'claude-code', 'mem_worker', NOW)).toEqual({ applied: true });
    expect((await detail('task_pin'))?.run.waitReasonNote).toBe('Grok Build is no longer a runner: choose another agent.');
    expect(await r.claim()).toMatchObject({ claimed: true, run: { id: 'deployment_choice', harness: 'claude-code' } });
  });

  it('holds work on a fallback order of retired agents only, after upgrading, instead of sending it to any agent', async () => {
    const sqlite = schemaSqlite({ through: NEXT_RETIRED_RUNNER_HARNESSES - 1 });
    sqlite.run("INSERT INTO projects (project_id,name,created_at) VALUES ('proj_1','a',0)");
    sqlite.run("INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('worker.harness_fallback',?,1,'fixture')", [JSON.stringify(['cursor', 'grok-build'])]);
    await applySchemaSteps(sqliteD1(sqlite));
    const r = await rig(true, sqlite);
    r.queue('fallback_only');
    expect(await r.claim()).toMatchObject({ claimed: false });
    expect(await hold(r, 'fallback_only')).toEqual({ held_by: 'retired_runner:cursor' });
    expect((await effectiveSettings(r.serverEnv)).get('worker.harness')).toMatchObject({ state: 'inactive', reason: 'Cursor is no longer a runner: choose another agent.' });
  });

  it('holds on a retired choice only where the task would use it', () => {
    const stored = (leaves: Record<string, unknown>) => new Map(Object.entries(leaves).map(([leaf, value]) => [leaf, JSON.stringify(value)]));
    const retiredPreference = stored({ 'worker.harness': 'cursor' });
    expect(taskExecutionHold(catalogue.CURATION_TASK, retiredPreference)).toBeNull();
    expect(taskExecutionHold(catalogue.PLAN_CURATION_TASK, retiredPreference)).toBeNull();
    expect(taskExecutionHold('vault-seed', retiredPreference)).toBe('retired_runner:cursor');
    expect(taskExecutionHold('vault-seed', stored({ 'worker.harness_fallback': ['grok-build', 'cursor'] }))).toBe('retired_runner:grok-build');
    expect(taskExecutionHold('vault-seed', stored({ 'worker.harness_fallback': ['cursor', 'codex'] }))).toBeNull();
  });

  it('holds corrupt stored profile settings and task overrides instead of inheriting a default', async () => {
    for (const [leaf, value] of [
      ['agent.reasoning_map.claude-code.default', '{bad'],
      ['agent.effort_map.claude-code.default', '{bad'],
      ['agent.tasks', '{bad'],
      ['agent.tasks', JSON.stringify({ 'vault-seed': 'high' })],
    ]) {
      const r = await rig();
      r.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES (?,?,0,'test')`, [leaf, value]);
      r.queue('corrupt');
      expect(await r.claim()).toMatchObject({ claimed: false });
      const held = String((await hold(r,'corrupt') as { held_by: string }).held_by);
      if (leaf === 'agent.tasks') expect(held).toBe('invalid_task_tier:vault-seed');
      else expect(held).toMatch(/^(profile_unsupported|no_model_for_tier):/);
    }
  });

  it('uses the runner’s own sign-in by default and honours an explicit stored-key choice', async () => {
    for (const configured of [false, true]) {
      const r = await rig(false);
      if (!configured) {
        r.env.SECRET_WRAP_KEY = { get: async () => btoa('p'.repeat(32)) };
        await deploymentSecretStore(r.db, r.serverEnv.wrappingKey).put('anthropic', 'sk-ant-api-fixture', 'mem_worker', NOW);
        r.queue('own_default');
        const claimed = await r.claim();
        expect(claimed.claimed).toBe(true);
        if (!claimed.claimed) throw new Error('own sign-in claim refused');
        expect(claimed.run.credentialEnv).toEqual({});
        continue;
      }
      if (configured) r.sqlite.run("UPDATE runners SET credential_choices=json_object('claude-code','stored') WHERE id=?", [r.token.principal.runnerId]);
      r.queue('missing_credential');
      expect(await r.claim()).toMatchObject({ claimed: false });
      expect(await hold(r,'missing_credential')).toEqual({ held_by: 'credential_unavailable:claude-code' });
      r.sqlite.run("UPDATE runners SET credential_choices='{}' WHERE id=?", [r.token.principal.runnerId]);
      expect(await r.claim()).toMatchObject({ claimed: true, run: { credentialEnv: {} } });
    }
    const r = await rig(false);
    r.env.SECRET_WRAP_KEY = { get: async () => btoa('p'.repeat(32)) };
    await deploymentSecretStore(r.db, r.serverEnv.wrappingKey).put('anthropic', 'sk-ant-oat01-fixture', 'mem_worker', NOW);
    await r.writer.setLeaf('agent.reasoning_map.opencode.default', 'anthropic/claude-sonnet-fixture', 'mem_worker', NOW);
    r.sqlite.run("UPDATE runners SET credential_choices=json_object('opencode','stored') WHERE id=?", [r.token.principal.runnerId]);
    r.queue('unsupported_login');
    const open = { id: 'opencode', authenticated: true, profile: { model: 'config' as const, efforts: ['medium'] } };
    expect(await r.claim([open])).toMatchObject({ claimed: false });
    expect(await hold(r,'unsupported_login')).toEqual({ held_by: 'credential_unavailable:opencode' });
  });

  it('replaces a stale profile hold with the repository capability the worker lacks', async () => {
    const r = await rig();
    r.queue('source_held', 'vault-seed');
    r.sqlite.run(`UPDATE agent_runs SET held_by='profile_unsupported:claude-code' WHERE id='source_held'`);
    expect(await r.claim([OFFER], [])).toMatchObject({ claimed: false });
    expect(await hold(r,'source_held')).toEqual({ held_by: 'repository-checkout' });
  });

  it('does not apply a named model pin to a fallback agent', async () => {
    const r = await rig();
    await r.writer.setLeaf('agent.tasks', { 'vault-seed': { harness: 'opencode', model: 'anthropic/claude-pinned', reasoningLevel: 'high' } }, 'mem_worker', NOW);
    await r.writer.setLeaf('worker.harness_fallback', ['claude-code'], 'mem_worker', NOW);
    r.queue('fallback');
    expect(await r.claim()).toMatchObject({ claimed: true, run: { harness: 'claude-code', profile: { tier: 'high', model: 'opus', effort: 'high', sources: { model: 'default' } } } });
  });

  it('records a model mismatch while keeping actual accounting separate from the request', async () => {
    const r = await rig();
    r.queue('mismatch');
    const claim = await r.claim();
    if (!claim.claimed) throw new Error('claim refused');
    await endLeasedRun(r.serverEnv, { principal: runnerWorker(r.token.tokenId, 'm1'), now: NOW + 1 }, {
      projectId: 'proj_1', runId: claim.run.id, attemptId: claim.run.attemptId, status: 'failed', accountingVersion: 1,
      identity: { status: 'reported', source: 'fixture', primary: { model: 'claude-opus-fixture', provider: 'anthropic' }, models: [{ model: 'claude-opus-fixture', provider: 'anthropic', source: 'fixture', usage: null }] },
    });
    const detail = await getRunDetail(r.db, { projectId: 'proj_1' }, claim.run.id, NOW + 2, 'mem_worker');
    expect(detail?.run).toMatchObject({ requested: { model: 'sonnet' }, model: 'claude-opus-fixture', identity: { warnings: ['model_mismatch'] } });
    r.sqlite.run(`UPDATE agent_runs SET execution_overrides=? WHERE id=?`, [JSON.stringify({ requested: { ...claim.run.profile, secret: 'sk-canary' }, provider: { apiKey: 'sk-canary' } }), claim.run.id]);
    expect(JSON.stringify(await getRunDetail(r.db, { projectId: 'proj_1' }, claim.run.id, NOW + 2, 'mem_worker'))).not.toContain('sk-canary');
  });

  it('records no mismatch for an OpenCode run that reports the claimed model from the claimed provider (#1608)', async () => {
    for (const [reported, warned] of [[{ model: 'gpt-5.5', provider: 'openai' }, false], [{ model: 'big-pickle', provider: 'opencode' }, true]] as const) {
      const r = await rig();
      await r.writer.setLeaf('agent.reasoning_map.opencode.default', 'openai/gpt-5.5', 'mem_worker', NOW);
      r.queue('opencode_run');
      const claim = await r.claim([{ id: 'opencode', authenticated: true, profile: { model: 'config', efforts: ['medium'] } }]);
      if (!claim.claimed) throw new Error('claim refused');
      await endLeasedRun(r.serverEnv, { principal: runnerWorker(r.token.tokenId, 'm1'), now: NOW + 1 }, {
        projectId: 'proj_1', runId: claim.run.id, attemptId: claim.run.attemptId, status: 'failed', accountingVersion: 1,
        identity: { status: 'reported', source: 'session.configOptions', primary: reported, models: [{ ...reported, source: 'session.configOptions', usage: null }] },
      });
      const detail = await getRunDetail(r.db, { projectId: 'proj_1' }, claim.run.id, NOW + 2, 'mem_worker');
      expect({ requested: detail?.run.requested?.model, warned: (detail?.run.identity as { warnings?: string[] } | undefined)?.warnings?.includes('model_mismatch') === true })
        .toEqual({ requested: 'openai/gpt-5.5', warned });
    }
  });

  it('judges an OpenRouter alias run on what the run and the machine reported: the alias, a listed resolution, or unconfirmed, never a mismatch on its name', async () => {
    const alias = 'openrouter/~openai/gpt-sol-latest';
    const cases = [
      { listed: null, reported: { model: '~openai/gpt-sol-latest', provider: 'openrouter' }, warning: null },
      { listed: null, reported: { model: 'openai/gpt-6.1-sol', provider: 'openrouter' }, warning: 'model_unconfirmed' },
      { listed: 'openrouter/openai/gpt-6.1-sol', reported: { model: 'openai/gpt-6.1-sol', provider: 'openrouter' }, warning: null },
      { listed: 'openrouter/openai/gpt-6.1-sol', reported: { model: 'openai/gpt-6-luna', provider: 'openrouter' }, warning: 'model_mismatch' },
      { listed: null, reported: { model: 'gpt-6.1-sol', provider: 'openai' }, warning: 'model_unconfirmed' },
    ];
    for (const { listed, reported, warning } of cases) {
      const r = await rig();
      await r.writer.setLeaf('agent.reasoning_map.opencode.default', alias, 'mem_worker', NOW);
      if (listed !== null) {
        await recordModelCatalog(r.db, { owner: { kind: 'runner', runnerId: r.token.principal.runnerId }, now: NOW, catalog: {
          harness: 'opencode', source: { kind: 'command', command: 'opencode models' }, signIn: 'worker-login', observedOrder: 1, fetchedAt: NOW,
          models: [{ id: alias, label: alias, provider: 'openrouter', resolvesTo: listed }],
        } });
      }
      r.queue('alias_run');
      const claim = await r.claim([{ id: 'opencode', authenticated: true, profile: { model: 'config', efforts: ['medium'] } }]);
      if (!claim.claimed) throw new Error('claim refused');
      expect(claim.run.profile.resolvesTo).toBe(listed ?? undefined);
      await endLeasedRun(r.serverEnv, { principal: runnerWorker(r.token.tokenId, 'm1'), now: NOW + 1 }, {
        projectId: 'proj_1', runId: claim.run.id, attemptId: claim.run.attemptId, status: 'failed', accountingVersion: 1,
        identity: { status: 'reported', source: 'session.configOptions', primary: reported, models: [{ ...reported, source: 'session.configOptions', usage: null }] },
      });
      const detail = await getRunDetail(r.db, { projectId: 'proj_1' }, claim.run.id, NOW + 2, 'mem_worker');
      const warnings = (detail?.run.identity as { warnings?: string[] } | undefined)?.warnings ?? [];
      expect({ listed, reported: reported.model, warnings }).toEqual({ listed, reported: reported.model, warnings: warning === null ? [] : [warning] });
    }
  });

  it('records what a fresh list of the claiming machine resolves, and nothing from a stale list or another machine\'s', async () => {
    for (const [machineId, receivedAt, expected] of [['fixture', NOW, 'claude-sonnet-5-5'], ['fixture', NOW - MODEL_CATALOG_FRESH_MS - 1, undefined], ['another', NOW, undefined]] as const) {
      const r = await rig();
      const listedBy = machineId === 'fixture' ? r.token : await runnerCredential(r.db, machineId, NOW);
      await recordModelCatalog(r.db, { owner: { kind: 'runner', runnerId: listedBy.principal.runnerId }, now: receivedAt, catalog: {
        harness: 'claude-code', source: { kind: 'exchange', command: 'claude' }, signIn: 'worker-login', observedOrder: 1, fetchedAt: receivedAt,
        models: [{ id: 'sonnet', label: 'Sonnet 5.5', resolvesTo: 'claude-sonnet-5-5' }],
      } });
      r.queue('resolved_run');
      const claim = await r.claim();
      if (!claim.claimed) throw new Error('claim refused');
      expect({ machineId, receivedAt, resolvesTo: claim.run.profile.resolvesTo }).toEqual({ machineId, receivedAt, resolvesTo: expected });
    }
  });

  it('never claims an effort for an agent whose manifest allows none, so its runs never read as an effort skipped (#1608)', () => {
    const effortless = Object.entries(PROFILE_HARNESSES).filter(([, spec]) => spec.allowedEfforts.length === 0).map(([id]) => id);
    expect(effortless.length).toBeGreaterThan(0);
    const settingsFor = (harness: string, tier: string) => new Map([[`agent.reasoning_map.${harness}.${tier}`, JSON.stringify('provider/model')], ['agent.tasks', JSON.stringify({ 'vault-seed': { reasoningLevel: tier } })]]);
    const effortOf = (harness: string, capability: ProfileCapability, tier: string) => {
      const resolved = resolveExecutionProfile('vault-seed', harness, capability, settingsFor(harness, tier));
      return 'profile' in resolved ? resolved.profile.effort : 'not claimed';
    };
    for (const tier of REASONING_TIERS) {
      // The same settings claim an effort for an agent that allows one, so a refusal of the settings is not what passes here.
      expect(effortOf('opencode', HARNESSES.find((h) => h.id === 'opencode')!.profile, tier)).toBe(PROFILE_HARNESSES.opencode!.efforts[tier]);
      for (const harness of effortless) {
        for (const capability of [HARNESSES.find((h) => h.id === harness)!.profile, { model: 'config' as const, efforts: [] }]) {
          expect({ harness, tier, effort: effortOf(harness, capability, tier) }).toEqual({ harness, tier, effort: 'not claimed' });
        }
      }
    }
  });

  it('declares exactly the worker outcomes and no high default', () => {
    const tiers = (catalogue as unknown as { TASK_TIERS?: Record<string, string> }).TASK_TIERS;
    expect(tiers).toEqual({ 'title-summary': 'low', 'extract-curate': 'default', 'turn-cards': 'low', 'curate-spores': 'low', 'curate-plans': 'low', 'canopy-map': 'default', 'vault-seed': 'default' });
    expect(Object.keys(tiers ?? {}).sort()).toEqual([...catalogue.OUTCOME_TASKS].sort());
  });

  it('carries the built-in profile and records the request in the atomic claim', async () => {
    const r = await rig();
    r.queue('run_default');
    const result = await r.claim();
    expect(result.claimed).toBe(true);
    if (!result.claimed) throw new Error('claim refused');
    expect(result.run).toMatchObject({ profile: { tier: 'default', model: 'sonnet', effort: 'medium', sources: { tier: 'task', model: 'default' } } });
    const row = r.sqlite.query(`SELECT model,reasoning_level,execution_overrides FROM agent_runs WHERE id='run_default'`).get() as Record<string, unknown>;
    expect(row).toMatchObject({ model: 'sonnet', reasoning_level: 'default' });
    expect(JSON.parse(String(row.execution_overrides))).toMatchObject({ requested: (result.run as unknown as { profile: unknown }).profile, harness: 'claude-code' });
  });

  it('reads changed Settings at the next claim and applies a task tier override', async () => {
    const r = await rig();
    expect(await r.writer.setLeaf('agent.reasoning_map.claude-code.low', 'claude-fixture-low', 'mem_worker', NOW)).toEqual({ applied: true });
    expect(await r.writer.setLeaf('agent.effort_map.claude-code.low', 'high', 'mem_worker', NOW)).toEqual({ applied: true });
    expect(await r.writer.setLeaf('agent.tasks', { 'vault-seed': { reasoningLevel: 'low' } }, 'mem_worker', NOW)).toEqual({ applied: true });
    r.queue('run_override');
    const first = await r.claim();
    expect(first).toMatchObject({ claimed: true, run: { profile: { tier: 'low', model: 'claude-fixture-low', effort: 'high', sources: { tier: 'task-override', model: 'configured' } } } });
    if (!first.claimed) throw new Error('claim refused');
    expect(await endLeasedRun(r.serverEnv, { principal: r.token.principal, now: NOW + 1 }, {
      projectId: 'proj_1', runId: first.run.id, attemptId: first.run.attemptId, status: 'failed',
    })).toMatchObject({ ended: true });
    expect(await r.writer.setLeaf('agent.reasoning_map.claude-code.low', 'haiku', 'mem_worker', NOW + 1)).toEqual({ applied: true });
    r.queue('run_changed');
    expect(await r.claim()).toMatchObject({ claimed: true, run: { profile: { model: 'haiku' } } });
  });

  it('refuses older and unsupported offers before minting a run credential and names the hold', async () => {
    for (const offer of [{ id: 'claude-code', authenticated: true }, { ...OFFER, profile: { model: 'none' as const, efforts: ['medium'] } }]) {
      const r = await rig();
      r.queue('run_held');
      const before = r.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get();
      expect(await r.claim([offer])).toEqual({ claimed: false, reason: 'no_harness' });
      expect(await hold(r,'run_held')).toEqual({ held_by: 'profile_unsupported:claude-code' });
      expect(r.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get()).toEqual(before);
    }
  });

  it('labels every queued run of an unsupported task and leaves unchanged holds untouched', async () => {
    const r = await rig();
    for (const id of ['one', 'two', 'three', 'four']) r.queue(id);
    const oldOffer = { id: 'claude-code', authenticated: true };
    expect(await r.claim([oldOffer])).toEqual({ claimed: false, reason: 'no_harness' });
    expect(await holds(r,['four','one','three','two'])).toEqual(
      ['four', 'one', 'three', 'two'].map((id) => ({ id, held_by: 'profile_unsupported:claude-code' })),
    );
    const mark = r.sqlite.query(`SELECT revision FROM change_marks WHERE kind='runs'`).get();
    expect(await r.claim([oldOffer])).toEqual({ claimed: false, reason: 'no_harness' });
    expect(r.sqlite.query(`SELECT revision FROM change_marks WHERE kind='runs'`).get()).toEqual(mark);
  });

  it('keeps the fleet hold stable when an older worker polls beside a recently capable worker', async () => {
    const r = await rig();
    r.queue('fleet_wait');
    r.sqlite.run(`UPDATE agent_runs SET held_by='profile_unsupported:claude-code' WHERE id='fleet_wait'`);
    const capable = await runnerCredential(r.db, 'capable', NOW);
    await reportRunnerContact(r.db, { credentialId: capable.tokenId, machineId: 'capable', offers: [OFFER], capabilities: capabilitiesRequiredBy('vault-seed'), reason: 'no_work', now: NOW });
    expect(await r.claim([{ id: 'claude-code', authenticated: true }])).toEqual({ claimed: false, reason: 'no_harness' });
    expect(await hold(r,'fleet_wait')).toEqual({ held_by: 'worker' });
    const mark = r.sqlite.query(`SELECT revision FROM change_marks WHERE kind='runs'`).get();
    expect(await r.claim([{ id: 'claude-code', authenticated: true }])).toEqual({ claimed: false, reason: 'no_harness' });
    expect(r.sqlite.query(`SELECT revision FROM change_marks WHERE kind='runs'`).get()).toEqual(mark);
  });

  it('names an invalid configured task tier as the hold', async () => {
    const r = await rig();
    r.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,0,'test')`, [JSON.stringify({ 'vault-seed': { reasoningLevel: 'urgent' } })]);
    r.queue('bad_tier');
    expect(await r.claim()).toEqual({ claimed: false, reason: 'no_harness' });
    const held = (await hold(r,'bad_tier') as { held_by: string }).held_by;
    expect(held).toBe('invalid_task_tier:vault-seed');
    expect(holdSentence(held)).toBe('This task’s tier setting isn’t valid. Correct it in Settings, or reset the task’s tier.');
  });

  it('keeps malformed task Settings ahead of repository capability holds across repeat polls', async () => {
    for (const value of ['{bad', JSON.stringify({ 'canopy-map': 'urgent' }), JSON.stringify({ 'canopy-map': { reasoningLevel: 'urgent' } })]) {
      const r = await rig();
      r.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,0,'test')`, [value]);
      for (const id of ['one', 'two', 'three', 'four']) r.queue(`${id}_${value.length}`, 'canopy-map');
      const oldOffer = { id: 'claude-code', authenticated: true };
      expect(await r.claim([oldOffer])).toEqual({ claimed: false, reason: 'no_work' });
      expect((await holds(r,['one','two','three','four'].map(id=>`${id}_${value.length}`))).map(row=>row.held_by)).toEqual(Array(4).fill('invalid_task_tier:canopy-map'));
      const mark = r.sqlite.query(`SELECT revision FROM change_marks WHERE kind='runs'`).get();
      expect(await r.claim([oldOffer])).toEqual({ claimed: false, reason: 'no_work' });
      expect(r.sqlite.query(`SELECT revision FROM change_marks WHERE kind='runs'`).get()).toEqual(mark);
    }
  });

  it('holds an unset harness model map and falls through to a capable harness', async () => {
    const r = await rig();
    r.queue('run_open');
    const open = { id: 'opencode', authenticated: true, profile: { model: 'config' as const, efforts: ['low', 'medium', 'high'] } };
    expect(await r.claim([open])).toEqual({ claimed: false, reason: 'no_harness' });
    expect(await hold(r,'run_open')).toEqual({ held_by: 'no_model_for_tier:opencode:default' });
    expect(await r.claim([open, OFFER])).toMatchObject({ claimed: true, run: { harness: 'claude-code', profile: { model: 'sonnet' } } });
  });

  it('refuses a model pin without a harness and keeps the previous siblings', async () => {
    const r = await rig();
    const previous = { 'vault-seed': { reasoningLevel: 'low' } };
    expect(await r.writer.setLeaf('agent.tasks', previous, 'mem_worker', NOW)).toEqual({ applied: true });
    expect(await r.writer.setLeaf('agent.tasks', { 'vault-seed': { model: 'sonnet' } }, 'mem_worker', NOW)).toMatchObject({ applied: false, refusal: { reason: 'invalid_value' } });
    expect((await r.writer.leaves())['agent.tasks'].value).toEqual(previous);
    expect(await r.writer.setLeaf('agent.tasks', { 'vault-seed': { model: 'opus', harness: 'claude-code' } }, 'mem_worker', NOW)).toEqual({ applied: true });
    r.queue('run_pin');
    expect(await r.claim()).toMatchObject({ claimed: true, run: { profile: { model: 'opus', sources: { model: 'task-pin' } } } });
  });

  it('shows requested and actual models side by side after accounting', async () => {
    const r = await rig();
    r.queue('run_accounted');
    const result = await r.claim();
    if (!result.claimed) throw new Error('claim refused');
    expect(await endLeasedRun(r.serverEnv, { principal: runnerWorker(r.token.tokenId, 'm1'), now: NOW + 1 }, {
      projectId: 'proj_1', runId: result.run.id, attemptId: result.run.attemptId, status: 'failed',
      accountingVersion: 1, identity: { status: 'reported', source: 'fixture', primary: { model: 'claude-sonnet-fixture', provider: 'anthropic' }, models: [{ model: 'claude-sonnet-fixture', provider: 'anthropic', source: 'fixture', usage: null }] },
    })).toMatchObject({ ended: true });
    const detail = await getRunDetail(r.db, { projectId: 'proj_1' }, result.run.id, NOW + 2, 'mem_worker');
    expect(detail?.run).toMatchObject({ requested: { tier: 'default', model: 'sonnet', effort: 'medium' }, model: 'claude-sonnet-fixture', identity: { status: 'reported', primary: { model: 'claude-sonnet-fixture' } } });
  });
});
