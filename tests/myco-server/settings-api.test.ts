import { inviteExpiry } from '@myco-server-worker/core/jobs-run.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
/**
 * The Deployment Settings surface (#915 L4), through the deployed entry.
 *
 * Every write here goes through the one validated operation; these tests hold the
 * surface to never becoming a second way in, and to never answering with a value
 * a caller handed it to store.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';
import { asOwner, asOwnerPatch, asOwnerPost, OWNER_ENV } from './helpers/owner.js';
import { OUTCOME_TASKS } from '@myco-server-worker/core/task-catalogue.js';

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

describe('settings API', () => {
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

  it('refuses a member-tier leaf through the surface, not only in the core', async () => {
    const e = env();
    const res = await worker.fetch(await put(e.db, '/api/settings/capture.buffer_max_events', { value: 1 }), e.all);
    expect({ status: res.status, body: await res.json() })
      .toEqual({ status: 400, body: { applied: false, reason: 'not_deployment_tier', leaf: 'capture.buffer_max_events' } });
  });
});

describe('provider credentials through the surface', () => {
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
    expect(secrets.map((s) => s.name)).toEqual(['anthropic', 'codex', 'openai', 'openrouter', 'single-turn', 'typesafe']);
    expect(secrets.find((s) => s.name === 'openai')).toMatchObject({ configured: false, maskedValue: null });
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
});

describe('project capability admission through the surface', () => {
  it('switches one capability off, and leaves other Projects untouched', async () => {
    const e = env();
    expect(await json(await worker.fetch(await put(e.db, '/api/projects/proj_1/capabilities/cortex', { enabled: false }), e.all))).toEqual({ applied: true });
    expect(await json(await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/capabilities'), e.all)))
      .toEqual({ capabilities: { cortex: false, canopy: true, vault_evolution: true, spore_curation: false }, retiredCapabilities: {}, settings: { 'agent.spore_curation.daily_runs': 5 }, revisions: {}, capabilityRevisions: { cortex: 1 } });
    expect(await json(await worker.fetch(await asOwner(e.db, '/api/projects/proj_2/capabilities'), e.all)))
      .toMatchObject({ capabilities: { cortex: true } });
  });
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
