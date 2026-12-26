/** Who does Myco's work, as an administrator, an agent tool and a runner meet it through the deployed routes. */
import { describe, expect, it } from 'bun:test';
import { DRAFT_LOGIN_MS, TEST_STEPS } from '@goondocks/myco-shared/agents-list';
import { expireLeases } from '@myco-server-worker/core/harness.js';
import { prepareRecoveredTenant } from '@myco-server-worker/core/recovered-tenant.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { readAgentLists } from '@myco-server-worker/db/agents/lists.js';
import { discardRecoveredCredentials } from '@myco-server-worker/db/settings/recovery-credentials.js';
import { HOUR, KEY, NO_CREDIT, OLDER, pasted, rig, SECOND, TOKEN } from './helpers/agents-rig.js';
import { offeredHarness } from './helpers/offered-harness.js';
import type { Json } from './helpers/runner-rig.js';
import { recoveryCredentialLines } from '@myco/server/recovery-secret-report.js';

describe('the list', () => {
  it('starts as each runner’s own sign-ins, and takes a tested login once its cost is accepted', async () => {
    const r = await rig();
    const before = await r.list();
    expect(before.entries.map((entry: Json) => entry.agent)).toEqual(['claude-code', 'codex']);
    const testId = await r.tested(pasted(KEY));
    const entries = [{ testId, agent: 'claude-code' }, ...before.entries.map(({ id, agent }: Json) => ({ id, agent }))];
    const refused = await r.save(entries);
    expect(refused).toMatchObject({ status: 409, body: { applied: false, reason: 'billed_login_not_accepted', logins: [{ name: 'Work key', runners: ['mini'] }] } });
    expect(await r.save(entries, { acceptBilled: [refused.body.logins[0].id] })).toEqual({ status: 200, body: { applied: true, revision: expect.any(Number) } });
    const after = await r.list();
    expect(after.entries.map((entry: Json) => entry.agent)).toEqual(['claude-code', 'claude-code', 'codex']);
    expect(after.logins.find((login: Json) => login.id === after.entries[0].loginId)).toMatchObject({ kind: 'api-key', name: 'Work key', pays: 'use', readable: true, usedBy: { entries: [after.entries[0].id] } });
    expect(after.runners[0].standings[0]).toMatchObject({ state: 'ready', problem: null });
    await r.queueTitling();
    expect((await r.claim()).run).toMatchObject({ harness: 'claude-code', credentialEnv: { ANTHROPIC_API_KEY: KEY }, login: { id: after.entries[0].loginId, kind: 'api-key' } });
  });

  it('refuses a save by name and changes nothing', async () => {
    const r = await rig();
    const { revision, entries } = await r.list();
    const own = entries.map(({ id, agent }: Json) => ({ id, agent }));
    const { body: waiting } = await r.start(pasted(KEY));
    const asked: [Json, number, string][] = [
      [{ entries: own }, 428, 'revision_required'],
      [{ revision: revision + 7, entries: own }, 409, 'conflict'],
      [{ revision, entries: [{ agent: 'claude-code', testId: waiting.id }] }, 409, 'test_not_passed'],
      [{ revision, entries: [{ agent: 'claude-code' }] }, 409, 'test_not_passed'],
      [{ revision, entries: [{ agent: 'claude-code', testId: 'at_gone' }] }, 409, 'test_expired'],
      [{ revision, entries: [{ agent: 'codex', testId: waiting.id }] }, 400, 'login_not_for_agent'],
    ];
    for (const [body, status, reason] of asked) expect(await r.answer('PUT', '/api/agents', body)).toMatchObject({ status, body: { applied: false, reason, detail: expect.any(String) } });
    expect(await r.list()).toMatchObject({ revision, entries });
  });

  it('brings a removed entry back with its login for 15 minutes, and never after', async () => {
    const r = await rig();
    const [key, own] = await r.listed([{ testId: await r.tested(pasted(KEY)), agent: 'claude-code' }, { id: 'we_own_claude-code', agent: 'claude-code' }]);
    const both = [key!, own!].map(({ id, agent }) => ({ id, agent }));
    for (const [wait, status] of [[DRAFT_LOGIN_MS - 60_000, 200], [DRAFT_LOGIN_MS + 1, 409]] as const) {
      await r.listed([both[1]!]);
      expect((await r.list()).logins.map((login: Json) => login.id)).not.toContain(key!.loginId);
      r.at(r.now() + wait);
      await expireLeases(r.e.serverEnv, r.now());
      await r.claim();
      expect((await r.save(both, { acceptBilled: [key!.loginId] })).status).toBe(status);
    }
    expect(r.e.sqlite.query("SELECT COUNT(*) AS kept FROM deployment_secrets WHERE name LIKE 'login:%'").get()).toEqual({ kept: 0 });
  });

  it('keeps a key that left the list for as long as other work uses it', async () => {
    const r = await rig();
    const stored = async () => ((await r.answer('GET', '/api/secrets')).body.secrets as Json[]).find(secret => secret.name === 'openai')!.configured;
    const store = () => r.answer('PUT', '/api/secrets/openai', { value: 'sk-proj-fixture-openai-key' });
    for (const [provider, again, kept] of [[null, false, false], ['openai', false, true], [null, true, true]] as const) {
      expect((await store()).status).toBe(200);
      await r.listed([{ testId: await r.tested({ id: 'lg_openai' }, 'codex'), agent: 'codex' }]);
      await r.listed([]);
      // Tested once more after it left, which gives it a draft's time and no more.
      await r.tested({ id: 'lg_openai' }, 'codex');
      if (again) expect((await store()).status).toBe(200);
      expect(await settingsWriter(r.e.db, { target: 'bun' }).chooseQuickJobs({ provider }, 'mem_m', r.now())).toMatchObject({ applied: true });
      r.at(r.now() + DRAFT_LOGIN_MS + 1);
      await expireLeases(r.e.serverEnv, r.now());
      expect(await stored()).toBe(kept);
      await r.claim();
    }
  });

  it('asks for its logins again on a server a backup is restored to without its key', async () => {
    const r = await rig();
    await r.listed([{ testId: await r.tested(pasted(KEY)), agent: 'claude-code' }]);
    await r.tested(pasted(TOKEN, 'Never saved'));
    // A value held for a running job is nobody's to give again.
    r.e.sqlite.run("INSERT INTO deployment_secrets(name,ciphertext,iv,key_version,updated_at,updated_by) SELECT 'held:'||iv||':'||name,ciphertext,iv,key_version,updated_at,updated_by FROM deployment_secrets LIMIT 1");
    const left = recoveryCredentialLines(await discardRecoveredCredentials(r.e.db));
    expect(left.join()).not.toContain('Unused stored credential');
    expect(left).toContain('  Work key: Settings → Agents');
    expect(left).toContain('  Never saved: no re-entry is needed.');
    await prepareRecoveredTenant(r.e.db, 'fork', r.now());
    const { entries, logins } = await r.list();
    expect(entries).toHaveLength(1);
    expect(logins).toMatchObject([{ id: entries[0].loginId, name: 'Login to choose again', readable: false, lastWorkedAt: null }]);
    expect((await readAgentLists(r.e.db, r.now())).proofs).toEqual([]);
  });

  it('gives one runner a list of its own, where empty means no agent work', async () => {
    const r = await rig();
    expect((await r.save([], { runnerId: r.runner.runnerId })).status).toBe(200);
    await r.queueTitling();
    expect(await r.claim()).toMatchObject({ claimed: false, reason: 'no_harness' });
    expect((await r.save(null, { runnerId: r.runner.runnerId })).status).toBe(200);
    expect(await r.claim()).toMatchObject({ claimed: true });
  });

  it('is an administrator’s alone, and a member’s runners say nothing of logins', async () => {
    const r = await rig();
    r.e.sqlite.run("UPDATE members SET role='member',github_id='770001' WHERE id='mem_m'");
    for (const [method, path, body] of [['GET', '/api/agents'], ['PUT', '/api/agents', { revision: 0, entries: [] }], ['POST', '/api/agents/tests', { agent: 'codex', login: { id: 'lg_own_codex' } }], ['GET', '/api/agents/tests/at_x'], ['DELETE', '/api/agents/tests/at_x']] as const)
      expect((await r.answer(method, path, body, '770001')).status).toBe(403);
  });
});

describe('a test of a login', () => {
  it('goes ahead of waiting work to the runner asked, which alone reports it, and shows its value to nobody else', async () => {
    const r = await rig(), other = await r.register('other');
    await r.claim(other.token);
    await r.queueTitling();
    const started = await r.start(pasted(KEY), 'claude-code', { runnerId: r.runner.runnerId });
    expect(started).toMatchObject({ status: 200, body: { state: 'waiting', done: [], runnerName: 'mini', problem: null } });
    const { id, loginId } = started.body;
    const claimed = await r.claim();
    expect(claimed).toMatchObject({ claimed: true, test: { testId: id, agent: 'claude-code', login: { id: loginId, kind: 'api-key' }, signIn: false }, credentialEnv: { ANTHROPIC_API_KEY: KEY } });
    expect(claimed.run).toBeUndefined();
    expect(await r.report(id, { done: ['agent'], state: 'running' }, other.token)).toMatchObject({ held: false });
    expect(await r.report(id, { done: ['agent'], state: 'running' })).toMatchObject({ held: true });
    expect((await r.answer('GET', `/api/agents/tests/${id}`)).body).toMatchObject({ state: 'running', done: ['agent'] });
    await r.report(id, { done: ['agent', 'login'], state: 'failed', problem: `the agent printed ${KEY}` });
    const failed = await r.answer('GET', `/api/agents/tests/${id}`);
    expect(failed.body).toMatchObject({ state: 'failed', problem: { agent: 'claude-code', words: expect.any(String) } });
    for (const told of [started, failed, await r.list()]) expect(JSON.stringify(told)).not.toContain(KEY);
    // What a test costs counts against the budget, and nothing of it is kept in a Project.
    expect(r.e.sqlite.query('SELECT (SELECT SUM(cost_usd)>0 FROM agent_tests) AS costs,(SELECT COUNT(*) FROM agent_run_attempts) AS attempts').get()).toEqual({ costs: 1, attempts: 0 });
  });

  it('keeps its runner in contact, and open to another test, for as long as it reports', async () => {
    const r = await rig();
    const { body: { id } } = await r.start(pasted(KEY));
    expect((await r.claim()).test.testId).toBe(id);
    for (let minute = 0; minute < 3; minute += 1) {
      r.at(r.now() + 60_000);
      expect(await r.report(id, { done: ['agent'], state: 'running' })).toMatchObject({ held: true });
    }
    expect((await r.list()).runners).toMatchObject([{ name: 'mini', connected: true, standings: [{ problem: null }, { problem: null }] }]);
    expect(await r.start({ id: 'lg_own_codex' }, 'codex')).toMatchObject({ status: 200, body: { state: 'waiting' } });
    await r.report(id, { done: TEST_STEPS, state: 'worked' });
    const { test } = await r.claim();
    expect(test).toMatchObject({ agent: 'codex', login: { id: 'lg_own_codex', kind: 'machine-sign-in' } });
    await r.report(test.testId, { done: TEST_STEPS, state: 'worked' });
    expect((await r.list()).runners[0].standings).toMatchObject([{ state: 'untested' }, { state: 'ready' }]);
  });

  it('ends at once when the person who asked for it leaves it, and its runner is told', async () => {
    const r = await rig();
    const { body: { id } } = await r.start({ kind: 'runner-sign-in', name: 'Myco’s Codex' }, 'codex');
    expect((await r.claim()).test.testId).toBe(id);
    await r.report(id, { done: ['agent'], state: 'running', approve: { url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', endsAt: r.now() + 60_000 } });
    expect(await r.answer('DELETE', `/api/agents/tests/${id}`)).toMatchObject({ status: 200, body: { state: 'failed', approve: null, problem: { reason: 'test_failed:codex:cancelled' } } });
    // Nobody approved the sign-in, so no model was asked and the day's budget is not touched.
    expect(r.e.sqlite.query('SELECT cost_usd FROM agent_tests WHERE id=?').get(id)).toEqual({ cost_usd: 0 });
    expect(await r.report(id, { done: ['agent'], state: 'running' })).toMatchObject({ held: false });
    // One that has ended stays as it ended.
    const worked = await r.tested(pasted(KEY));
    expect((await r.answer('DELETE', `/api/agents/tests/${worked}`)).body).toMatchObject({ state: 'worked' });
    expect((await r.answer('DELETE', '/api/agents/tests/at_none')).status).toBe(404);
  });

  it('says a runner that did other work until the test lapsed was busy, and one that went away did not answer', async () => {
    for (const [busy, words] of [[true, 'mini was busy with other work and did not get to this test in time. Test again.'], [false, 'mini did not finish the test in time. Check that it is running, then test again.']] as const) {
      const r = await rig();
      const { body: { id: signingIn } } = await r.start({ kind: 'runner-sign-in', name: 'My ChatGPT' }, 'codex');
      expect((await r.claim()).test.testId).toBe(signingIn);
      const { body: { id } } = await r.start(pasted(KEY));
      for (let minute = 1; minute <= 15; minute += 1) {
        r.at(r.now() + 60_000);
        if (busy && minute < 15) expect(await r.report(signingIn, { done: ['agent'], state: 'running' })).toMatchObject({ held: true });
      }
      const asked = async () => (await r.answer('GET', `/api/agents/tests/${id}`)).body;
      const read = await asked();
      expect([read.state, read.problem.words]).toEqual(['failed', words]);
      await expireLeases(r.e.serverEnv, r.now());
      expect((await asked()).problem).toEqual(read.problem);
    }
  });

  it('keeps a pasted value as a draft no work can use, and deletes it when it is not saved in time', async () => {
    const r = await rig();
    const testId = await r.tested(pasted(TOKEN, 'My plan'));
    await r.queueTitling();
    expect((await r.claim()).run.credentialEnv).toEqual({});
    expect((await r.list()).logins.map((login: Json) => login.name)).not.toContain('My plan');
    r.at(r.now() + 2 * DRAFT_LOGIN_MS);
    expect((await r.save([{ testId, agent: 'claude-code' }])).body).toMatchObject({ reason: 'test_expired' });
    await expireLeases(r.e.serverEnv, r.now());
    expect(r.e.sqlite.query('SELECT COUNT(*) AS kept FROM deployment_secrets').get()).toEqual({ kept: 0 });
  });

  it('refuses a login its agent can’t use and a runner that can’t test', async () => {
    const r = await rig(OLDER);
    expect(await r.start(pasted(KEY))).toMatchObject({ status: 409, body: { reason: 'no_runner', detail: expect.stringContaining('Update this runner') } });
    const able = await rig();
    expect(await able.start(pasted(TOKEN), 'codex')).toMatchObject({ status: 400, body: { reason: 'login_not_for_agent' } });
    expect(await able.start({ kind: 'api-key', name: 'Mislabelled', value: TOKEN })).toMatchObject({ status: 400, body: { reason: 'login_not_for_agent' } });
    // A test Myco itself could not run is not said to be the agent's fault.
    const { body: { id } } = await able.start({ kind: 'machine-sign-in', name: 'Own' });
    await able.claim();
    await able.report(id, { done: ['agent'], state: 'failed', problem: 'the worker failed while driving the run (worker_error)' });
    expect((await able.answer('GET', `/api/agents/tests/${id}`)).body.problem.words).toStartWith('Myco on mini could not run the test of Claude Code.');
    for (const { e } of [r, able]) expect(e.sqlite.query('SELECT COUNT(*) AS kept FROM deployment_secrets').get()).toEqual({ kept: 0 });
  });
});

it('moves a job from a login that ended to the next entry and back once it is replaced', async () => {
  const r = await rig();
  r.env.platform = { ...r.env.platform, name: 'bun' };
  const [key, own] = await r.listed([{ testId: await r.tested(pasted(KEY)), agent: 'claude-code' }, { id: 'we_own_claude-code', agent: 'claude-code' }]);
  await r.queueTitling();
  const first = (await r.claim()).run;
  expect(first.credentialEnv).toEqual({ ANTHROPIC_API_KEY: KEY });
  expect(await r.end(first, { status: 'failed', error: 'the harness stopped: error (invalid_key)' })).toMatchObject({ ended: true });

  // The same job goes on at once, on the machine's sign-in, and everyone who asks is told why.
  r.at(r.now() + 1);
  const second = (await r.claim()).run;
  expect(second).toMatchObject({ harness: 'claude-code', credentialEnv: {}, login: { id: own!.loginId, kind: 'machine-sign-in' } });
  const run = (await r.get(`/api/projects/proj_1/runs/${second.id}`)).run;
  expect(run.payment).toMatchObject({ payer: 'own', movedFrom: 'login_failed:claude-code:api-key:invalid_key' });
  const moved = await r.list();
  expect(moved.notices).toMatchObject([{ kind: 'moved', entryId: key!.id, toEntryId: own!.id }]);
  expect(moved.runners[0].standings[0]).toMatchObject({ entryId: key!.id, state: 'cannot', problem: { reason: 'login_failed:claude-code:api-key:invalid_key' }, takes: [] });
  await r.end(second, { status: 'failed', error: 'stopped' });

  await r.listed([{ id: key!.id, testId: await r.tested(pasted(SECOND, 'New key')), agent: 'claude-code' }, { id: own!.id, agent: 'claude-code' }]);
  await r.queueTitling();
  expect((await r.claim()).run.credentialEnv).toEqual({ ANTHROPIC_API_KEY: SECOND });
  expect((await r.list()).runners[0].standings[0]).toMatchObject({ entryId: expect.not.stringMatching(key!.id), state: 'ready' });
});

it('tries a refused model again only once the agent there is another version, not while its version is unread', async () => {
  const r = await rig();
  await r.listed([{ testId: await r.tested(pasted(KEY)), agent: 'claude-code' }, { id: 'we_own_claude-code', agent: 'claude-code' }]);
  /** The kind of login the runner's next job is given, where the job then ends with this error. */
  const given = async (version: string | undefined, error: string) => {
    const { run } = await r.claimWith([{ ...offeredHarness('claude-code'), ...(version === undefined ? {} : { version }) }, offeredHarness('codex')]);
    await r.end(run, { status: 'failed', error });
    return run.login.kind;
  };
  await r.queueTitling();
  expect([await given('2.1.0', 'the harness stopped: error (model_refused)'), await given('2.1.0', 'stopped')]).toEqual(['api-key', 'machine-sign-in']);
  await r.queueTitling();
  expect(await given(undefined, 'stopped')).toBe('machine-sign-in');
  await r.queueTitling();
  expect(await given('2.2.0', 'stopped')).toBe('api-key');
});

it('tries each entry once for a job, and goes back only when a recheck has found one working', async () => {
  const r = await rig();
  await r.listed([{ testId: await r.tested(pasted(KEY)), agent: 'claude-code' }, { id: 'we_own_claude-code', agent: 'claude-code' }]);
  await r.queueTitling();
  for (const error of [NO_CREDIT, 'the harness stopped: error (login_missing)']) await r.end((await r.claim()).run, { status: 'failed', error });
  expect(await r.claim()).toMatchObject({ claimed: false, reason: 'no_harness' });
  expect((await r.list()).notices).toMatchObject([{ kind: 'stopped' }]);
  r.at(r.now() + HOUR + 1);
  const { test } = await r.claim();
  expect(test).toMatchObject({ login: { kind: 'api-key' } });
  await r.report(test.testId, { done: TEST_STEPS, state: 'worked' });
  expect((await r.claim()).run).toMatchObject({ credentialEnv: { ANTHROPIC_API_KEY: KEY } });
});

it('registers an older runner, and offers it what its claim can be handed and says to update it for the rest', async () => {
  const r = await rig();
  // The command before the one list sent its choices of sign-in with the registration.
  expect(await r.register('older', { credentialChoices: { 'claude-code': 'stored-first' } })).toMatchObject({ runnerId: expect.any(String) });
  const { body: { id } } = await r.start({ kind: 'runner-sign-in', name: 'Myco’s Codex' }, 'codex');
  expect((await r.claim()).test).toMatchObject({ testId: id, signIn: true });
  await r.report(id, { done: TEST_STEPS, state: 'worked' });
  await r.listed([{ testId: id, agent: 'codex' }, { testId: await r.tested(pasted(KEY)), agent: 'claude-code' }]);
  expect(await r.list()).toMatchObject({ logins: [{ kind: 'runner-sign-in', pays: 'unknown' }, { kind: 'api-key', pays: 'use' }], cannotDo: { 'claude-code': [], codex: ['curate-spores', 'curate-plans'] } });
  await r.queueTitling();
  const run = (await r.claim(r.runner.token, OLDER)).run;
  expect(run).toMatchObject({ harness: 'claude-code', credentialEnv: { ANTHROPIC_API_KEY: KEY } });
  expect(run.login).toBeUndefined();
  expect((await r.list()).runners[0].standings[0]).toMatchObject({ state: 'cannot', problem: { words: expect.stringContaining('Update this runner') } });
});
