import { TASK_SCHEDULE } from '@myco-server-worker/core/jobs.js';
import { inviteExpiry } from '@myco-server-worker/core/jobs-run.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
/**
 * The Deployment Settings surface (#915 L4), through the deployed entry.
 *
 * Every write here goes through the one validated operation; these tests hold the
 * surface to never becoming a second way in, and to never answering with a value
 * a caller handed it to store.
 */
import { describe, expect, it } from 'bun:test';
import { QUICK_JOBS_DEFAULT_MODEL, QUICK_JOBS_MODELS, QUICK_JOBS_PROVIDERS } from '@goondocks/myco-shared/settings-contract';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';
import { asOwner, asOwnerPatch, asOwnerPost, MEMBER_SUB, OWNER_ENV, seedMemberRoleAccount } from './helpers/owner.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { OUTCOME_TASKS, RETAINED_TASKS, TASK_TIERS, TASK_WORDS, type RetainedTask } from '@myco-server-worker/core/task-catalogue.js';

const ANTHROPIC = 'sk-ant-api03-ZmFrZS1rZXktZm9yLXRlc3Rpbmc';
const WRAP_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

const env = () => {
  const e = sqliteEnv();
  // Built explicitly rather than by spreading `e`: that object exposes a re-mapping
  // accessor, and spreading it evaluates the mapping once instead of per access.
  return { db: e.db, sqlite: e.sqlite, all: { ...e.env, ...OWNER_ENV, SECRET_WRAP_KEY: { get: async () => WRAP_KEY } } };
};

/** An authenticated owner PUT. `Headers` is not a plain object, so it is converted rather than spread. */
const put = async (db: ReturnType<typeof env>['db'], path: string, body: unknown, extra: Record<string, string> = {}) =>
  new Request(`https://s${path}`, {
    method: 'PUT',
    headers: { ...Object.fromEntries((await asOwnerPost(db, path)).headers), ...extra },
    body: JSON.stringify(body),
  });

const remove = async (db: ReturnType<typeof env>['db'], path: string) => new Request(`https://s${path}`, {
  method: 'DELETE', headers: Object.fromEntries((await asOwnerPost(db, path)).headers),
});

const patch = asOwnerPatch;

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;

/** What a hosted server offers to answer quick jobs, in the order the choice lists them. */
const CLOUDFLARE_ANSWERERS = ['included', 'provider', 'address'];
/** Every bundled provider as the settings answer offers it, with no key stored. */
const providerChoices = () => QUICK_JOBS_PROVIDERS.map(({ id, label, family, slot, models }) => ({ id, label, family, slot, defaultModel: models[0]!.id, models, key: 'none' }));
/** One choice of who answers quick jobs, against the revisions the page read. */
const choose = async (e: ReturnType<typeof env>, choice: string | null | { address: { base_url: string; model: string } }, revisions: Record<string, number>) =>
  worker.fetch(await put(e.db, '/api/quick-jobs/answerer', typeof choice === 'object' && choice !== null ? choice : { provider: choice }, { 'if-match': JSON.stringify(revisions) }), e.all);

describe('settings API', () => {
  it('answers quick jobs with a listed Cloudflare model an admin chose, and returns to the default once it is reset', async () => {
    const e = env();
    const quickJobs = async () => (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).quickJobs as Record<string, unknown>;
    const chosen = QUICK_JOBS_MODELS.find((option) => option.id !== QUICK_JOBS_DEFAULT_MODEL)!.id;
    expect((await worker.fetch(await put(e.db, '/api/settings/single_turn.model', { value: chosen }, { 'if-match': '0' }), e.all)).status).toBe(200);
    expect(await quickJobs()).toEqual({ answeredBy: 'included', offered: CLOUDFLARE_ANSWERERS, included: { model: chosen, defaultModel: QUICK_JOBS_DEFAULT_MODEL, models: QUICK_JOBS_MODELS }, providers: providerChoices() });
    expect((await worker.fetch(await remove(e.db, '/api/settings/single_turn.model'), e.all)).status).toBe(200);
    expect((await quickJobs()).included).toMatchObject({ model: QUICK_JOBS_DEFAULT_MODEL });
  });

  it('says who answers quick jobs: the included model until an address and its model are saved, and again once they are removed in one write', async () => {
    const e = env();
    const quickJobs = async () => (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).quickJobs;
    const included = (model: string) => ({ model, defaultModel: QUICK_JOBS_DEFAULT_MODEL, models: QUICK_JOBS_MODELS });
    expect(await quickJobs()).toEqual({ answeredBy: 'included', offered: CLOUDFLARE_ANSWERERS, included: included(QUICK_JOBS_DEFAULT_MODEL), providers: providerChoices() });
    for (const [leaf, value] of [['single_turn.base_url', 'https://openrouter.ai/api/v1'], ['single_turn.model', 'qwen/qwen3']] as const) {
      expect((await worker.fetch(await put(e.db, `/api/settings/${leaf}`, { value }, { 'if-match': '0' }), e.all)).status).toBe(200);
    }
    expect(await quickJobs()).toMatchObject({ answeredBy: 'address' });
    const stale = await choose(e, null, { 'single_turn.provider': 0, 'single_turn.base_url': 0, 'single_turn.model': 0 });
    expect({ status: stale.status, reason: (await json(stale)).reason }).toEqual({ status: 409, reason: 'conflict' });
    expect(await quickJobs()).toMatchObject({ answeredBy: 'address' });
    expect((await choose(e, null, { 'single_turn.provider': 0, 'single_turn.base_url': 1, 'single_turn.model': 1 })).status).toBe(200);
    expect(await quickJobs()).toMatchObject({ answeredBy: 'included' });
    expect(e.sqlite.query("SELECT COUNT(*) AS n FROM deployment_settings WHERE leaf LIKE 'single_turn.%'").get()).toEqual({ n: 0 });
    // A model name left without its address is never handed to the included model.
    e.sqlite.run("INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('single_turn.model','\"qwen/qwen3\"',1,'historic')");
    const leaves = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(leaves.find((row) => row.leaf === 'single_turn.model')?.effective).toBe(QUICK_JOBS_DEFAULT_MODEL);
  });

  it('stores a bundled provider in one write that removes the address and its model, refuses one Myco does not bundle, keeps it through a refused address save, and removes it when another answerer is chosen', async () => {
    const e = env();
    const [provider] = QUICK_JOBS_PROVIDERS;
    const stored = () => e.sqlite.query("SELECT leaf, value FROM deployment_settings WHERE leaf LIKE 'single_turn.%' ORDER BY leaf").all();
    for (const [leaf, value] of [['single_turn.base_url', 'https://openrouter.ai/api/v1'], ['single_turn.model', 'qwen/qwen3']] as const) {
      expect((await worker.fetch(await put(e.db, `/api/settings/${leaf}`, { value }, { 'if-match': '0' }), e.all)).status).toBe(200);
    }
    expect((await choose(e, provider!.id, { 'single_turn.provider': 0, 'single_turn.base_url': 1, 'single_turn.model': 1 })).status).toBe(200);
    expect(stored()).toEqual([{ leaf: 'single_turn.provider', value: JSON.stringify(provider!.id) }]);
    const settings = await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all));
    expect(settings.quickJobs).toMatchObject({ answeredBy: 'provider', provider: { id: provider!.id, model: provider!.models[0]!.id, defaultModel: provider!.models[0]!.id, models: provider!.models },
      hold: { reason: 'none', provider: { id: provider!.id, label: provider!.label } } });
    const revisionsOf = async () => Object.fromEntries(((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<{ leaf: string; revision: string }>)
      .filter((row) => row.leaf.startsWith('single_turn.')).map((row) => [row.leaf, Number(row.revision)]));
    const revisions = await revisionsOf();

    const unknown = await choose(e, 'not-bundled', revisions);
    expect({ status: unknown.status, reason: (await json(unknown)).reason }).toEqual({ status: 400, reason: 'invalid_value' });
    expect(stored()).toEqual([{ leaf: 'single_turn.provider', value: JSON.stringify(provider!.id) }]);

    // An address and its model are saved together, or not at all: a refused save leaves the provider answering.
    const address = { base_url: 'http://localhost:1234/v1', model: 'local-model' };
    const refusedAddress = await choose(e, { address: { ...address, base_url: 'not a url' } }, revisions);
    expect({ status: refusedAddress.status, reason: (await json(refusedAddress)).reason }).toEqual({ status: 400, reason: 'invalid_value' });
    const staleAddress = await choose(e, { address }, { ...revisions, 'single_turn.provider': 0 });
    expect({ status: staleAddress.status, reason: (await json(staleAddress)).reason }).toEqual({ status: 409, reason: 'conflict' });
    expect(stored()).toEqual([{ leaf: 'single_turn.provider', value: JSON.stringify(provider!.id) }]);
    expect((await choose(e, { address }, revisions)).status).toBe(200);
    expect(stored()).toEqual([{ leaf: 'single_turn.base_url', value: JSON.stringify(address.base_url) }, { leaf: 'single_turn.model', value: JSON.stringify(address.model) }]);
    expect((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).quickJobs).toMatchObject({ answeredBy: 'address' });

    expect((await choose(e, null, await revisionsOf())).status).toBe(200);
    expect(stored()).toEqual([]);
    expect((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).quickJobs).toMatchObject({ answeredBy: 'included' });
  });

  it('says whether each bundled provider’s key can answer quick jobs: none stored, a subscription token, a value that is not an API key, or an API key', async () => {
    const e = env();
    const keyOf = async (id: string) => ((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).quickJobs as { providers: Array<{ id: string; key: string }> })
      .providers.find((provider) => provider.id === id)?.key;
    expect(await keyOf('anthropic')).toBe('none');
    expect((await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: `sk-ant-oat01-${'A'.repeat(40)}` }), e.all)).status).toBe(200);
    expect(await keyOf('anthropic')).toBe('subscription');
    expect((await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: ANTHROPIC }), e.all)).status).toBe(200);
    expect(await keyOf('anthropic')).toBe('ready');
    // A subscription token is judged by its kind in any slot: where no agent reading the slot takes one, it is not an API key.
    expect((await worker.fetch(await put(e.db, '/api/secrets/openai', { value: `sk-ant-oat01-${'A'.repeat(40)}` }), e.all)).status).toBe(200);
    expect(await keyOf('openai')).toBe('not_api_key');
  });

  it('converges finite legacy raw retention writes on the canonical leaf and records the alias reset', async () => {
    const e = env();
    e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('retention.transcripts','30',1,'historic')`);
    const written = await worker.fetch(await put(e.db, '/api/settings/retention.transcripts', { value: 45 }), e.all);
    expect({ status: written.status, body: await json(written) }).toEqual({ status: 200, body: { applied: true } });
    expect(e.sqlite.query(`SELECT leaf,value,updated_by FROM deployment_settings WHERE leaf LIKE 'retention.%' ORDER BY leaf`).all())
      .toEqual([{ leaf: 'retention.raw_days', value: '45', updated_by: 'mem_machine_1' }]);
    expect(e.sqlite.query(`SELECT leaf,reset_by FROM deployment_setting_resets WHERE leaf='retention.transcripts'`).get())
      .toEqual({ leaf: 'retention.transcripts', reset_by: 'mem_machine_1' });
    const leaves = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(leaves.find((row) => row.leaf === 'retention.raw_days')).toMatchObject({ configured: true, effective: 45, updatedBy: 'mem_machine_1' });
    expect(leaves.find((row) => row.leaf === 'retention.transcripts')).toMatchObject({ configured: false, effective: 45 });
  });

  it('keeps an explicit legacy zero as an archival hold until a finite canonical choice, and resets both leaves', async () => {
    const e = env();
    expect(await json(await worker.fetch(await put(e.db, '/api/settings/retention.transcripts', { value: 0 }), e.all))).toEqual({ applied: true });
    expect(e.sqlite.query(`SELECT leaf,value FROM deployment_settings WHERE leaf LIKE 'retention.%'`).all())
      .toEqual([{ leaf: 'retention.transcripts', value: '0' }]);
    const held = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(held.find((row) => row.leaf === 'retention.raw_days')).toMatchObject({ effective: null, reason: expect.stringContaining('finite') });
    const invalid = await worker.fetch(await put(e.db, '/api/settings/retention.raw_days', { value: 0 }), e.all);
    expect({ status: invalid.status, body: await json(invalid) }).toMatchObject({ status: 400, body: { applied: false, reason: 'invalid_value' } });
    expect(e.sqlite.query(`SELECT leaf,value FROM deployment_settings WHERE leaf LIKE 'retention.%'`).all())
      .toEqual([{ leaf: 'retention.transcripts', value: '0' }]);
    expect(await json(await worker.fetch(await put(e.db, '/api/settings/retention.raw_days', { value: 60 }), e.all))).toEqual({ applied: true });
    expect(e.sqlite.query(`SELECT leaf,value FROM deployment_settings WHERE leaf LIKE 'retention.%'`).all())
      .toEqual([{ leaf: 'retention.raw_days', value: '60' }]);
    expect(await json(await worker.fetch(await remove(e.db, '/api/settings/retention.raw_days'), e.all))).toEqual({ applied: true });
    expect(e.sqlite.query(`SELECT leaf FROM deployment_settings WHERE leaf LIKE 'retention.%'`).all()).toEqual([]);
    const resetLeaves = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(resetLeaves.find((row) => row.leaf === 'retention.raw_days')).toMatchObject({ configured: false, effective: 30 });
    expect(e.sqlite.query(`SELECT leaf,reset_by FROM deployment_setting_resets WHERE leaf LIKE 'retention.%' ORDER BY leaf`).all())
      .toEqual([
        { leaf: 'retention.raw_days', reset_by: 'mem_machine_1' },
        { leaf: 'retention.transcripts', reset_by: 'mem_machine_1' },
      ]);
  });

  it('shows a bad stored task tier and its repair on owner and member Settings reads', async () => {
    const e = env();
    e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'mem_machine_1')`, [
      JSON.stringify({ 'title-summary': { reasoningLevel: 'maximum' } }),
    ]);
    const owner = await worker.fetch(await asOwner(e.db, '/api/settings'), e.all);
    expect(owner.status).toBe(200);
    const ownerTiers = (await json(owner)).taskTiers as Array<Record<string, unknown>>;
    expect(ownerTiers.find((tier) => tier.task === 'title-summary')).toEqual({
      task: 'title-summary', name: 'Title and summarize sessions', tier: null, source: 'invalid', error: 'invalid_task_tier', repair: 'reset-task',
      remedy: 'Correct the tier in Settings or reset the task tier.',
    });
    expect(ownerTiers.find((tier) => tier.task === 'extract-curate')).toEqual({ task: 'extract-curate', name: 'Learn from sessions', tier: 'default', source: 'task' });
    const token = (await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now())).token;
    const member = await worker.fetch(memberPost(token, {}, '/members/settings'), e.all);
    expect([member.status, (await json(member)).taskTiers]).toEqual([200, ownerTiers]);
    seedMemberRoleAccount(e.sqlite);
    const page = await json(await worker.fetch(await asOwner(e.db, '/api/settings', MEMBER_SUB), e.all));
    expect([page.taskTiers, 'models' in page]).toEqual([ownerTiers, false]);
  });

  it('resets a malformed task entry while preserving valid siblings', async () => {
    const e = env();
    e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [
      JSON.stringify({ 'title-summary': 'broken', 'canopy-map': { schedule: { intervalSeconds: 600 } } }),
    ]);
    const rows = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).taskTiers as Array<Record<string, unknown>>;
    expect(rows.find((row) => row.task === 'title-summary')).toMatchObject({ source: 'invalid', repair: 'reset-task' });
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'title-summary', tier: null }), e.all))).toEqual({ applied: true });
    const stored = JSON.parse((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf='agent.tasks'`).get() as { value: string }).value);
    expect(stored).toEqual({ 'canopy-map': { schedule: { intervalSeconds: 600 } } });
    e.sqlite.run(`UPDATE deployment_settings SET value = ? WHERE leaf='agent.tasks'`, [JSON.stringify({
      'title-summary': 'broken-again', 'canopy-map': { schedule: { intervalSeconds: 600 } },
    })]);
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'title-summary', tier: 'high' }), e.all))).toEqual({ applied: true });
    expect(JSON.parse((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf='agent.tasks'`).get() as { value: string }).value))
      .toEqual({ 'title-summary': { reasoningLevel: 'high' }, 'canopy-map': { schedule: { intervalSeconds: 600 } } });
  });

  it('offers a whole-leaf reset when the stored task document is malformed', async () => {
    const e = env();
    e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks','[]',1,'historic')`);
    const rows = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).taskTiers as Array<Record<string, unknown>>;
    expect(rows.every((row) => row.source === 'invalid' && row.repair === 'reset-leaf' && String(row.remedy).includes('Reset task overrides'))).toBe(true);
    expect(await json(await worker.fetch(await remove(e.db, '/api/settings/agent.tasks'), e.all))).toEqual({ applied: true });
    expect((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).taskTiers)
      .toEqual(OUTCOME_TASKS.map((task) => ({ task, name: TASK_WORDS[task as RetainedTask].name, tier: TASK_TIERS[task], source: 'task' })));
  });

  it('reports a raw stored JSON error without hiding other Settings leaves', async () => {
    const e = env();
    e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks','{bad',1,'historic')`);
    const owner = await worker.fetch(await asOwner(e.db, '/api/settings'), e.all);
    expect(owner.status).toBe(200);
    const answer = await json(owner);
    expect((answer.leaves as Array<Record<string, unknown>>).find((row) => row.leaf === 'agent.tasks'))
      .toMatchObject({ configured: true, source: 'invalid', error: 'invalid_value', remedy: expect.stringContaining('reset') });
    expect((answer.taskTiers as Array<Record<string, unknown>>).every((row) => row.source === 'invalid' && row.repair === 'reset-leaf')).toBe(true);
    const token = (await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now())).token;
    const member = await worker.fetch(memberPost(token, {}, '/members/settings'), e.all);
    expect(member.status).toBe(200);
    expect((await json(member)).taskTiers).toEqual(answer.taskTiers);
    const repaired = await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: { 'title-summary': { reasoningLevel: 'high' } } }), e.all);
    expect(repaired.status).toBe(200);
    expect((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).taskTiers)
      .toContainEqual({ task: 'title-summary', name: 'Title and summarize sessions', tier: 'high', source: 'task-override' });
    expect(await json(await worker.fetch(await remove(e.db, '/api/settings/agent.tasks'), e.all))).toEqual({ applied: true });
  });

  it('edits a changed task tier and titling switch beside a legacy model pin without a harness', async () => {
    const e = env();
    e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [
      JSON.stringify({ 'title-summary': { model: 'sonnet' }, 'canopy-map': { schedule: { intervalSeconds: 600 } } }),
    ]);
    const before = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(before.find((row) => row.leaf === 'agent.tasks')).toMatchObject({ source: 'invalid', error: 'invalid_value', remedy: expect.stringContaining('title-summary.model') });
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'canopy-map', tier: 'high' }), e.all))).toEqual({ applied: true });
    const switched = await worker.fetch(await put(e.db, '/api/titling-backfill', { enabled: true }), e.all);
    expect(switched.status).toBe(200);
    const stored = JSON.parse((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf='agent.tasks'`).get() as { value: string }).value);
    expect(stored).toMatchObject({ 'title-summary': { model: 'sonnet', schedule: { enabled: true } }, 'canopy-map': { reasoningLevel: 'high', schedule: { intervalSeconds: 600 } } });
  });

  it('reports stored invalid profile model and effort values with a reset remedy', async () => {
    const e = env();
    const values = {
      'agent.reasoning_map.claude-code.low': 'not-a-claude-model',
      'agent.effort_map.codex.high': 'impossible',
    };
    for (const [leaf, value] of Object.entries(values)) {
      e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES (?,?,1,'historic')`, [leaf, JSON.stringify(value)]);
    }
    const rows = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    for (const leaf of Object.keys(values)) {
      expect(rows.find((row) => row.leaf === leaf)).toMatchObject({ configured: true, source: 'invalid', error: 'invalid_value', remedy: expect.stringContaining('reset') });
    }
  });

  it('refuses retired execution settings writes and omits historical rows from the active contract', async () => {
    const e = env();
    const leaves = ['agent.harnesses.claude-code.credential', 'agent.model', 'agent.reasoningLevel', 'agent.provider.reasoning_map.low', 'agent.provider.effort_map.default.effort', 'agent.provider.thinking_budget_map.high'];
    for (const leaf of leaves) {
      e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES (?, '"kept"', 1, 'historic')`, [leaf]);
      const response = await worker.fetch(await put(e.db, `/api/settings/${leaf}`, { value: 'replacement' }), e.all);
      expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { applied: false, reason: 'not_deployment_tier', leaf } });
      const reset = await worker.fetch(new Request(await asOwnerPost(e.db, `/api/settings/${leaf}`), { method: 'DELETE' }), e.all);
      expect({ status: reset.status, body: await reset.json() }).toEqual({ status: 400, body: { applied: false, reason: 'not_deployment_tier', leaf } });
    }
    const rows = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    for (const leaf of leaves) expect(rows.find((row) => row.leaf === leaf)).toBeUndefined();
  });

  it('patches one task tier against the live document and retains concurrent sibling changes', async () => {
    const e = env();
    const initial = { 'title-summary': { reasoningLevel: 'low', schedule: { maxRunsPerDay: 4 }, harness: 'claude-code', model: 'haiku' } };
    await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: initial }), e.all);
    const stale = await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all));
    expect(stale.taskTiers).toBeDefined();
    const latest = {
      'title-summary': { reasoningLevel: 'low', schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' },
      'canopy-map': { schedule: { intervalSeconds: 600 }, harness: 'codex' },
    };
    await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: latest }), e.all);
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'title-summary', tier: 'high' }), e.all))).toEqual({ applied: true });
    expect((e.sqlite.query(`SELECT updated_by FROM deployment_settings WHERE leaf = 'agent.tasks'`).get() as { updated_by: string }).updated_by).toBe('mem_machine_1');
    const stored = JSON.parse((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf = 'agent.tasks'`).get() as { value: string }).value);
    expect(stored).toEqual({ ...latest, 'title-summary': { ...latest['title-summary'], reasoningLevel: 'high' } });
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'title-summary', tier: null }), e.all))).toEqual({ applied: true });
    const reset = JSON.parse((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf = 'agent.tasks'`).get() as { value: string }).value);
    expect(reset).toEqual({ ...latest, 'title-summary': { schedule: { maxRunsPerDay: 7 }, harness: 'claude-code', model: 'sonnet' } });
    const absentTask = OUTCOME_TASKS.find((task) => task !== 'title-summary' && task !== 'canopy-map')!;
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: absentTask, tier: 'high' }), e.all))).toEqual({ applied: true });
    expect(await json(await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: absentTask, tier: null }), e.all))).toEqual({ applied: true });
    expect(JSON.parse((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf = 'agent.tasks'`).get() as { value: string }).value)).toEqual(reset);
    expect((await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'unknown-task', tier: 'low' }), e.all)).status).toBe(400);
    expect((await worker.fetch(await patch(e.db, '/api/settings/agent.tasks', { task: 'title-summary', tier: 'maximum' }), e.all)).status).toBe(400);
    expect((await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: { 'title-summary': null } }), e.all)).status).toBe(400);
  });
  it('reports exactly the declared outcome tiers and where each effective tier came from', async () => {
    const e = env();
    const tiers = async () => (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).taskTiers;
    expect(await tiers()).toEqual(OUTCOME_TASKS.map((task) => ({ task, name: TASK_WORDS[task as RetainedTask].name, tier: TASK_TIERS[task], source: 'task' })));
    const overrides = {
      'title-summary': { reasoningLevel: 'high', schedule: { maxRunsPerDay: 4 }, harness: 'claude-code', model: 'opus' },
    };
    expect(await json(await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: overrides }), e.all))).toEqual({ applied: true });
    expect(await tiers()).toEqual(OUTCOME_TASKS.map((task) => ({
      task, name: TASK_WORDS[task as RetainedTask].name, tier: task === 'title-summary' ? 'high' : TASK_TIERS[task], source: task === 'title-summary' ? 'task-override' : 'task',
    })));
  });

  it('reports effective profile defaults, configured sources, and reset through the single writer', async () => {
    const e = env();
    const initial = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    const models = { low: 'haiku', default: 'sonnet', high: 'opus' };
    const efforts = { low: 'low', default: 'medium', high: 'high' };
    for (const harness of ['claude-code', 'codex', 'opencode']) {
      for (const tier of ['low', 'default', 'high'] as const) {
        expect(initial.find((entry) => entry.leaf === `agent.reasoning_map.${harness}.${tier}`)).toMatchObject({
          configured: false, effectiveValue: harness === 'claude-code' ? models[tier] : null, source: harness === 'claude-code' ? 'default' : 'unset',
        });
        expect(initial.find((entry) => entry.leaf === `agent.effort_map.${harness}.${tier}`)).toMatchObject({ configured: false, effectiveValue: efforts[tier], source: 'default' });
      }
    }
    const leaf = 'agent.reasoning_map.claude-code.low';
    const row = async () => ((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>)
      .find((entry) => entry.leaf === leaf);
    expect(await row()).toMatchObject({ configured: false, value: null, effectiveValue: 'haiku', source: 'default' });
    expect(await json(await worker.fetch(await put(e.db, `/api/settings/${leaf}`, { value: 'sonnet' }), e.all))).toEqual({ applied: true });
    expect(await row()).toMatchObject({ configured: true, value: 'sonnet', effectiveValue: 'sonnet', source: 'configured' });
    expect(await json(await worker.fetch(await remove(e.db, `/api/settings/${leaf}`), e.all))).toEqual({ applied: true });
    expect(await row()).toMatchObject({ configured: false, value: null, effectiveValue: 'haiku', source: 'default' });
    const missing = ((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>)
      .find((entry) => entry.leaf === 'agent.reasoning_map.opencode.low');
    expect(missing).toMatchObject({ configured: false, effectiveValue: null, source: 'unset' });
  });

  it('refuses reset of a foreign leaf and preserves the configured profile sibling', async () => {
    const e = env();
    const sibling = 'agent.effort_map.claude-code.low';
    await worker.fetch(await put(e.db, `/api/settings/${sibling}`, { value: 'xhigh' }), e.all);
    const response = await worker.fetch(await remove(e.db, '/api/settings/not.a.leaf'), e.all);
    expect({ status: response.status, body: await response.json() })
      .toEqual({ status: 400, body: { applied: false, reason: 'not_deployment_tier', leaf: 'not.a.leaf' } });
    const rows = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(rows.find((entry) => entry.leaf === sibling)).toMatchObject({ configured: true, effectiveValue: 'xhigh' });
  });
  it('lists every Deployment leaf, none demanding proof beyond the session', async () => {
    const e = env();
    const body = await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all));
    const leaves = body.leaves as Array<Record<string, unknown>>;
    expect(leaves.length).toBeGreaterThan(40);
    expect(leaves.every((l) => l.configured === false)).toBe(true);
    expect(leaves.every((l) => !('requiresStepUp' in l))).toBe(true);
  });

  it('sets an ordinary leaf and reads it back', async () => {
    const e = env();
    expect(await json(await worker.fetch(await put(e.db, '/api/settings/cortex.spores.max_per_prompt', { value: 5 }), e.all))).toEqual({ applied: true });
    const leaves = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(leaves.find((l) => l.leaf === 'cortex.spores.max_per_prompt')).toMatchObject({ configured: true, value: 5, effective: 5, source: 'configured', state: 'active' });
  });

  it('refuses a member-tier leaf through the surface, not only in the core', async () => {
    const e = env();
    const res = await worker.fetch(await put(e.db, '/api/settings/capture.buffer_max_events', { value: 1 }), e.all);
    expect({ status: res.status, body: await res.json() })
      .toEqual({ status: 400, body: { applied: false, reason: 'not_deployment_tier', leaf: 'capture.buffer_max_events' } });
  });

  it('answers a malformed body as a terminal refusal, in the same shape as every other one', async () => {
    // `null` is valid JSON, so `request.json()` resolves and a property read throws —
    // which the owner catch turns into a 503 with retry-after. A malformed body is the
    // caller's own fault and can never succeed on retry.
    const e = env();
    for (const [path, body] of [
      ['/api/settings/cortex.spores.max_per_prompt', null],
      ['/api/projects/proj_1/capabilities/cortex', null],
      ['/api/secrets/anthropic', null],
      ['/api/settings/cortex.spores.max_per_prompt', []],
    ] as const) {
      const res = await worker.fetch(await put(e.db, path, body), e.all);
      expect({ path, status: res.status, applied: (await res.json() as Record<string, unknown>).applied })
        .toEqual({ path, status: 400, applied: false });
    }
  });

  it('refuses a credential longer than any provider issues, terminally', async () => {
    const e = env();
    const res = await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: 'x'.repeat(5000) }), e.all);
    expect(res.status).toBe(400);
  });

  it('strips the whitespace a soft-wrapped paste carries before sealing, and refuses a line break rather than repairing it', async () => {
    const e = env();
    const wrapped = await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: `  sk-ant-oat01-${'A'.repeat(24)} ${'B'.repeat(24)}\t${'C'.repeat(24)}-DDDD  ` }), e.all);
    const stored = await wrapped.json() as Record<string, unknown>;
    expect({ status: wrapped.status, configured: stored.configured, mask: stored.maskedValue }).toEqual({ status: 200, configured: true, mask: 'sk-ant-o…DDDD' });
    const broken = await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: 'sk-ant-oat01-AAAA\n' }), e.all);
    expect({ status: broken.status, body: await broken.json() }).toEqual({ status: 400, body: { applied: false, reason: 'malformed', detail: 'value carries a line break or control character', leaf: 'secret.anthropic' } });
  });

  it('applies a change on the member session alone, and records the actor', async () => {
    const e = env();
    const allowed = await worker.fetch(await put(e.db, '/api/settings/embedding.model', { value: '@cf/baai/bge-large-en-v1.5' }), e.all);
    expect({ status: allowed.status, body: await allowed.json() }).toEqual({ status: 200, body: { applied: true } });
    const leaves = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    expect(leaves.find((l) => l.leaf === 'embedding.model')).toMatchObject({ configured: true, value: '@cf/baai/bge-large-en-v1.5', updatedBy: 'mem_machine_1' });
  });
});

describe('provider credentials through the surface', () => {
  it('stores and deletes a credential on the member session alone', async () => {
    const e = env();
    expect((await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: ANTHROPIC }), e.all)).status).toBe(200);
    expect((e.sqlite.query(`SELECT COUNT(*) c FROM deployment_secrets`).get() as any).c).toBe(1);
    expect(await json(await worker.fetch(new Request('https://s/api/secrets/anthropic', {
      method: 'DELETE', headers: Object.fromEntries((await asOwnerPost(e.db, '/api/secrets/anthropic')).headers),
    }), e.all))).toEqual({ deleted: true });
  });

  it('stores a credential and answers with its description, never the value', async () => {
    const e = env();
    const res = await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: ANTHROPIC }), e.all);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'anthropic', configured: true, maskedValue: `${ANTHROPIC.slice(0, 8)}…${ANTHROPIC.slice(-4)}` });
    // A caller that just wrote a value learns only what any other reader may learn.
    expect(JSON.stringify(body)).not.toContain(ANTHROPIC);
  });

  it('never returns a stored credential from the list, and reports absent slots', async () => {
    const e = env();
    await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: ANTHROPIC }), e.all);
    const listed = await worker.fetch(await asOwner(e.db, '/api/secrets'), e.all);
    const text = await listed.text();
    expect(text).not.toContain(ANTHROPIC);
    const secrets = (JSON.parse(text) as { secrets: Array<Record<string, unknown>> }).secrets;
    expect(secrets.map((s) => s.name)).toEqual(['anthropic', 'codex', 'cursor', 'openai', 'openrouter', 'single-turn', 'typesafe']);
    expect(secrets.find((s) => s.name === 'openai')).toMatchObject({ configured: false, maskedValue: null });
  });

  it('deletes a credential, and reports a slot it does not define, the retired GitHub slot among them, as absent', async () => {
    const e = env();
    await worker.fetch(await put(e.db, '/api/secrets/openai', { value: 'sk-aaaaaaaaaaaaaaaaaaaa' }), e.all);
    expect(await json(await worker.fetch(new Request('https://s/api/secrets/openai', {
      method: 'DELETE', headers: { ...Object.fromEntries((await asOwnerPost(e.db, '/api/secrets/openai')).headers) },
    }), e.all))).toEqual({ deleted: true });

    for (const name of ['not_a_provider', 'github']) expect((await worker.fetch(await put(e.db, `/api/secrets/${name}`, { value: 'x' }), e.all)).status).toBe(404);
  });

  it('removes rows a previous release wrote under retired names on the housekeeping schedule, keeps every provider key, never makes the read depend on it, and still removes them when the job\u2019s other work fails', async () => {
    const e = env();
    await worker.fetch(await put(e.db, '/api/secrets/openai', { value: 'sk-aaaaaaaaaaaaaaaaaaaa' }), e.all);
    for (const name of ['github', 'repository:proj_1:rev', 'release-provenance:proj_1:rev']) {
      e.sqlite.run("INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) SELECT ?,ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets WHERE name='openai'", [name]);
    }
    const names = () => e.sqlite.query('SELECT name FROM deployment_secrets ORDER BY name').all();
    const read = async () => (await worker.fetch(await asOwner(e.db, '/api/secrets'), e.all)).status;
    const housekeeping = () => inviteExpiry(serverEnvFromBindings(e.all as never), Date.now());
    expect(await read()).toBe(200);
    expect(names()).toHaveLength(4);
    e.sqlite.run("CREATE TRIGGER refuse_secret_delete BEFORE DELETE ON deployment_secrets BEGIN SELECT RAISE(ABORT, 'housekeeping refused'); END");
    await expect(housekeeping()).rejects.toThrow('housekeeping refused');
    expect(await read()).toBe(200);
    e.sqlite.run('DROP TRIGGER refuse_secret_delete');
    await housekeeping();
    expect(names()).toEqual([{ name: 'openai' }]);
    e.sqlite.run("INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) SELECT 'github',ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets WHERE name='openai'");
    const reclaim = failingStatement(e.db, 'identity.reclaimEnrollment');
    await expect(inviteExpiry({ ...serverEnvFromBindings(e.all as never), db: reclaim.store }, Date.now())).rejects.toThrow();
    expect(names()).toEqual([{ name: 'openai' }]);
  });

  it('refuses an empty value rather than storing one nothing can authenticate with', async () => {
    const e = env();
    expect((await worker.fetch(await put(e.db, '/api/secrets/anthropic', { value: '' }), e.all)).status).toBe(400);
  });
});

describe('project capability admission through the surface', () => {
  it('reports capability defaults for a Project with no rows', async () => {
    const e = env();
    expect(await json(await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/capabilities'), e.all)))
      .toEqual({ capabilities: { cortex: true, canopy: true, vault_evolution: true, spore_curation: false }, retiredCapabilities: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, revisions: {}, capabilityRevisions: {} });
  });

  it('switches one capability off, and leaves other Projects untouched', async () => {
    const e = env();
    expect(await json(await worker.fetch(await put(e.db, '/api/projects/proj_1/capabilities/cortex', { enabled: false }), e.all))).toEqual({ applied: true });
    expect(await json(await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/capabilities'), e.all)))
      .toEqual({ capabilities: { cortex: false, canopy: true, vault_evolution: true, spore_curation: false }, retiredCapabilities: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, revisions: {}, capabilityRevisions: { cortex: 1 } });
    expect(await json(await worker.fetch(await asOwner(e.db, '/api/projects/proj_2/capabilities'), e.all)))
      .toMatchObject({ capabilities: { cortex: true } });
  });

  it('answers a Project it does not hold as absent rather than confirming it exists', async () => {
    const e = env();
    expect((await worker.fetch(await asOwner(e.db, '/api/projects/proj_nope/capabilities'), e.all)).status).toBe(404);
  });

  it('refuses a capability it does not define', async () => {
    const e = env();
    const res = await worker.fetch(await put(e.db, '/api/projects/proj_1/capabilities/made_up', { enabled: true }), e.all);
    expect({ status: res.status, body: await res.json() })
      .toEqual({ status: 400, body: { applied: false, reason: 'unknown_capability', capability: 'made_up' } });
  });
});

import { DEPLOYMENT_LEAF_SPECS, DEPLOYMENT_LEAVES, RETIRED_LEAVES } from '@myco-server-worker/core/settings.js';
import { issueMemberToken } from './helpers/member-token.js';
import { memberPost } from './helpers/fixtures.js';

/** A value shaped for the leaf, from its name: the kinds the dashboard catalogue renders. */
function sampleFor(leaf: string): unknown {
  // A leaf that declares a rule is sampled FROM that rule, never guessed from
  // its name: a guess that happens to satisfy today's rule stops satisfying it
  // the moment the rule tightens, and the guess is what would need finding.
  const spec = DEPLOYMENT_LEAF_SPECS[leaf];
  if (spec !== undefined && 'type' in spec) {
    if (spec.type === 'completion') return spec.endpoint ? 'https://provider.example/v1' : 'title-model';
    if (spec.type === 'quick-jobs-provider') return QUICK_JOBS_PROVIDERS[0]!.id;
    if (spec.type === 'storage-plan') return 'free';
    if (spec.type === 'integer') return spec.min;
    if (spec.type === 'number') return spec.min;
    if (spec.type === 'task-overrides') return { 'title-summary': { harness: 'claude-code', model: 'sonnet', schedule: { maxRunsPerDay: 0 } } };
    if (spec.type === 'profile-model') return spec.harness === 'opencode' ? 'openai/gpt-5' : spec.harness === 'claude-code' ? 'sonnet' : 'gpt-5';
    if (spec.type === 'profile-effort') return 'high';
    if (spec.type === 'boolean') return true;
    if (spec.type === 'agent') return 'claude-code';
    if (spec.type === 'agent-list') return ['codex'];
    if (spec.type === 'pattern-list') return ['dist/**'];
    if (spec.type === 'embedding') return spec.leaf === 'embedding.provider' ? 'workers-ai' : spec.leaf === 'embedding.model' ? '@cf/baai/bge-large-en-v1.5' : 'https://provider.example';
    return `# sample ${leaf}`;
  }
  if (/thinking_budget_map/.test(leaf)) return { adaptive: true };
  if (/patterns$/.test(leaf)) return ['dist/**'];
  if (/(_enabled|inject_on_|inject_intent|prevent_deep_sleep|auto_optimize$|auto_integrity_check$|semantic_write_check)/.test(leaf)) return true;
  if (/(_days|_hours|_minutes|_bytes|tier$|max_per_prompt|context_length|batch_interval|keep_daily|keep_weekly)/.test(leaf)) return 7;
  if (leaf === 'skills.confidence_threshold') return 0.75;
  if (/base_url$/.test(leaf)) return 'https://provider.example';
  return 'sample';
}

/** Leaves a hosted Deployment does not offer under its default embedding provider, whose writes it refuses. */
const NOT_HOSTED: ReadonlySet<string> = new Set(['embedding.base_url']);
/** Leaves a later write of the same choice removes: storing the quick-jobs address removes the provider. */
const REMOVED_LATER: ReadonlySet<string> = new Set(['single_turn.provider']);

describe('every Deployment leaf, the way the dashboard writes it', () => {
  it('round-trips a kind-shaped value for every leaf on the member session alone, attributed to who wrote it', async () => {
    const e = env();
    for (const leaf of DEPLOYMENT_LEAVES) {
      const value = sampleFor(leaf);
      const answer = await json(await worker.fetch(await put(e.db, `/api/settings/${leaf}`, { value }), e.all));
      expect({ leaf, answer }).toEqual({ leaf, answer: RETIRED_LEAVES.has(leaf) ? { applied: false, reason: 'retired', leaf }
        : NOT_HOSTED.has(leaf) ? { applied: false, reason: 'invalid_value', leaf, detail: expect.stringContaining('not used') } : { applied: true } });
    }
    const leaves = (await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>;
    for (const leaf of DEPLOYMENT_LEAVES) {
      const row = leaves.find((l) => l.leaf === leaf)!;
      if (RETIRED_LEAVES.has(leaf)) { expect(row).toMatchObject({ configured: false, retired: true }); continue; }
      if (NOT_HOSTED.has(leaf) || REMOVED_LATER.has(leaf)) { expect({ leaf, configured: row.configured }).toEqual({ leaf, configured: false }); continue; }
      if (leaf === 'retention.transcripts') { expect(row).toMatchObject({ configured: false, effective: sampleFor('retention.raw_days') }); continue; }
      expect({ leaf, value: row.value, updatedBy: row.updatedBy, updatedAt: typeof row.updatedAt }).toEqual({ leaf, value: sampleFor(leaf), updatedBy: 'mem_machine_1', updatedAt: 'number' });
    }
  });

  it('changes task admission on the next run when a capability is toggled', async () => {
    const e = env();
    const dispatch = async () => json(await worker.fetch(await asOwnerPost(e.db, '/api/harness/dispatch', { task: 'extract-curate', projectId: 'proj_1' }), e.all));
    expect(await dispatch()).toMatchObject({ queued: true });
    expect(await json(await worker.fetch(await put(e.db, '/api/projects/proj_1/capabilities/vault_evolution', { enabled: true }), e.all))).toEqual({ applied: true });
    expect(await dispatch()).toMatchObject({ queued: true });
    expect(await json(await worker.fetch(await put(e.db, '/api/projects/proj_1/capabilities/vault_evolution', { enabled: false }), e.all))).toEqual({ applied: true });
    expect(await dispatch()).toMatchObject({ error: 'capability_off' });
  });
});

it('surfaces ignored task fields, preserves them during sibling edits, and clears the whole document on reset', async () => {
  const e = env();
  const archived = { 'container-smoke': { model: 'haiku', harness: 'claude-code' }, 'title-summary': { provider: 'anthropic' } };
  const stored = { ...archived, 'title-summary': { provider: 'anthropic', reasoningLevel: 'low' } };
  e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [JSON.stringify(stored)]);
  const row = async () => {
    const reply = await worker.fetch(await asOwner(e.db, '/api/settings'), e.all);
    expect(reply.status).toBe(200);
    return ((await json(reply)).leaves as Array<Record<string, unknown>>).find((entry) => entry.leaf === 'agent.tasks');
  };
  expect(await row()).toMatchObject({ value: stored, editableValue: stored, retiredValue: {}, storedApplies: false, reason: expect.stringContaining('title-summary.provider') });
  expect((await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: stored }), e.all)).status).toBe(200);
  for (const value of [{ 'container-smoke': { model: 'sonnet' } }]) {
    expect((await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value }), e.all)).status).toBe(400);
    expect((await row())?.value).toEqual(stored);
  }
  const live = { 'title-summary': { reasoningLevel: 'high' } };
  expect((await worker.fetch(await put(e.db, '/api/settings/agent.tasks', { value: live }), e.all)).status).toBe(200);
  expect(await row()).toMatchObject({ editableValue: { ...archived, 'title-summary': { ...archived['title-summary'], ...live['title-summary'] } }, retiredValue: {} });
  expect((await worker.fetch(await remove(e.db, '/api/settings/agent.tasks'), e.all)).status).toBe(200);
  expect(await row()).toMatchObject({ configured: false, stored: null, effective: {} });
});

it('repairs stale task fields through the authenticated Settings operation and preserves live siblings', async () => {
  const e = env();
  const stale = {
    'cortex-instructions': { schedule: { maxRunsPerDay: 3 } },
    'title-summary': { schedule: { enabled: true }, reasoningLevel: 'high', retiredField: 'old' },
  };
  e.sqlite.run(`INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES ('agent.tasks',?,1,'historic')`, [JSON.stringify(stale)]);
  const path = '/api/settings/agent.tasks/repair';
  const malformed = await worker.fetch(await asOwnerPost(e.db, path, { value: stale }), e.all);
  expect(malformed.status).toBe(400);
  expect((e.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf='agent.tasks'`).get() as { value: string }).value).toBe(JSON.stringify(stale));
  const repaired = await worker.fetch(await asOwnerPost(e.db, path, {}), e.all);
  expect({ status: repaired.status, body: await json(repaired) }).toEqual({ status: 200, body: { applied: true } });
  const saved = e.sqlite.query(`SELECT value, updated_by FROM deployment_settings WHERE leaf='agent.tasks'`).get() as { value: string; updated_by: string };
  expect(JSON.parse(saved.value)).toEqual({ 'title-summary': { schedule: { enabled: true }, reasoningLevel: 'high' } });
  expect(saved.updated_by).toBe('mem_machine_1');
});

it('shows the configured, pending and effective idle close while a rebuild runs', async () => {
  const e = env();
  try {
    const idleClose = async () => ((await json(await worker.fetch(await asOwner(e.db, '/api/settings'), e.all))).leaves as Array<Record<string, unknown>>).find(row => row.leaf === 'agent.titling_idle_close_minutes')!;
    expect(await idleClose()).toMatchObject({ learningDeadlines: { configured: 120, pending: null, effective: 120, rebuilding: false } });
    expect(await json(await worker.fetch(await put(e.db, '/api/settings/agent.titling_idle_close_minutes', { value: 30 }), e.all))).toEqual({ applied: true });
    expect(await idleClose()).toMatchObject({ value: 30, learningDeadlines: { configured: 30, pending: 30, effective: 120, rebuilding: true } });
    await catchUpProjections(e.db, { budget: { calls: 120, wallMs: 60_000 } });
    expect(await idleClose()).toMatchObject({ learningDeadlines: { configured: 30, pending: null, effective: 30, rebuilding: false } });
  } finally { e.sqlite.close(); }
});

it.each(['revoked','demoted'] as const)('refuses a raw-window edit when its actor is %s at commit and preserves legacy policy',async fault=>{
  const f=sqliteEnv();
  try{
    f.sqlite.run("INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES('retention.transcripts','30',1,'historic')");
    const raced=changingAtStatement(f.db,'settings.put',()=>{
      f.sqlite.run(fault==='revoked'?"UPDATE members SET revoked_at=1 WHERE id='mem_machine_1'":"UPDATE members SET role='member' WHERE id='mem_machine_1'");
    });
    f.env.MYCO_DB=raced.store;
    const response=await worker.fetch(await put(f.db, '/api/settings/retention.raw_days',{value:90}),{...f.env,...OWNER_ENV});
    expect(response.status).toBe(403);
    expect(raced.landed()).toBe(true);
    expect(f.sqlite.query('SELECT leaf,value FROM deployment_settings').all()).toEqual([{leaf:'retention.transcripts',value:'30'}]);
    expect(f.sqlite.query('SELECT * FROM deployment_setting_resets').all()).toEqual([]);
  }finally{f.sqlite.close();}
});

it('refuses a fractional schedule cap on every retained task without storing it', async () => {
  const e = env();
  for (const task of RETAINED_TASKS) {
    const response = await worker.fetch(await put(e.db, '/api/settings/agent.tasks', {
      value: { [task]: { schedule: { maxRunsPerDay: 2.5 } } },
    }), e.all);
    expect({ task, status: response.status, body: await response.json() }).toEqual({
      task, status: 400, body: { applied: false, reason: 'invalid_value', leaf: 'agent.tasks',
        detail: task === 'title-summary' || TASK_SCHEDULE[task] != null
          ? `${task}.schedule.maxRunsPerDay: expected a whole number of 0 or more`
          : `${task}.schedule: field is not used by this task` },
    });
    expect(e.sqlite.query("SELECT value FROM deployment_settings WHERE leaf = 'agent.tasks'").get()).toBeNull();
  }
});

it('writes and reads the Project daily curation limit through admitted Settings', async () => {
  const e=env();
  const response=await worker.fetch(await put(e.db,'/api/settings/agent.spore_curation.daily_runs',{project_id:'proj_1',value:20}),e.all);
  expect(response.status).toBe(200);
  expect(await json(await worker.fetch(await asOwner(e.db,'/api/projects/proj_1/capabilities'),e.all))).toMatchObject({settings:{'agent.spore_curation.daily_runs':20}});
  expect(await json(await worker.fetch(await asOwner(e.db,'/api/projects/proj_2/capabilities'),e.all))).toMatchObject({settings:{'agent.spore_curation.daily_runs':5}});
});

it('refuses a write for a Project that does not exist and a Deployment reset that names a Project, changing no setting', async () => {
  const e = env();
  const daily = '/api/settings/agent.spore_curation.daily_runs', template = '/api/settings/instructions.template';
  for (const [path, body] of [[daily, { project_id: 'proj_1', value: 7 }], [template, { value: 'kept' }]] as const) expect((await worker.fetch(await put(e.db, path, body), e.all)).status).toBe(200);
  const stored = () => ['deployment_settings', 'project_settings'].map(table => e.sqlite.query(`SELECT leaf, value FROM ${table}`).all());
  const before = stored();
  expect((await worker.fetch(await put(e.db, daily, { project_id: 'absent', value: 3 }), e.all)).status).toBe(404);
  expect((await worker.fetch(await remove(e.db, `${template}?project_id=proj_1`), e.all)).status).toBe(400);
  expect((await worker.fetch(new Request(await remove(e.db, template), { body: '{"project_id":"proj_1"}' }), e.all)).status).toBe(400);
  expect(stored()).toEqual(before);
});
