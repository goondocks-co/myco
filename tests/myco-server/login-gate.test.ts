/** What a login may be handed to, how long it is kept, and what shows it works again, through the routes a runner and an administrator use. */
import { expect, it } from 'bun:test';
import { DRAFT_LOGIN_MS, TEST_STEPS } from '@goondocks/myco-shared/agents-list';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { expireLeases } from '@myco-server-worker/core/harness.js';
import { HOUR, KEY, NO_CREDIT, OFFERS, pasted, rig } from './helpers/agents-rig.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import type { Json } from './helpers/runner-rig.js';
import { sweepChange } from './helpers/store-faults.js';

const MINUTE = 60_000;
const OPENAI = 'sk-proj-fixture-openai-key-that-was-tested', REPLACED = 'sk-proj-fixture-openai-key-that-came-after';
const LOST = 'the harness stopped: error (login_missing)';
type Rig = Awaited<ReturnType<typeof rig>>;

const storeKey = (r: Rig, value = OPENAI) => r.answer('PUT', '/api/secrets/openai', { value });
const deleteKey = (r: Rig) => r.answer('DELETE', '/api/secrets/openai');
const testKey = async (r: Rig): Promise<string> => (await r.start({ id: 'lg_openai' }, 'codex')).body.id;
const testOf = async (r: Rig, id: string): Promise<Json> => (await r.answer('GET', `/api/agents/tests/${id}`)).body;
/** `request` answered over `store`; whatever lands inside it goes to the Deployment's own store. */
async function over<T>(r: Rig, store: RelationalStore, request: () => Promise<T>): Promise<T> {
  r.env.db = store;
  try { return await request(); } finally { r.env.db = r.e.db; }
}
const landing = <T>(r: Rig, change: () => Promise<T>) => () => { r.env.db = r.e.db; return change(); };

it('hands a test its login only while its runner takes work and the login is the one it opened', async () => {
  const r = await rig();
  const control = (action: string) => r.answer('POST', `/api/runners/${r.runner.runnerId}/${action}`, {});
  await storeKey(r);
  for (const { change, left, undo } of [
    { change: () => control('pause'), left: 'waiting', undo: async (id: string) => { await control('resume'); return id; } },
    { change: () => storeKey(r, REPLACED), left: 'failed', undo: async () => { await storeKey(r); return testKey(r); } },
  ]) {
    let id = await testKey(r);
    await sweepChange(r.e.db, {
      request: store => over(r, store, () => r.claim()), change: landing(r, change), stored: async () => (await testOf(r, id)).state === 'running',
      check: async (claimed: Json, { afterStored, landed }) => {
        const taken = afterStored || !landed;
        expect({ given: claimed.test?.testId, value: claimed.credentialEnv, state: (await testOf(r, id)).state }).toEqual(taken
          ? { given: id, value: { OPENAI_API_KEY: OPENAI }, state: 'running' } : { given: undefined, value: undefined, state: left });
      },
      undo: async () => { id = await undo(id); },
    });
    await r.report(id, { done: ['agent'], state: 'failed' });
    await control('resume');
    await storeKey(r);
  }
  // A login taken off the list before its test began is handed to nobody.
  await r.listed([{ testId: await r.tested({ id: 'lg_openai' }, 'codex'), agent: 'codex' }]);
  const late = await testKey(r);
  await r.listed([]);
  expect((await r.claim()).test).toBeUndefined();
  expect(await testOf(r, late)).toMatchObject({ state: 'failed', problem: { agent: 'codex' } });
});

it('keeps a login while a test of it or a job on it runs, and a new one for the full time from when its test passed', async () => {
  const r = await rig();
  const held = () => (r.e.sqlite.query("SELECT COUNT(*) AS held FROM deployment_secrets WHERE name LIKE 'login:%'").get() as { held: number }).held;
  const pass = async (minutes: number, each: () => Promise<unknown> = async () => {}) => {
    for (let minute = 0; minute < minutes; minute += 1) { r.at(r.now() + MINUTE); await each(); await expireLeases(r.e.serverEnv, r.now()); }
  };
  const { body: { id: testId } } = await r.start(pasted(KEY));
  await pass(14);
  expect((await r.claim()).test.testId).toBe(testId);
  await pass(3, () => r.report(testId, { done: ['agent'], state: 'running' }));
  await r.report(testId, { done: TEST_STEPS, state: 'worked' });
  await pass(14);
  await r.listed([{ testId, agent: 'claude-code' }]);

  await r.queueTitling();
  const { run } = await r.claim();
  expect(run.credentialEnv).toEqual({ ANTHROPIC_API_KEY: KEY });
  // A long job goes on for longer than a removed login can be brought back.
  r.e.sqlite.run("UPDATE agent_runs SET run_context=json_set(COALESCE(run_context,'{}'),'$.timeoutSeconds',3600) WHERE id=?", [run.id]);
  await r.listed([]);
  const lease = { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId };
  await pass(17, async () => expect(await r.asRunner(r.runner.token, '/worker/lease', lease)).toMatchObject({ held: true }));
  expect(held()).toBe(1);
  await r.end(run, { status: 'failed', error: 'stopped' });
  await pass(1);
  expect(held()).toBe(0);
});

for (const [change, leave] of [['deleted', deleteKey], ['replaced', (r: Rig) => storeKey(r, REPLACED)]] as const) it(`masks what a job reports with the key it was handed, once that key is ${change}, until the job ends`, async () => {
  const r = await rig(), handed = 'plain-words-this-provider-calls-a-key', value = { OPENAI_API_KEY: handed };
  const kept = () => (r.e.sqlite.query('SELECT COUNT(*) AS kept FROM deployment_secrets').get() as { kept: number }).kept - Number(change === 'replaced');
  await storeKey(r, handed);
  await r.listed([{ testId: await r.tested({ id: 'lg_openai' }, 'codex'), agent: 'codex' }]);
  for (let job = 0; job < 2; job += 1) await r.queueTitling();
  const { run } = await r.claimWith([OFFERS[1]!]);
  expect(run.credentialEnv).toEqual(value);
  await r.listed([]);
  expect(await leave(r)).toMatchObject({ status: 200 });
  await expireLeases(r.e.serverEnv, r.now());
  expect((await r.claimWith([OFFERS[1]!])).run?.credentialEnv).not.toEqual(value);
  await r.asRunner(run.runToken, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run', arguments: { op: 'report', project: 'proj_1', action: 'summary', summary: `it ran on ${handed}`, details: handed, audit: RUN_AUDIT } } });
  const said = JSON.stringify(r.e.sqlite.query('SELECT summary,details FROM agent_reports WHERE run_id=?').all(run.id));
  expect([said.includes('it ran on'), said.includes(handed), kept()]).toEqual([true, false, 1]);
  await r.end(run, { status: 'failed', error: 'stopped' });
  await expireLeases(r.e.serverEnv, r.now());
  expect(kept()).toBe(0);
});

it('lets a waiting job go on once a test finds the machine’s sign-in working, where nobody has saved a list', async () => {
  const r = await rig();
  await r.queueTitling();
  for (let agent = 0; agent < 2; agent += 1) await r.end((await r.claim()).run, { status: 'failed', error: LOST });
  expect(await r.claim()).toMatchObject({ claimed: false, reason: 'no_harness' });
  r.at(r.now() + HOUR + 1);
  const { test } = await r.claim();
  expect(test.login.kind).toBe('machine-sign-in');
  await r.report(test.testId, { done: TEST_STEPS, state: 'worked' });
  expect((await r.claim()).run).toMatchObject({ harness: test.agent, login: { id: test.login.id } });
});

it('clears a shared login’s failure for every runner once anything taken after it works, whoever else is testing', async () => {
  const r = await rig(), other = await r.register('other');
  await r.claim(other.token);
  await r.listed([{ testId: await r.tested(pasted(KEY)), agent: 'claude-code' }]);
  await r.queueTitling();
  await r.queueTitling();
  const failing = (await r.claim()).run, before = (await r.claim(other.token)).run;
  r.at(r.now() + 1_000);
  await r.end(failing, { status: 'failed', error: NO_CREDIT });
  r.at(r.now() + 1_000);
  await r.asRunner(other.token, '/worker/end', { projectId: 'proj_1', runId: before.id, attemptId: before.attemptId, status: 'completed' });
  // Work taken before the failure says nothing about the login now.
  expect(await r.claim()).toMatchObject({ claimed: false, reason: 'no_harness' });

  r.at(r.now() + HOUR + 1);
  const recheck = (await r.claim(other.token)).test;
  expect(await r.claim()).toMatchObject({ claimed: false, reason: 'no_harness' });
  const { entries } = await r.list();
  const own = await r.start({ id: entries[0].loginId }, 'claude-code', { runnerId: r.runner.runnerId });
  expect(own).toMatchObject({ status: 200, body: { state: 'waiting' } });
  expect((await r.claim()).test.testId).toBe(own.body.id);
  await r.report(recheck.testId, { done: TEST_STEPS, state: 'worked' }, other.token);
  expect((await r.claim()).run).toMatchObject({ credentialEnv: { ANTHROPIC_API_KEY: KEY } });
});

it('never leaves a key on the list that was deleted or replaced as it was saved', async () => {
  const r = await rig();
  const ready = async () => {
    await r.listed([]);
    await storeKey(r);
    const entries = [{ testId: await r.tested({ id: 'lg_openai' }, 'codex'), agent: 'codex' }];
    const { revision } = await r.list();
    return () => r.answer('PUT', '/api/agents', { revision, entries, acceptBilled: ['lg_openai'] });
  };
  const listed = async () => (await r.list()).entries.length === 1;
  for (const change of [() => deleteKey(r), () => storeKey(r, REPLACED)]) {
    for (const savesFirst of [true, false]) {
      let save = await ready(), inner: { status: number } | null = null;
      const [request, inside] = savesFirst ? [() => save(), change] : [change, () => save()];
      const stored = () => savesFirst ? listed() : changed(r);
      await sweepChange(r.e.db, {
        request: store => over(r, store, request), change: landing(r, async () => { inner = await inside(); }), stored,
        check: async (outer, { landed }) => {
          expect(landed).toBe(inner !== null);
          if (inner === null) { expect(outer.status).toBe(200); return; }
          expect({ outer: outer.status === 200, inner: inner.status === 200, listed: await listed() }).toEqual(
            { outer: inner.status !== 200, inner: outer.status !== 200, listed: (savesFirst ? outer : inner).status === 200 });
        },
        undo: async () => { inner = null; save = await ready(); },
      });
    }
  }
});

/** Whether the stored key is no longer the one that was tested. */
async function changed(r: Rig): Promise<boolean> {
  const key = ((await r.answer('GET', '/api/secrets')).body.secrets as Json[]).find(secret => secret.name === 'openai')!;
  return !key.configured || key.maskedValue.endsWith(REPLACED.slice(-4));
}
