import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
import { UNSIGNED_APP } from './helpers/github-app.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
/**
 * A member starting a task by hand (`POST /api/harness/dispatch`), and reading which tasks a Project has turned on.
 *
 * Every member may start a task. A member who is not an admin starts at most `memberRunsPerDay` runs of a task in a
 * rolling day, across every Project, checked in the write that records the run; past it the dispatch answers 429 with
 * when the day's oldest run leaves the window, and writes nothing. A fresh run over unmoved input is an admin's alone.
 * Admins start runs uncapped. Runs the clock starts and runs a member starts never count against each other's ceiling.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { MEMBER_PRINCIPAL, MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount, settingsRevisionHeaders } from './helpers/owner.js';


import { CAPABILITY_OFF, claimNextRun } from '@myco-server-worker/core/harness.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { taskTimeoutSeconds } from '@myco-server-worker/core/task-catalogue.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
const TASK = 'canopy-map';

const INNER = Symbol('inner statement');

/**
 * The D1 binding with every answer held back a few milliseconds, so requests sent together interleave at each of their
 * statements as they do against the hosted store. Each statement still runs whole and alone.
 */
function slowed(d1: any): any {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 3));
  const wrap = (statement: any): any => ({
    [INNER]: statement,
    bind: (...values: unknown[]) => wrap(statement.bind(...values)),
    first: async (...a: unknown[]) => { await pause(); return statement.first(...a); },
    all: async () => { await pause(); return statement.all(); },
    run: async () => { await pause(); return statement.run(); },
    raw: async (...a: unknown[]) => { await pause(); return statement.raw(...a); },
  });
  return { ...d1, prepare: (sql: string) => wrap(d1.prepare(sql)), batch: async (statements: any[]) => { await pause(); return d1.batch(statements.map((st) => st[INNER] ?? st)); } };
}

function harness(settings: Record<string, unknown> = {}, opts: { slow?: boolean } = {}) {
  const fixture = sqliteEnv({ workerLogin: true });
  Object.assign(fixture.env, UNSIGNED_APP);
  const env = { ...fixture.env, ...OWNER_ENV, ...(opts.slow === true ? { MYCO_DB: slowed(fixture.env.MYCO_DB) } : {}) };
  seedMemberRoleAccount(fixture.sqlite);
  turnOnGatedCapabilities(fixture.sqlite);
  for(const project of ['proj_1','proj_2']) fixture.sqlite.run(`INSERT INTO project_repositories(project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by)
    VALUES(?,'fixture','https://example.test/repo','main',1296269,41,1,'test')`,[project]);

  for (const [leaf, value] of Object.entries(settings)) {
    fixture.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'test')`).run(leaf, JSON.stringify(value));
  }
  const send = async (method: string, path: string, sub: string | undefined, body?: unknown) => {
    const res = await worker.fetch(new Request(`https://s${path}`, {
      method,
      headers: { cookie: await ownerCookie(fixture.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json', ...await settingsRevisionHeaders(fixture.db, path, body) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() as Record<string, any> };
  };
  const dispatch = (sub: string | undefined, body: Record<string, unknown>) => send('POST', '/api/harness/dispatch', sub, body);
  const asMember = (body: Record<string, unknown>) => dispatch(MEMBER_SUB, body);
  const asAdmin = (body: Record<string, unknown>) => dispatch(undefined, body);
  const runs = () => fixture.sqlite.query(`SELECT id, project_id AS projectId, task, json_extract(dispatch_spec, '$.actor') AS actor, queued_at AS queuedAt FROM agent_runs ORDER BY queued_at, id`).all() as Array<{ id: string; projectId: string; task: string; actor: string | null; queuedAt: number }>;
  /** A run of `task` this member already entered at `at`, as the ceiling counts it, or as it does not. */
  const entered = (id: string, task: string, at: number, opts: { status?: string; context?: unknown; actor?: string } = {}) => {
    fixture.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, 0)`);
    fixture.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, dispatch_spec, run_context) VALUES ('proj_1', ?, 'agent_1', ?, ?, ?, ?, ?)`,
      [id, task, opts.status ?? 'completed', at, JSON.stringify({ actor: opts.actor ?? MEMBER_PRINCIPAL.id }), opts.context === undefined ? null : JSON.stringify(opts.context)]);
  };
  /** Turn a capability off for a Project, as an admin would. */
  const turnOff = (project: string, capability: string) => fixture.sqlite.run(`UPDATE project_capabilities SET enabled = 0 WHERE project_id = ? AND capability = ?`, [project, capability]);
  return { fixture, env, send, asMember, asAdmin, runs, entered, turnOff };
}

/** `agent.tasks` giving a member `perDay` runs of the task a day. */
const memberCap = (perDay: number) => ({ 'agent.tasks': { [TASK]: { schedule: { memberRunsPerDay: perDay } } } });

describe('a member starting a task', () => {

  it('holds the ceiling when dispatches arrive at once: the write that records a run is what checks it', async () => {
    const h = harness(memberCap(2), { slow: true });
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => h.asMember({ task: TASK, projectId: i % 2 === 0 ? 'proj_1' : 'proj_2' })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 429, 429, 429, 429]);
    expect(h.runs()).toHaveLength(2);
  });

  it('runs a member\'s task on its own budget, and an admin\'s on the one it names', async () => {
    const h = harness();
    const budget = (id: string) => (h.fixture.sqlite.query(`SELECT json_extract(run_context, '$.timeoutSeconds') AS t FROM agent_runs WHERE id = ?`).get(id) as { t: number }).t;
    const byMember = await h.asMember({ task: TASK, projectId: 'proj_1', timeoutSeconds: 3600 });
    expect(budget(byMember.body.runId)).toBe(taskTimeoutSeconds(TASK));
    const byAdmin = await h.asAdmin({ task: TASK, projectId: 'proj_1', timeoutSeconds: 1234 });
    expect(budget(byAdmin.body.runId)).toBe(1234);
  });

  it('refuses a fresh run to a member by a code the page can word, and admits it for an admin', async () => {
    const h = harness();
    expect(await h.asMember({ task: TASK, projectId: 'proj_1', fresh: true })).toMatchObject({ status: 403, body: { error: 'fresh_needs_admin' } });
    expect(h.runs()).toHaveLength(0);
    expect((await h.asAdmin({ task: TASK, projectId: 'proj_1', fresh: true })).status).toBe(200);
  });
});

describe('a task a capability gates', () => {

  it('is skipped, naming why, when its Project turns it off after the run queued, and the next run is claimed', async () => {
    const h = harness();
    const now = Date.now();
    const first = (await h.asAdmin({ task: TASK, projectId: 'proj_1' })).body.runId;
    const second = (await h.asAdmin({ task: TASK, projectId: 'proj_2' })).body.runId;
    h.turnOff('proj_1', 'canopy');
    await ensureMember(h.fixture.db, 'mem_worker', now, 'admin', 'a worker');
    const tokenId = (await runnerCredential(h.fixture.db, 'm1', now)).tokenId;
    h.fixture.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, now]);
    const minted = () => (h.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ?`).get(HARNESS_MEMBER_ID) as { n: number }).n;
    const claimed = await claimNextRun(h.fixture.serverEnv, { principal: runnerWorker(tokenId, 'm1'), harnesses: [offeredHarness('claude-code')], capabilities: [...capabilitiesRequiredBy(TASK)], now: now + 1 });
    expect(claimed).toMatchObject({ claimed: true });
    // The skipped run had no credential minted for it: the one minted is the claimed run's.
    expect(minted()).toBe(1);
    const state = (id: string) => h.fixture.sqlite.query(`SELECT status, json_extract(run_context, '$.reason') AS reason FROM agent_runs WHERE id = ?`).get(id);
    expect(state(first)).toEqual({ status: 'skipped', reason: CAPABILITY_OFF });
    expect(state(second)).toMatchObject({ status: 'running' });
  });

  it('is refused by the claim\'s own write when the capability is turned off between the claim\'s check and its write', async () => {
    const h = harness();
    const now = Date.now();
    const run = (await h.asAdmin({ task: TASK, projectId: 'proj_1' })).body.runId;
    await ensureMember(h.fixture.db, 'mem_worker', now, 'admin', 'a worker');
    const tokenId = (await runnerCredential(h.fixture.db, 'm1', now)).tokenId;
    h.fixture.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, now]);
    const inner = h.fixture.serverEnv;
    // The admin turns the capability off in the instant between the claim deciding and the claim writing.
    const db = { ...inner.db, prepare: (sql: string) => {
      if (/SET status = 'running', started_at = \?/.test(sql)) h.turnOff('proj_1', 'canopy');
      return inner.db.prepare(sql);
    } };
    const claimed = await claimNextRun({ ...inner, db }, { principal: runnerWorker(tokenId, 'm1'), harnesses: [offeredHarness('claude-code')], capabilities: [...capabilitiesRequiredBy(TASK)], now: now + 1 });
    expect(claimed).toMatchObject({ claimed: false });
    expect(h.fixture.sqlite.query(`SELECT status, json_extract(run_context, '$.reason') AS reason FROM agent_runs WHERE id = ?`).get(run)).toEqual({ status: 'skipped', reason: CAPABILITY_OFF });
  });
});
