import { setAgents, type Listed } from './helpers/agents-list.js';
import { connectRepository, githubFixture, UNSIGNED_APP, withApp } from './helpers/github-app.js';
import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
/** `GET /api/tasks/start`: what starting a task by hand would do right now, in one Project the reader may see. */
import { reportRunnerContact, runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { afterEach, describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { claimNextRun } from '@myco-server-worker/core/harness.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { credentialUnavailable } from '@goondocks/myco-shared/run-holds';
import type { TaskStartPreview } from '@myco-server-worker/read/task-start.js';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

type Answer = TaskStartPreview & { allowance: { perDay: number; spent: boolean } | null };

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function rig(listed: readonly Listed[] = [], settings: Record<string, unknown> = {}) {
  const f = sqliteEnv({ workerLogin: true });
  cleanups.push(() => f.sqlite.close());
  seedMemberRoleAccount(f.sqlite);
  turnOnGatedCapabilities(f.sqlite);
  for (const [leaf, value] of Object.entries(settings)) {
    f.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'test')`).run(leaf, JSON.stringify(value));
  }
  if (listed.length > 0) await setAgents(f.db, listed, Date.now());
  await connectRepository(withApp(f.serverEnv, githubFixture()), 'proj_1', { actor: 'test' });
  const env = { ...f.env, ...OWNER_ENV, ...UNSIGNED_APP };
  const send = async (method: string, path: string, sub?: string, body?: unknown) => {
    const response = await worker.fetch(new Request(`https://s${path}`, {
      method,
      headers: { cookie: await ownerCookie(f.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const preview = async (task: string, sub?: string, project = 'proj_1') => {
    const answer = await send('GET', `/api/tasks/start?${new URLSearchParams({ project, task })}`, sub);
    expect(answer.status).toBe(200);
    return answer.body as unknown as Answer;
  };
  await ensureMember(f.db, 'mem_worker', 0, 'admin', 'worker');
  const token = await runnerCredential(f.db, 'fixture', Date.now());
  const second = await runnerCredential(f.db, 'fixture-2', Date.now());
  /** A worker heard from now, offering `harnesses` and reporting `capabilities`. */
  const heard = (harnesses: string[], capabilities: string[] = [...capabilitiesRequiredBy('vault-seed')], credential = token) => reportRunnerContact(f.db, {
    credentialId: credential.tokenId, machineId: credential === token ? 'fixture' : 'fixture-2', offers: harnesses.map(offeredHarness), capabilities, reason: 'no_work', now: Date.now(),
  });
  const claim = (harnesses: string[], capabilities: string[] = [...capabilitiesRequiredBy('vault-seed')]) => claimNextRun(f.serverEnv, { principal: runnerWorker(token.tokenId, 'fixture'), harnesses: harnesses.map(offeredHarness), capabilities, now: Date.now() });
  return { f, env, send, preview, heard, claim, token, second };
}

describe('previewing a task started by hand', () => {
  it('holds an unreadable stored login without exposing a credential or failing the preview', async () => {
    const r = await rig([{ agent: 'codex', slot: 'codex', models: { default: 'gpt-6-sol' } }]);
    await r.heard(['codex']);
    expect(await r.preview('vault-seed')).toMatchObject({ executions: [], heldBy: credentialUnavailable('codex') });
    r.f.sqlite.query(`INSERT INTO deployment_secrets (name, ciphertext, iv, key_version, updated_at, updated_by) VALUES ('codex', 'not-a-ciphertext', 'not-an-iv', 1, 1, 'test')`).run();
    const broken = { ...r.env, SECRET_WRAP_KEY: { get: async () => { throw new Error('the wrapping key is unavailable'); } } };
    const response = await worker.fetch(new Request(`https://s/api/tasks/start?${new URLSearchParams({ project: 'proj_1', task: 'vault-seed' })}`, {
      headers: { cookie: await ownerCookie(r.f.db, Date.now()), 'cf-connecting-ip': '1.2.3.4' },
    }), broken);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ heldBy: credentialUnavailable('codex'), executions: [], fleetWait: { reason: 'credential_unavailable' } });
  });

  it('reads a member’s own day of runs of the task as the dispatch counts it', async () => {
    const r = await rig([], { 'agent.tasks': { 'canopy-map': { schedule: { memberRunsPerDay: 1 } }, 'title-summary': { schedule: { memberRunsPerDay: 0 } } } });
    expect((await r.preview('canopy-map', MEMBER_SUB)).allowance).toEqual({ perDay: 1, spent: false });
    expect((await r.send('POST', '/api/harness/dispatch', MEMBER_SUB, { projectId: 'proj_1', task: 'canopy-map' })).status).toBe(200);
    expect((await r.preview('canopy-map', MEMBER_SUB)).allowance).toEqual({ perDay: 1, spent: true });
    expect(await r.send('POST', '/api/harness/dispatch', MEMBER_SUB, { projectId: 'proj_1', task: 'canopy-map' })).toMatchObject({ status: 429, body: { perDay: 1 } });
    expect((await r.preview('vault-seed', MEMBER_SUB)).allowance).toEqual({ perDay: 4, spent: false });
    expect((await r.preview('canopy-map')).allowance).toBeNull();
  });

  it('answers only for one readable project and a task started by hand', async () => {
    const r = await rig();
    for (const [path, status] of [
      ['/api/tasks/start?task=vault-seed', 400],
      ['/api/tasks/start?project=proj_1', 400],
      ['/api/tasks/start?project=proj_1&project=proj_2&task=vault-seed', 400],
      ['/api/tasks/start?project=proj_1&task=title-summary', 400],
      ['/api/tasks/start?project=proj_1&task=embedding-reconcile', 400],
      ['/api/tasks/start?project=proj_1&task=not-a-task', 400],
      ['/api/tasks/start?project=missing&task=vault-seed', 404],
    ] as const) expect({ path, status: (await r.send('GET', path, MEMBER_SUB)).status }).toEqual({ path, status });
    expect(r.f.sqlite.query(`SELECT COUNT(*) AS n FROM agent_runs`).get()).toEqual({ n: 0 });
  });
});
