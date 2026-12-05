import { configuredCompletionProvider } from '@myco-server-worker/core/completion/configured-provider.js';
import { describe, expect, it } from 'bun:test';
import { DEPLOYMENT_TARGETS } from '@goondocks/myco-shared/settings-contract';
import { LIVE_LEAVES, SETTING_POLICIES } from '@myco-server-worker/core/settings-policies.js';
import { DEPLOYMENT_LEAF_SPECS } from '@myco-server-worker/core/settings.js';
import { scheduleLeaves, scheduledTasks } from '@myco-server-worker/core/schedule-rules.js';
import { titlingBackfillPolicy } from '@myco-server-worker/core/titling.js';
import { issueMemberToken } from './helpers/member-token.js';
import { cacheMachineSettings, machineAutoJoinLeaves, machinePlanDirs, machinePromptFileRoots } from '@myco/member/machine-settings.js';
import { memberPost } from './helpers/fixtures.js';
import { asOwnerPost, asOwnerPut } from './helpers/owner.js';
import { type Rig, NOW, ORIGIN, scratch, rigFor, json, put, reset, row, storedRaw, offer, selection, extractionDecision, workerLogin, modelFor, CASES, providerKey } from '../meta/boundaries/settings-contract-fixture.js';

describe('the settings contract', () => {
  it('binds every live leaf to exactly one policy, and every policy leaf is live', () => {
    const bound = SETTING_POLICIES.flatMap((policy) => policy.leaves);
    expect([...bound].sort()).toEqual([...LIVE_LEAVES].sort());
    expect(new Set(bound).size).toBe(bound.length);
    expect(SETTING_POLICIES.find((policy) => policy.id === 'execution-profiles')?.owners).toContain('core/worker-selection.ts');
  });

  it('gives every Deployment leaf a typed rule and a behavior case', () => {
    expect(Object.keys(DEPLOYMENT_LEAF_SPECS).sort()).toEqual([...LIVE_LEAVES].sort());
    for (const leaf of LIVE_LEAVES) {
      expect({ leaf, typed: 'type' in DEPLOYMENT_LEAF_SPECS[leaf]! }).toEqual({ leaf, typed: true });
      expect({ leaf, cased: CASES[leaf] !== undefined }).toEqual({ leaf, cased: true });
    }
    expect(Object.keys(CASES).filter((leaf) => !LIVE_LEAVES.includes(leaf))).toEqual([]);
  });

  for (const leaf of LIVE_LEAVES) {
    for (const target of DEPLOYMENT_TARGETS) {
      it(`${leaf} on ${target}: unset, configured, refused, stored invalid and reset move the consumer`, async () => {
        const behavior = CASES[leaf]!;
        const r = rigFor(target);
        if (leaf === 'retention.transcripts') {
          const before = await behavior.observe(r);
          expect(before).toMatchObject({ state: 'days', days: 30, compatibility: 'default' });
          expect(await json(await put(r, leaf, 0))).toEqual({ applied: true });
          expect(await behavior.observe(r)).toMatchObject({ state: 'forever', compatibility: 'legacy-hold' });
          expect(await row(r, leaf)).toMatchObject({ configured: true, stored: 0, effective: null });
          expect((await put(r, leaf, -1)).status).toBe(400);
          expect(await behavior.observe(r)).toMatchObject({ state: 'forever' });
          storedRaw(r, leaf, JSON.stringify(-1));
          expect(await row(r, leaf)).toMatchObject({ state: 'invalid', storedApplies: false, effective: null });
          expect(await behavior.observe(r)).toMatchObject({ state: 'unavailable', reason: expect.any(String) });
          expect(await json(await reset(r, leaf))).toEqual({ applied: true });
          expect(await behavior.observe(r)).toEqual(before);
          expect(await row(r, leaf)).toMatchObject({ configured: false, effective: 30 });
          return;
        }
        for (const [setupLeaf, setupValue] of behavior.setup?.(target) ?? []) {
          expect({ setupLeaf, status: (await put(r, setupLeaf, setupValue)).status }).toEqual({ setupLeaf, status: 200 });
        }
        const value = behavior.value(target);
        if (behavior.notOn?.includes(target)) {
          const refused = await put(r, leaf, value);
          expect(refused.status).toBe(400);
          expect(await row(r, leaf)).toMatchObject({ configured: false, appliesTo: expect.not.arrayContaining([target]) });
          const before = await behavior.observe(r);
          storedRaw(r, leaf, JSON.stringify(value));
          const mismatched = await row(r, leaf);
          expect(mismatched).toMatchObject({ stored: value, storedApplies: false, state: 'not-applicable', reason: expect.any(String) });
          expect(mismatched.effective).not.toEqual(value);
          expect(await behavior.observe(r)).toEqual(before);
          return;
        }
        const before = await behavior.observe(r);
        const unset = await row(r, leaf);
        expect(unset).toMatchObject({ configured: false, state: expect.not.stringMatching(/^(invalid|not-applicable)$/) });
        expect(unset.appliesTo).toContain(target);

        expect({ leaf, written: await json(await put(r, leaf, value)) }).toEqual({ leaf, written: { applied: true } });
        const after = await behavior.observe(r);
        expect({ leaf, moved: JSON.stringify(after) !== JSON.stringify(before), before, after }).toMatchObject({ leaf, moved: true });
        const configured = await row(r, leaf);
        expect(configured).toMatchObject({ configured: true, stored: value, effective: value, storedApplies: true, source: expect.stringMatching(/^(configured|task-override)$/) });
        expect(Number(configured.revision)).toBeGreaterThan(Number(unset.revision));

        const refused = await put(r, leaf, behavior.invalid(target));
        expect({ leaf, status: refused.status, applied: (await json(refused)).applied }).toEqual({ leaf, status: 400, applied: false });
        expect((await row(r, leaf)).stored).toEqual(value);

        storedRaw(r, leaf, JSON.stringify(behavior.invalid(target)));
        const invalid = await row(r, leaf);
        expect({ leaf, state: invalid.state, applies: invalid.storedApplies, reason: typeof invalid.reason })
          .toEqual({ leaf, state: expect.stringMatching(/^(invalid|not-applicable)$/), applies: false, reason: 'string' });
        expect(invalid.effective).not.toEqual(invalid.stored);
        const held = await behavior.observe(r);
        const means = behavior.invalidMeans;
        if (behavior.invalidHolds) {
          expect(invalid.effective).toBeNull();
          expect({ leaf, held }).toEqual({ leaf, held: expect.objectContaining({ reason: expect.any(String) }) });
        } else if (means === undefined) {
          if (behavior.invalidDocument) expect(invalid.effective).toBeNull();
          expect({ leaf, held }).toEqual({ leaf, held: before });
        }
        else if ('observed' in means) expect({ leaf, held }).toEqual({ leaf, held: means.observed });
        else {
          expect({ leaf, held: JSON.stringify(held) === JSON.stringify(before) }).toEqual({ leaf, held: false });
          expect((await put(r, leaf, means.value)).status).toBe(200);
          expect({ leaf, reportedFallback: invalid.effective }).toEqual({ leaf, reportedFallback: means.value });
          expect({ leaf, held }).toEqual({ leaf, held: await behavior.observe(r) });
        }
        if (!behavior.invalidHolds && !behavior.invalidDocument && invalid.effective !== null) {
          expect({ leaf, fallbackWrite: (await put(r, leaf, invalid.effective)).status }).toEqual({ leaf, fallbackWrite: 200 });
          expect({ leaf, reportedFallbackRuns: await behavior.observe(r) }).toEqual({ leaf, reportedFallbackRuns: held });
        }

        expect({ leaf, reset: await json(await reset(r, leaf)) }).toEqual({ leaf, reset: { applied: true } });
        expect({ leaf, restored: await behavior.observe(r) }).toEqual({ leaf, restored: before });
        const restored = await row(r, leaf);
        expect(restored).toMatchObject({ configured: false, effective: unset.effective, source: unset.source });
        expect(Number(restored.revision)).toBeGreaterThan(Number(configured.revision));
      });
    }
  }
});

describe('stored settings that do not apply', () => {
  const storedTaskDocument = (r: Rig, value: unknown) => {
    storedRaw(r, 'agent.tasks', JSON.stringify(value));
    return row(r, 'agent.tasks');
  };

  for (const target of DEPLOYMENT_TARGETS) {
    it(`a malformed task document holds worker selection on ${target} while the clock keeps declared schedules`, async () => {
      const r = rigFor(target);
      for (const [leaf, value] of [...workerLogin('claude-code'), ...modelFor('claude-code', 'low')]) {
        expect((await put(r, leaf, value)).status).toBe(200);
      }
      const before = await selection(r, 'title-summary', [offer('claude-code')]);
      expect(before).toMatchObject({ harness: 'claude-code' });
      const clockBefore = scheduledTasks((await scheduleLeaves(r.env)).overrides).map(({ task, schedule }) => ({ task, schedule }));
      storedRaw(r, 'agent.tasks', JSON.stringify([]));
      expect(await row(r, 'agent.tasks')).toMatchObject({ storedApplies: false, effective: null, state: 'invalid', reason: expect.any(String) });
      expect(await selection(r, 'title-summary', [offer('claude-code')])).toMatchObject({ reason: expect.any(String) });
      expect(scheduledTasks((await scheduleLeaves(r.env)).overrides).map(({ task, schedule }) => ({ task, schedule }))).toEqual(clockBefore);
    });

    it(`names stale task and field overrides on ${target}, while the clock uses only live tasks`, async () => {
      const r = rigFor(target);
      const held = {
        'cortex-instructions': { schedule: { enabled: false } },
        'title-summary': { schedule: { enabled: true }, forgottenField: 'old value' },
      };
      const answer = await storedTaskDocument(r, held);
      const reason = String(answer.reason);
      expect(answer).toMatchObject({ stored: held, storedApplies: false, reason: expect.any(String) });
      expect(answer.effective).toEqual({ 'title-summary': { schedule: { enabled: true } } });
      expect(reason).toContain('cortex-instructions');
      expect(reason).toContain('forgottenField');
      expect(scheduledTasks((await scheduleLeaves(r.env)).overrides).some((task) => task.task === 'cortex-instructions')).toBe(false);
    });

    it(`explains an unknown task harness on ${target}, while a real worker cannot use it`, async () => {
      const r = rigFor(target);
      const answer = await storedTaskDocument(r, { 'title-summary': { harness: 'vanished-harness' } });
      expect(answer).toMatchObject({ storedApplies: false, reason: expect.stringContaining('vanished-harness') });
      expect(answer.effective).toEqual({ 'title-summary': { harness: null } });
      const selected = await selection(r, 'title-summary', [offer('claude-code')]);
      expect(selected).toMatchObject({ reason: expect.any(String) });
    });

    it(`reports an unknown accelerator while the extraction clock keeps its ordinary interval on ${target}`, async () => {
      const r = rigFor(target);
      const accelerator = { name: 'vanished-accelerator', thresholds: { steady: 0, accelerated: 1 } };
      const answer = await storedTaskDocument(r, { 'title-summary': { schedule: { accelerator } } });
      expect(answer).toMatchObject({ storedApplies: false, reason: expect.stringContaining('vanished-accelerator') });
      expect((answer.effective as Record<string, { schedule: Record<string, unknown> }>)['title-summary']?.schedule.accelerator).toBeUndefined();
      expect(await extractionDecision(r, NOW - 1_800_000)).toBe('not_yet');
    });

    it(`reports an unknown precondition while the extraction clock holds work on ${target}`, async () => {
      const r = rigFor(target);
      const answer = await storedTaskDocument(r, { 'title-summary': { schedule: { preCondition: 'vanished-condition' } } });
      expect(answer).toMatchObject({ storedApplies: false, reason: expect.stringContaining('title-summary.schedule.preCondition') });
      expect((answer.effective as Record<string, { schedule: Record<string, unknown> }>)['title-summary']?.schedule.preCondition).toBeNull();
      expect(await extractionDecision(r, null)).toBe('precondition');
    });

    it(`reports an unknown reserved-run precondition while the extraction clock holds reserve on ${target}`, async () => {
      const r = rigFor(target);
      const answer = await storedTaskDocument(r, { 'title-summary': { schedule: {
        maxRunsPerDay: 2, reservedRunsPerDay: { count: 2, preCondition: 'vanished-reserve' },
      } } });
      expect(answer).toMatchObject({ storedApplies: false, reason: expect.stringContaining('title-summary.schedule.reservedRunsPerDay.preCondition') });
      expect(await extractionDecision(r, null)).toBe('reserved_runs_per_day');
    });

    it(`reports the title backfill schedule its separate job actually uses on ${target}`, async () => {
      const r = rigFor(target);
      expect((await put(r, 'agent.scheduled_tasks_enabled', true)).status).toBe(200);
      expect((await put(r, 'agent.tasks', { 'title-summary': { schedule: { enabled: true, intervalSeconds: 60 } } })).status).toBe(200);
      const policy = await titlingBackfillPolicy(r.env);
      const answer = await row(r, 'agent.tasks');
      expect(policy).toMatchObject({ scheduledTasksEnabled: true, backfillEnabled: true, enabled: true, intervalSeconds: 60 });
      expect(answer).toMatchObject({ storedApplies: true, state: 'active', effective: {
        'title-summary': { schedule: { enabled: policy.backfillEnabled, intervalSeconds: policy.intervalSeconds } },
      } });
    });
  }

  it('reports stored Ollama and an empty model as unapplied on Cloudflare while Workers AI runs bge-m3', async () => {
    const r = rigFor('cloudflare');
    storedRaw(r, 'embedding.provider', JSON.stringify('ollama'));
    storedRaw(r, 'embedding.model', JSON.stringify(''));
    const provider = await row(r, 'embedding.provider');
    const model = await row(r, 'embedding.model');
    const providerReason = String(provider.reason);
    const modelReason = String(model.reason);
    expect(provider).toMatchObject({ stored: 'ollama', effective: 'workers-ai', storedApplies: false, state: 'not-applicable', reason: expect.stringContaining('Ollama') });
    expect(model).toMatchObject({ stored: '', effective: '@cf/baai/bge-m3', storedApplies: false, state: 'invalid', reason: expect.any(String) });
    expect(providerReason).toMatch(/reset|clear/i);
    expect(modelReason).toMatch(/reset|clear/i);
    expect(await providerKey(r)).toEqual(JSON.stringify(['cloudflare', '@cf/baai/bge-m3']));
  });

  for (const target of DEPLOYMENT_TARGETS) {
    it(`repairs the production stale task while retaining the live title backfill on ${target}`, async () => {
      const r = rigFor(target);
      expect((await put(r, 'agent.scheduled_tasks_enabled', true)).status).toBe(200);
      const stored = {
        'cortex-instructions': { schedule: { maxRunsPerDay: 3 } },
        'title-summary': { schedule: { enabled: true } },
      };
      storedRaw(r, 'agent.tasks', JSON.stringify(stored));
      expect(await row(r, 'agent.tasks')).toMatchObject({ stored, storedApplies: false, repair: 'clean-document' });
      expect(await json(await r.fetch(await asOwnerPost(r.env.db, '/api/settings/agent.tasks/repair', {})))).toEqual({ applied: true });
      expect(await row(r, 'agent.tasks')).toMatchObject({ stored: { 'title-summary': { schedule: { enabled: true } } },
        effective: { 'title-summary': { schedule: { enabled: true } } }, storedApplies: true });
      expect((await row(r, 'agent.tasks')).repair).toBeUndefined();
      expect(await titlingBackfillPolicy(r.env)).toMatchObject({ scheduledTasksEnabled: true, backfillEnabled: true, enabled: true });
      expect((r.sqlite.query(`SELECT updated_by FROM deployment_settings WHERE leaf = 'agent.tasks'`).get() as { updated_by: string }).updated_by).toBe('mem_machine_1');
    });
  }
});

describe('machine leaves', () => {
  for (const target of DEPLOYMENT_TARGETS) {
    it(`a dashboard write reaches the machine's own reading on ${target}, and a server-written leaf refuses it`, async () => {
      const r = rigFor(target);
      r.sqlite.run(`INSERT OR IGNORE INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_1', 'mem_machine_1', ?)`, [NOW]);
      const home = scratch();
      const { token } = await issueMemberToken(r.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      const sync = async () => cacheMachineSettings(ORIGIN, (await json(await r.fetch(memberPost(token, {}, '/members/settings')))).machine, home);
      const set = async (leaf: string, value: unknown) => r.fetch(await asOwnerPut(r.env.db, `/api/machines/machine_1/settings/${leaf}`, { value }));
      await sync();
      const before = { plans: machinePlanDirs(ORIGIN, home), roots: machineAutoJoinLeaves(ORIGIN, home).autoJoinRoots, promptRoots: machinePromptFileRoots(ORIGIN, home) };
      expect((await set('capture.plan_dirs', ['docs/plans'])).status).toBe(200);
      expect((await set('capture.auto_join_roots', ['~/Work'])).status).toBe(200);
      expect((await set('capture.prompt_file_roots', ['~/tasks'])).status).toBe(200);
      expect((await set('capture.prompt_file_roots', ['~'])).status).toBe(400);
      expect((await set('capture.plan_dirs', ['/'])).status).toBe(400);
      expect((await set('capture.connect_roots', { ['a'.repeat(64)]: 'proj_1' })).status).toBe(400);
      await sync();
      expect({ plans: machinePlanDirs(ORIGIN, home), roots: machineAutoJoinLeaves(ORIGIN, home).autoJoinRoots, promptRoots: machinePromptFileRoots(ORIGIN, home) }).toEqual({ plans: ['docs/plans'], roots: ['~/Work'], promptRoots: ['~/tasks'] });
      expect(before).toEqual({ plans: [], roots: ['~/Repos'], promptRoots: [] });
      expect((await set('capture.plan_dirs', [])).status).toBe(200);
      await sync();
      expect(machinePlanDirs(ORIGIN, home)).toEqual([]);
    });
  }
});
