/** The rig the tests of who does Myco's work drive: a runner that has reported its agents, and an administrator who tests logins and saves the list. */
import { expect } from 'bun:test';
import { AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY, TEST_STEPS } from '@goondocks/myco-shared/agents-list';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { offeredHarness } from './offered-harness.js';
import { runnerRig, type Json } from './runner-rig.js';

const NEW = [NAMED_LOGIN_CAPABILITY, AGENT_TEST_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY];
export const CARRIES = [...new Set([...WORKER_CAPABILITIES, ...NEW])], OLDER = CARRIES.filter(capability => !NEW.includes(capability));
export const HOUR = 3_600_000;
export const OFFERS = [offeredHarness('claude-code'), offeredHarness('codex')];
export const KEY = 'sk-ant-api03-first-fixture-key', SECOND = 'sk-ant-api03-second-fixture-key', TOKEN = 'sk-ant-oat01-fixture-subscription-token';
export const NO_CREDIT = 'Your credit balance is too low to access the Anthropic API.';

/** A Deployment whose runner has reported Claude Code and Codex, both signed in on its machine. */
export async function rig(capabilities: readonly string[] = CARRIES) {
  const r = runnerRig();
  const runner = await r.register('mini');
  const claimWith = (offers: typeof OFFERS) => r.claim(runner.token, offers, capabilities);
  const claim = (token = runner.token, carries = capabilities) => r.claim(token, OFFERS, carries);
  await claim();
  const answer = async (method: string, path: string, body?: unknown, sub?: string) => { const res = await r.asked(method, path, body, sub); return { status: res.status, body: await res.json() as Json }; };
  const list = async () => (await answer('GET', '/api/agents')).body;
  const start = async (login: Json, agent = 'claude-code', over: Json = {}) => answer('POST', '/api/agents/tests', { agent, login, ...over });
  const report = (testId: string, body: Json, token = runner.token) => r.asRunner(token, `/worker/agent-tests/${testId}`, body);
  /** A login its runner has tried and found working, by the id of its test. */
  const tested = async (login: Json, agent = 'claude-code') => {
    const { body: { id } } = await start(login, agent, { runnerId: runner.runnerId });
    const { test } = await claim();
    expect(test.testId).toBe(id);
    expect(await report(id, { done: TEST_STEPS, state: 'worked' })).toMatchObject({ persisted: true });
    return id as string;
  };
  const save = async (entries: Json[] | null, over: Json = {}) => answer('PUT', '/api/agents', { revision: (await list()).revision, entries, ...over });
  /** Tested, saved and accepted where it is billed: the list in this order. */
  const listed = async (entries: Json[]) => {
    const first = await save(entries), saved = first.status === 200 ? first : await save(entries, { acceptBilled: first.body.logins.map((login: Json) => login.id) });
    expect(saved).toMatchObject({ status: 200 });
    return (await list()).entries as Json[];
  };
  const end = (run: Json, over: Json) => r.asRunner(runner.token, '/worker/end', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, ...over });
  return { ...r, runner, claim, claimWith, answer, list, start, report, tested, save, listed, end };
}
export const pasted = (value: string, name = 'Work key') => ({ kind: value.startsWith('sk-ant-oat') ? 'token' : 'api-key', name, value });
