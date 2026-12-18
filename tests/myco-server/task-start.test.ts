import { connectRepository, githubFixture, UNSIGNED_APP, withApp } from './helpers/github-app.js';
import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
/**
 * `GET /api/tasks/start`: what starting a task by hand in one Project would do
 * right now. The agent, model and effort it names are the ones a claim then
 * runs the task under; while no worker could take it, it names the holder a
 * queued run waits under; and a member reads their own day of runs of it as
 * the dispatch counts it.
 */
import { reportRunnerContact, runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { afterEach, describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { claimNextRun } from '@myco-server-worker/core/harness.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { RETAINED_TASKS } from '@myco-server-worker/core/task-catalogue.js';
import { completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';
import type { TaskStartPreview } from '@myco-server-worker/read/task-start.js';
import { REPOSITORY_CHECKOUT_CAPABILITY } from '@goondocks/myco-shared/repository';
import { credentialUnavailable, noModelForTier, profileUnsupported } from '@goondocks/myco-shared/run-holds';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { MEMBER_PRINCIPAL, MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

type Answer = TaskStartPreview & { allowance: { perDay: number; used: number; resetsAt: number | null } | null };

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function rig(settings: Record<string, unknown> = {}) {
  const f = sqliteEnv({ workerLogin: true });
  cleanups.push(() => f.sqlite.close());
  seedMemberRoleAccount(f.sqlite);
  turnOnGatedCapabilities(f.sqlite);
  for (const [leaf, value] of Object.entries(settings)) {
    f.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'test')`).run(leaf, JSON.stringify(value));
  }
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

describe('checking whether agent work could start now', () => {
  it('names the machine and agent that would take learning from sessions, or what holds it, to an admin only, and starts nothing', async () => {
    const r = await rig({ 'worker.harness': 'claude-code' });
    await completeBudgetMigration(r.f.db, Date.now());
    expect(await r.send('GET', '/api/runners/check')).toMatchObject({ status: 200, body: { task: 'extract-curate', reason: 'no_runner', takers: [] } });
    await r.heard(['claude-code']);
    const ready = await r.send('GET', '/api/runners/check');
    expect(ready.body).toMatchObject({ reason: 'ready', takers: [{ agent: 'claude-code', runners: [{ id: r.token.principal.runnerId, name: 'fixture' }] }] });
    expect((await r.send('GET', '/api/runners/check', MEMBER_SUB)).status).toBe(403);
    expect(r.f.sqlite.query('SELECT COUNT(*) AS n FROM agent_runs').get()).toEqual({ n: 0 });
    // A day's spending that leaves no room for the next automatic run is the one thing in the way.
    r.f.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.budget.daily_usd','1',1,'owner')");
    r.f.sqlite.run("INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'spent', 'user', 'title-summary', 'completed', ?)", [Date.now() - 60_000]);
    r.f.sqlite.run("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,cost_usd,cost_source) VALUES('proj_1','spent','spent-1','fixture',?,1,'actual')", [Date.now() - 60_000]);
    expect((await r.send('GET', '/api/runners/check')).body).toMatchObject({ reason: 'budget', takers: [{ agent: 'claude-code' }] });
  });
});

describe('previewing a task started by hand', () => {
  it('names the agent, tier, model and effort a claim then runs it under', async () => {
    const r = await rig({ 'worker.harness': 'claude-code' });
    await r.heard(['claude-code']);
    const before = await r.preview('vault-seed');
    expect(before).toMatchObject({
      task: 'vault-seed', projectId: 'proj_1', heldBy: null, workers: 1, live: false, allowance: null,
      executions: [{ harness: 'claude-code', tier: 'default', model: 'sonnet', effort: 'medium' }],
      capability: { name: 'vault_evolution', on: true },
      readiness: null,
    });
    expect((await r.send('POST', '/api/harness/dispatch', undefined, { projectId: 'proj_1', task: 'vault-seed' })).status).toBe(200);
    expect((await r.preview('vault-seed')).live).toBe(true);
    const claimed = await r.claim(['claude-code']);
    if (!claimed.claimed) throw new Error(`not claimed: ${claimed.reason}`);
    const { workers: _workers, ...execution } = before.executions[0]!;
    expect({ harness: claimed.run.harness, tier: claimed.run.profile.tier, model: claimed.run.profile.model, effort: claimed.run.profile.effort }).toEqual(execution);
  });

  it('follows a Settings change to the task’s tier', async () => {
    const r = await rig({ 'worker.harness': 'claude-code', 'agent.tasks': { 'vault-seed': { reasoningLevel: 'high' } } });
    await r.heard(['claude-code']);
    expect((await r.preview('vault-seed')).executions).toMatchObject([{ harness: 'claude-code', tier: 'high', model: 'opus', effort: 'high' }]);
  });

  it('names every way the machines heard from lately would run it, with each machine, when they disagree', async () => {
    const r = await rig({ 'agent.reasoning_map.codex.default': 'gpt-6-sol' });
    await r.heard(['claude-code']);
    await r.heard(['codex'], [...capabilitiesRequiredBy('vault-seed')], r.second);
    const both = await r.preview('vault-seed');
    expect(both.heldBy).toBeNull();
    expect(both.executions.map(({ harness, model, effort, workers }) => ({ harness, model, effort, machines: workers.map((worker) => worker.machineId) })).sort((a, b) => a.harness.localeCompare(b.harness))).toEqual([
      { harness: 'claude-code', model: 'sonnet', effort: 'medium', machines: ['fixture'] },
      { harness: 'codex', model: 'gpt-6-sol', effort: 'medium', machines: ['fixture-2'] },
    ]);
    // A machine is named only to the member it belongs to; to anyone else it reads as that member's.
    for (const execution of both.executions) for (const worker of execution.workers) expect(worker).toMatchObject({ machineName: expect.any(String), member: null, runner: { id: expect.any(String) } });
    // Machines that agree are one way of running it, naming both.
    await r.heard(['claude-code'], [...capabilitiesRequiredBy('vault-seed')], r.second);
    const agree = await r.preview('vault-seed');
    expect(agree.executions).toHaveLength(1);
    expect(agree.executions[0]!.workers.map((worker) => worker.machineId).sort()).toEqual(['fixture', 'fixture-2']);
  });

  it('holds an unreadable stored login without exposing a credential or failing the preview', async () => {
    const r = await rig({ 'worker.harness': 'codex', 'agent.reasoning_map.codex.default': 'gpt-6-sol' });
    r.f.sqlite.run('UPDATE runners SET credential_choices=? WHERE id=?', [JSON.stringify({ codex: 'stored' }), r.token.principal.runnerId]);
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

  it('names what a queued run would wait for while no worker could take it', async () => {
    const r = await rig({ 'worker.harness': 'claude-code' });
    expect(await r.preview('vault-seed')).toMatchObject({ executions: [], heldBy: 'worker', workers: 0 });
    await r.heard(['claude-code'], []);
    expect(await r.preview('canopy-map')).toMatchObject({ executions: [], heldBy: REPOSITORY_CHECKOUT_CAPABILITY, workers: 1 });
    await r.heard(['claude-code']);
    r.f.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('agent.reasoning_map.claude-code.default', 'null', 2, 'test')`).run();
    expect(await r.preview('vault-seed')).toMatchObject({ executions: [], heldBy: noModelForTier('claude-code', 'default') });
    await reportRunnerContact(r.f.db, { credentialId: r.token.tokenId, machineId: 'fixture', offers: [{ id: 'claude-code', authenticated: true }], capabilities: [...capabilitiesRequiredBy('vault-seed')], reason: 'no_work', now: Date.now() });
    expect(await r.preview('vault-seed')).toMatchObject({ executions: [] });
    expect((await r.preview('vault-seed')).heldBy).toBe(profileUnsupported('claude-code'));
  });

  it('says whether the task’s own condition holds, and when its capability is off', async () => {
    const r = await rig();
    expect((await r.preview('canopy-map')).readiness).toEqual({ condition: 'has-capture-since-map', met: expect.any(Boolean) });
    expect((await r.preview('vault-seed')).readiness).toBeNull();
    r.f.sqlite.run(`UPDATE project_capabilities SET enabled = 0 WHERE project_id = 'proj_1' AND capability = 'canopy'`);
    expect((await r.preview('canopy-map')).capability).toEqual({ name: 'canopy', on: false });
  });

  it('reads a member’s own day of runs of the task as the dispatch counts it', async () => {
    const r = await rig({ 'agent.tasks': { 'canopy-map': { schedule: { memberRunsPerDay: 1 } }, 'title-summary': { schedule: { memberRunsPerDay: 0 } } } });
    expect((await r.preview('canopy-map', MEMBER_SUB)).allowance).toEqual({ perDay: 1, used: 0, resetsAt: null });
    expect((await r.send('POST', '/api/harness/dispatch', MEMBER_SUB, { projectId: 'proj_1', task: 'canopy-map' })).status).toBe(200);
    const spent = (await r.preview('canopy-map', MEMBER_SUB)).allowance!;
    const queuedAt = (r.f.sqlite.query(`SELECT queued_at AS at FROM agent_runs WHERE json_extract(dispatch_spec, '$.actor') = ?`).get(MEMBER_PRINCIPAL.id) as { at: number }).at;
    expect(spent).toEqual({ perDay: 1, used: 1, resetsAt: queuedAt + 86_400_000 });
    const refused = await r.send('POST', '/api/harness/dispatch', MEMBER_SUB, { projectId: 'proj_1', task: 'canopy-map' });
    expect(refused).toMatchObject({ status: 429, body: { perDay: spent.perDay, resetsAt: spent.resetsAt } });
    expect((await r.preview('vault-seed', MEMBER_SUB)).allowance).toEqual({ perDay: 4, used: 0, resetsAt: null });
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

  it('says a task switched off in every project is switched off for every project', async () => {
    const r = await rig();
    r.f.sqlite.run(`UPDATE project_capabilities SET enabled = 0 WHERE capability = 'canopy'`);
    const tasks = (await r.send('GET', '/api/tasks')).body as { tasks: Array<{ task: string; availabilityNote: string | null; capability: string | null }> };
    expect(tasks.tasks.find((task) => task.task === 'canopy-map')).toMatchObject({ availabilityNote: 'Switched off for every project', capability: 'canopy' });
  });

  it('marks exactly the tasks a person starts by hand in the task descriptions', async () => {
    const r = await rig();
    const answer = await r.send('GET', '/api/tasks');
    const tasks = (answer.body as { tasks: Array<{ task: string; startable: boolean; triggers: string[] }> }).tasks;
    expect(tasks.map((task) => task.task).sort()).toEqual([...RETAINED_TASKS].sort());
    expect(tasks.filter((task) => task.startable).map((task) => task.task).sort()).toEqual(['canopy-map', 'curate-plans', 'extract-curate', 'vault-seed']);
    for (const task of tasks) expect(task.triggers.includes('When a person chooses Run a task.')).toBe(task.startable);
  });
});

it('preview agrees with fleet admission at the hourly ceiling and ignores old entries when it expires', async () => {
  const { budgetFixture } = await import('./helpers/budget-fixture.js');
  const { readTaskStartPreview } = await import('@myco-server-worker/read/task-start.js');
  const { readFleetProjection } = await import('@myco-server-worker/db/runs/fleet.js');
  const f = await budgetFixture();
  try {
    f.queue('waiting');
    for (let i = 0; i < 12; i++) f.history('recent-' + i, 0);
    f.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.limits.task_runs_per_hour','2',0,'fixture')");
    const preview = (at: number) => readTaskStartPreview(f.serverEnv, 'proj_1', 'title-summary', 'mem_worker', at);
    expect((await preview(f.now)).fleetWait.reason).toBe('dispatch_ceiling');
    expect((await readFleetProjection(f.serverEnv, { kind: 'unrestricted' }, f.now)).queue.reasons).toEqual([{ reason: 'dispatch_ceiling', count: 1 }]);
    expect((await preview(f.now + 3_600_001)).fleetWait.reason).toBe('no_runner');
    expect((await readFleetProjection(f.serverEnv, { kind: 'unrestricted' }, f.now + 3_600_001)).queue).toMatchObject({
      count: 1, reasons: [{ reason: 'no_runner', count: 1 }],
    });
    f.sqlite.run("UPDATE projection_catchup SET done=0 WHERE projection='run_admission'");
    expect(await preview(f.now)).toMatchObject({ live: null, fleetWait: { reason: 'queue_building' } });
    expect((await readFleetProjection(f.serverEnv, { kind: 'unrestricted' }, f.now)).queue).toMatchObject({
      state: 'building', count: null, reasons: [{ reason: 'queue_building', count: null }],
    });
    f.sqlite.run("UPDATE agent_runs SET status='skipped' WHERE id='waiting'");
    expect((await readFleetProjection(f.serverEnv, { kind: 'unrestricted' }, f.now)).queue).toMatchObject({ count: 0, reasons: [] });
  } finally { f.sqlite.close(); }
});


it('fleet capacity excludes only the queued head in its own Project', async () => {
  const { budgetFixture } = await import('./helpers/budget-fixture.js');
  const { readFleetProjection } = await import('@myco-server-worker/db/runs/fleet.js');
  const f = await budgetFixture();
  try {
    f.queue('shared-id', 'manual', 'proj_1');
    f.queue('shared-id', 'manual', 'proj_2');
    f.sqlite.run("UPDATE agent_runs SET status='running',started_at=? WHERE project_id='proj_2' AND id='shared-id'", [f.now]);
    expect((await readFleetProjection({ ...f.serverEnv, fleet: 1 }, { kind: 'unrestricted' }, f.now)).queue).toMatchObject({
      count: 1, reasons: [{ reason: 'dispatch_ceiling', count: 1 }],
    });
  } finally { f.sqlite.close(); }
});


it('serves a many-Project fleet queue within one request query allowance', async () => {
  const { budgetFixture } = await import('./helpers/budget-fixture.js');
  const { readFleetProjection } = await import('@myco-server-worker/db/runs/fleet.js');
  const f = await budgetFixture();
  try {
    for (let i = 0; i < 60; i++) {
      const project = 'proj_queue_' + i;
      f.sqlite.run('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,?)', [project, project, f.now]);
      for (const task of ['title-summary', 'vault-seed']) for (const origin of ['manual', 'automatic'])
        f.queue(`${task}-${origin}`, origin, project, task);
    }
    let queries = 0;
    const charge = () => { if (++queries > 50) throw new Error('Request query allowance exhausted'); };
    const { statementRecorder } = await import('../helpers/statement-recorder.js');
    const recorder = statementRecorder(f.db, { accounting: 'native', before: statement => { if (statement.method !== 'batch') charge(); } });
    const db = { ...recorder.db, batch: (statements: Parameters<typeof f.db.batch>[0]) => {
      charge();
      return recorder.db.batch(statements);
    } };
    expect((await readFleetProjection({ ...f.serverEnv, db }, { kind: 'unrestricted' }, f.now)).queue).toMatchObject({
      count: 240, oldestAt: f.now, reasons: [{ reason: 'no_runner', count: 240 }],
    });
  } finally { f.sqlite.close(); }
});
