import { runningEnv as sqliteEnv } from './helpers/running-env.js';
let updateOrder = 0;
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { credentialEnvFor } from '@goondocks/myco-shared/harness-providers';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { readTaskStartPreview } from '@myco-server-worker/read/task-start.js';

/**
 * Runners: a Deployment-owned execution identity, registered through the device flow, that claims and drives the
 * Deployment's queued work on its own credential and nothing else.
 *
 * Every request here goes through the deployed pipeline (`createServer`), the way a runner client, its harness child
 * and a dashboard approver reach it. What each test holds:
 * - registration is a device request of the runner subject, approved by a live owner or administrator, committing the
 *   runner and its client-generated credential together; a member request is never redeemed as a runner and back;
 * - a runner-only machine, with no membership at all, completes a title-summary run;
 * - a runner credential reaches the worker control plane and its own two routes, and is refused everywhere else;
 * - capacity, pause, removal, rotation and replay, each at the write that decides it.
 */
import { describe, expect, it } from 'bun:test';
import { failingStatement } from './helpers/store-faults.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { createServer } from '@myco-server-worker/pipeline.js';
import { ROUTES } from '@myco-server-worker/routes.js';
import { FOREIGN_LINEAGE_REVOKER, HARNESS_MEMBER_ID, PROJECT_HEADER, WORKER_LEASE_MS } from '@myco-server-worker/constants.js';
import { DEVICE_TTL_MS } from '@myco-server-worker/auth/device.js';
import { RUNNER_TOKEN_REFRESH_WINDOW_MS } from '@myco-server-worker/auth/runners.js';
import { claimNextRun, expireLeases } from '@myco-server-worker/core/harness.js';

import { titleSession } from '@myco-server-worker/core/titling.js';

import { prepareRecoveredTenant } from '@myco-server-worker/core/recovered-tenant.js';
import { renameRunner, registerRunner } from '@myco-server-worker/auth/runners.js';
import { RunnerWriteRefused } from '@myco-server-worker/auth/write-authority-store.js';
import { issueMemberToken } from './helpers/member-token.js';
import { enterProjects } from './helpers/projects.js';
import { toBase64Url } from '@myco-server-worker/base64.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { capture, GOTCHAS } from './helpers/learning-stages.ts';
import { insertFixtureEvents, PROTOCOL, publishFixture, memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { setAgents, type Listed } from './helpers/agents-list.js';

const NOW = 4_000_000_000_000;
const OWNER = 'mem_machine_1';
const MEMBER = 'mem_machine_2';
const ADMIN = 'mem_machine_3';
const OWNER_SUB = '583231';
const MEMBER_SUB = '770001';
const ADMIN_SUB = '770003';
const OFFERED = [offeredHarness('claude-code')];
type Json = Record<string, any>;
/** A stored key first, then the runner's own sign-in, both for Claude Code. */
const KEY = { agent: 'claude-code', slot: 'anthropic' }, OWN = { agent: 'claude-code' };
const NO_CREDIT = { status: 'failed', error: 'Your credit balance is too low to access the Anthropic API.' };

const bearer = (): string => `mycorun_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;

function rig(options: { onSql?: (sql: string) => void; deploymentId?: string } = {}) {
  let hook: ((sql: string) => void) | undefined;
  const e = sqliteEnv({ onSql: (sql) => { options.onSql?.(sql); hook?.(sql); } });
  if (options.deploymentId !== undefined) e.sqlite.run(`UPDATE schema_meta SET value = ? WHERE key = 'deployment_id'`, [options.deploymentId]);
  turnOnGatedCapabilities(e.sqlite);
  e.env.SECRET_WRAP_KEY = { get: async () => btoa('k'.repeat(32)) };
  e.sqlite.run(`UPDATE deployment_ownership SET member_id = ?, revision = 1 WHERE id = 1`, [OWNER]);
  e.sqlite.run(`UPDATE members SET role = 'member', github_id = ? WHERE id = ?`, [MEMBER_SUB, MEMBER]);
  e.sqlite.run(`UPDATE members SET role = 'admin', github_id = ? WHERE id = ?`, [ADMIN_SUB, ADMIN]);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  let now = NOW;
  const server = createServer({ now: () => now, sourceOf: () => '192.0.2.10', fetchImpl: () => { throw new Error('unexpected OAuth'); } });
  const env = { ...e.serverEnv, secrets: OWNER_ENV };
  const send = (path: string, init: RequestInit) => server.handleRequest(new Request(`https://s${path}`, init), env);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    send(path, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://s', ...headers }, body: JSON.stringify(body) });
  const asSession = async (path: string, body: unknown, sub = OWNER_SUB, method = 'POST') => {
    const cookie = await ownerCookie(e.db, now, sub);
    return method === 'GET' ? send(path, { method, headers: { cookie } }) : post(path, body, { cookie });
  };
  const asRunner = (token: string, path: string, body: unknown = {}) => post(path, body, { authorization: `Bearer ${token}`, ...PROTOCOL });
  const json = async (res: Response | Promise<Response>): Promise<Json> => await (await res).json() as Json;
  const start = async (name = 'mini', candidate = bearer(), replace = false): Promise<Json> => ({ candidate, ...await json(post('/auth/runner/start', { name, machineId: `rm_${crypto.randomUUID()}`, machineName: 'Mac mini', os: 'darwin', candidate, ...(replace ? { replace: true } : {}) })) });
  const poll = (deviceCode: string) => json(post('/auth/runner/poll', { device_code: deviceCode }));
  /** Start, approve as the owner and poll: a registered runner and its bearer. */
  const register = async (name = 'mini') => {
    const started = await start(name);
    const approved = await json(asSession('/api/device/approve-runner', { user_code: started.user_code }));
    expect(approved).toMatchObject({ approved: true });
    now += 5000;
    const polled = await poll(started.device_code);
    expect(polled).toMatchObject({ registered: true, runnerId: approved.runnerId, name });
    return { token: started.candidate as string, runnerId: approved.runnerId as string };
  };
  let sessions = 0;
  const publishForTitle = async () => {
    const id = `s${++sessions}`;
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES ('proj_1', ?, 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [id, now - 10_000, now, now - 10_000, now]);
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS session_id,? AS prompt_id,? AS event_id,'add a retry to the runner' AS text,'user' AS origin,? AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [id, `p_${id}`, `e_${id}`, `h_${id}`, now - 5000, now - 5000, now - 5000]);
    await publishFixture(e);
    return id;
  };
  /** One queued title-summary run, as a session's end asks for one. */
  const queueTitling = async (published?: string) => {
    const id = published ?? await publishForTitle();
    expect((await titleSession(e.serverEnv, { projectId: 'proj_1', sessionId: id, now, origin: 'https://s' })).outcome).toBe('queued');
    return id;
  };
  const claim = (token: string) => json(asRunner(token, '/worker/claim', { harnesses: OFFERED, capabilities: WORKER_CAPABILITIES }));
  const end = (token: string, run: Json, fields: Json) => json(asRunner(token, '/worker/end', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, ...fields }));
  /** A tool call over a run's own credential, as the harness child makes it. */
  const asRun = async (token: string, name: string, input: Json, method = 'tools/call') => json(post('/mcp',
    { jsonrpc: '2.0', id: 1, method, params: method === 'tools/call' ? { name, arguments: input } : {} },
    memberHeaders(token, { [PROJECT_HEADER]: 'proj_1' })));
  const row = (sql: string, ...params: unknown[]) => e.sqlite.query(sql).get(...(params as never[])) as Json | null;
  return {
    e, env, post, asSession, asRunner, json, start, poll, register, publishForTitle, queueTitling, claim, end, asRun, row,
    /** The server's list, in this order. */
    setAgents: (...listed: Listed[]) => setAgents(e.db, listed, now),
    storeKey: () => deploymentSecretStore(e.db, e.serverEnv.wrappingKey).put('anthropic', 'sk-ant-api-fixture', OWNER, now),
    now: () => now, advance: (ms: number) => { now += ms; }, at: (instant: number) => { now = instant; },
    arm: (fn: ((sql: string) => void) | undefined) => { hook = fn; },
    failFleetReads: () => {
      const names = ['runners.activeFleet', 'runners.activeFleetLastRuns', 'runners.removedFleet', 'runners.removedFleetAfter', 'runners.recentRunnerReports'] as const;
      const faults = names.map((name) => {
        const fault = failingStatement(env.db, name, { error: () => new Error('fleet read failed') });
        env.db = fault.store;
        return fault;
      });
      return () => faults.reduce((hits, fault) => hits + fault.failures(), 0);
    },
  };
}

describe('runner registration through the device flow', () => {

  it('gives a name to one of two registrations asked for at once, tells the other only once an administrator approved it, and registers none whose name was declined', async () => {
    const r = rig();
    try {
      const decide = (request: Json, decision = 'approve-runner', more = {}) => r.asSession(`/api/device/${decision}`, { user_code: request.user_code, ...more });
      const preview = (request: Json) => r.json(r.asSession('/api/device/preview', { user_code: request.user_code }));
      const asked = [await r.start(), await r.start()], third = await r.start(), denied = await r.start(), declined = await r.start();
      expect(await preview(third)).not.toHaveProperty('nameTaken');
      const answers = await Promise.all(asked.map(async (request) => { const answer = await decide(request); return { request, status: answer.status, body: await r.json(answer) }; }));
      const won = answers.find(({ status }) => status === 200)!, lost = answers.find(({ status }) => status !== 200)!;
      expect([lost.status, lost.body]).toEqual([409, { error: 'runner_name_taken' }]);
      expect(await preview(third)).toMatchObject({ runnerName: 'mini', nameTaken: true });
      await decide(denied, 'deny');
      r.advance(5000);
      expect(await r.poll(won.request.device_code)).toMatchObject({ registered: true, runnerId: won.body.runnerId });
      expect(await r.poll(lost.request.device_code)).toEqual({ error: 'access_denied', reason: 'runner_name_taken' });
      expect([await r.poll(third.device_code), await r.poll(denied.device_code)]).toEqual([{ error: 'authorization_pending' }, { error: 'access_denied' }]);
      expect(r.row('SELECT COUNT(*) AS n FROM runner_credentials')).toEqual({ n: 1 });
      // A removed runner's name is free, and its own request is answered as before.
      await r.asSession(`/api/runners/${won.body.runnerId}/remove`, {});
      expect((await decide(declined, undefined, { decline_name: 'yes' })).status).toBe(400);
      const answer = await decide(declined, undefined, { decline_name: true });
      expect([answer.status, await r.json(answer), await r.poll(declined.device_code)]).toEqual([409, { error: 'runner_name_taken' }, { error: 'access_denied', reason: 'runner_name_taken' }]);
      expect(r.row("SELECT COUNT(*) AS n FROM runners WHERE state <> 'removed'")).toEqual({ n: 0 });
      expect((await decide(third)).status).toBe(200);
      expect(await r.json(r.post('/auth/runner/poll', { device_code: won.request.device_code }))).not.toHaveProperty('reason');
    } finally { r.e.sqlite.close(); }
  });

  it('never approves a member sign-in as a runner, nor reuses a candidate already bound', async () => {
    const r = rig();
    try {
      const member = await r.json(r.post('/auth/device/start', { machineId: 'laptop_1', machineName: 'Laptop', os: 'darwin' }));
      expect((await r.asSession('/api/device/approve-runner', { user_code: member.user_code })).status).toBe(409);
      expect(await r.json(r.post('/auth/runner/poll', { device_code: member.device_code }))).toEqual({ error: 'invalid_grant' });
      const { token } = await r.register();
      expect((await r.post('/auth/runner/start', { name: 'again', machineId: 'rm_2', machineName: 'Mini', os: 'darwin', candidate: token })).status).toBe(400);
      expect(r.row('SELECT COUNT(*) AS n FROM runners')).toEqual({ n: 1 });
    } finally { r.e.sqlite.close(); }
  });

  it('refuses an ordinary member, a held administrator, an approver demoted before the commit and an expired request, leaving nothing', async () => {
    const r = rig();
    try {
      const empty = () => ({ runners: r.row('SELECT COUNT(*) AS n FROM runners'), credentials: r.row('SELECT COUNT(*) AS n FROM runner_credentials'), decided: r.row('SELECT COUNT(*) AS n FROM device_requests WHERE decision IS NOT NULL') });
      const none = { runners: { n: 0 }, credentials: { n: 0 }, decided: { n: 0 } };
      const asked = await r.start();
      expect((await r.asSession('/api/device/approve-runner', { user_code: asked.user_code }, MEMBER_SUB)).status).toBe(403);
      expect((await r.asSession('/api/device/deny', { user_code: asked.user_code }, MEMBER_SUB)).status).not.toBe(200);
      expect(empty()).toEqual(none);

      r.e.sqlite.run('UPDATE members SET revoked_at = ?, revoked_by = ? WHERE id = ?', [NOW, FOREIGN_LINEAGE_REVOKER, ADMIN]);
      expect((await r.asSession('/api/device/approve-runner', { user_code: asked.user_code }, ADMIN_SUB)).status).toBe(401);
      expect(empty()).toEqual(none);
      r.e.sqlite.run('UPDATE members SET revoked_at = NULL, revoked_by = NULL WHERE id = ?', [ADMIN]);

      // The approver's standing is read again by the batch that commits: a demotion after admission refuses it whole.
      r.arm((sql) => { if (/INSERT INTO runners/.test(sql)) r.e.sqlite.run(`UPDATE members SET role = 'member' WHERE id = ?`, [ADMIN]); });
      expect((await r.asSession('/api/device/approve-runner', { user_code: asked.user_code }, ADMIN_SUB)).status).toBe(403);
      r.arm(undefined);
      expect(empty()).toEqual(none);
      expect(r.row('SELECT COUNT(*) AS n FROM runner_audit')).toEqual({ n: 0 });

      r.advance(DEVICE_TTL_MS);
      expect((await r.asSession('/api/device/approve-runner', { user_code: asked.user_code })).status).toBe(409);
      expect(await r.poll(asked.device_code)).toEqual({ error: 'expired_token' });
      expect(empty()).toEqual(none);
    } finally { r.e.sqlite.close(); }
  });
});

describe('what a runner credential reaches', () => {
  it('answers on the worker control plane and its own routes, and 401 on every other route; a member credential is 401 on a runner route', async () => {
    const r = rig();
    try {
      const { token } = await r.register();
      const member = await issueMemberToken(r.e.db, { memberId: ADMIN, machineId: 'machine_a' }, r.now());
      const reached: string[] = [];
      for (const route of ROUTES.filter((x) => x.auth !== 'public')) {
        const path = route.path.replace(/\{sha256\}|\{key\}/g, 'a'.repeat(64)).replace(/\{[^}]+\}/g, 'x');
        const res = await r.post(path, {}, { authorization: `Bearer ${token}`, ...PROTOCOL });
        if (res.status !== 401 && !(route.auth === 'enroll' && res.status === 400) && !(route.auth === 'enroll' && res.status === 200)) reached.push(`${route.method} ${route.path}:${res.status}`);
      }
      expect(reached.map((entry) => entry.replace(/^GET /, 'POST ')).sort()).toEqual([
        'POST /runners/contact:200', 'POST /runners/rotate:200',
        'POST /worker/agent-tests/{testId}:200', 'POST /worker/claim:200', 'POST /worker/end:200', 'POST /worker/hand-back:200', 'POST /worker/lease:200', 'POST /worker/models:200', 'POST /worker/repository:200', 'POST /worker/steps:200',
      ]);
      for (const path of ['/runners/contact', '/runners/rotate']) {
        expect((await r.post(path, {}, { authorization: `Bearer ${member.token}`, ...PROTOCOL })).status).toBe(401);
      }
      expect((await r.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Bearer ${token}`, ...PROTOCOL, [PROJECT_HEADER]: 'proj_1' })).status).toBe(401);
    } finally { r.e.sqlite.close(); }
  });
});

describe('capacity, pause and removal', () => {
  it('lets a runner hold one live attempt however many processes present its credential at once', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      await r.queueTitling();
      const answers = await Promise.all([r.claim(token), r.claim(token), r.claim(token)]);
      expect(answers.filter((answer) => answer.claimed === true)).toHaveLength(1);
      expect(r.row(`SELECT COUNT(*) AS n FROM agent_runs WHERE leased_runner_id = ? AND status = 'running'`, runnerId)).toEqual({ n: 1 });
      expect(r.row(`SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'queued'`)).toEqual({ n: 1 });
      // The claims that lost minted nothing.
      expect(r.row(`SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ?`, HARNESS_MEMBER_ID)).toEqual({ n: 1 });
    } finally { r.e.sqlite.close(); }
  });

  it('ends every authority on removal: the runner credential, its lease, its run token\'s reads and writes and its step pages; the sweep requeues the work', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      const { run } = await r.claim(token);
      expect((await r.asRun(run.runToken, '', {}, 'tools/list')).result.tools.length).toBeGreaterThan(0);
      const removed = await r.json(r.asSession(`/api/runners/${runnerId}/remove`, {}));
      expect(removed).toMatchObject({ changed: true, runner: { state: 'removed' } });
      expect(r.row('SELECT credential_epoch, removed_at FROM runners')).toEqual({ credential_epoch: 2, removed_at: r.now() });
      expect(r.row(`SELECT COUNT(*) AS n FROM runner_credentials WHERE revoked_at IS NULL`)).toEqual({ n: 0 });
      for (const path of ['/worker/lease', '/worker/end', '/worker/steps', '/runners/contact', '/worker/claim']) {
        expect((await r.asRunner(token, path, { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, status: 'completed' })).status).toBe(401);
      }
      expect((await r.asRun(run.runToken, '', {}, 'tools/list')).error?.data?.code).toBe('no_run');
      expect((await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'x', summary: 'y' })).error?.data?.code).toBe('no_run');
      expect(r.row('SELECT title FROM sessions WHERE session_id = ?', 's1')).toEqual({ title: null });
      // A removal is final.
      expect(await r.json(r.asSession(`/api/runners/${runnerId}/resume`, {}))).toMatchObject({ changed: false, runner: { state: 'removed' } });
      r.advance(WORKER_LEASE_MS + 1);
      expect(await expireLeases(r.e.serverEnv, r.now())).toBe(1);
      expect(r.row('SELECT status, leased_runner_id, leased_runner_credential_id, dispatched_by FROM agent_runs WHERE id = ?', run.id))
        .toEqual({ status: 'queued', leased_runner_id: null, leased_runner_credential_id: null, dispatched_by: null });
      expect(r.row('SELECT owner_kind, runner_id FROM agent_run_attempts WHERE run_id = ?', run.id)).toEqual({ owner_kind: 'runner', runner_id: runnerId });
    } finally { r.e.sqlite.close(); }
  });

  it('refuses a run token\'s read and write when its parent runner is removed between admission and execution', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      const { run } = await r.claim(token);
      const remove = () => r.e.sqlite.run(`UPDATE runners SET state = 'removed', removed_at = ?, credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?`, [r.now(), runnerId]);
      // The read: the pipeline admits the run, then the tool's own admission reads the run again.
      let reads = 0;
      r.arm((sql) => { if (/FROM agent_runs WHERE dispatched_by = \?1 AND status = 'running'/.test(sql) && ++reads === 2) remove(); });
      expect((await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material', project: 'proj_1' })).result?.content?.[0]?.text).toBeUndefined();
      r.arm(undefined);
      // The write: the guarded batch's assertion reads the parent at the commit.
      const s = rig();
      try {
        const second = await s.register();
        await s.queueTitling();
        const held = await s.claim(second.token);
        s.arm((sql) => { if (/UPDATE sessions SET/.test(sql)) s.e.sqlite.run(`UPDATE runners SET state = 'removed', removed_at = ?, credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?`, [s.now(), second.runnerId]); });
        const written = await s.asRun(held.run.runToken, 'myco_run_sessions', { op: 'title', title: 'Too late', summary: 'never lands' });
        s.arm(undefined);
        expect(JSON.stringify(written)).not.toContain('"written":true');
        expect(s.row('SELECT title FROM sessions WHERE session_id = ?', 's1')).toEqual({ title: null });
      } finally { s.e.sqlite.close(); }
    } finally { r.e.sqlite.close(); }
  });

  it('commits a claim\'s credential, run, attempt, input and contact together, or none of them, when the runner is removed before the commit', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      r.arm((sql) => { if (/SET status = 'running', started_at = \?, dispatched_by = \?, leased_by = NULL, leased_runner_id/.test(sql)) r.e.sqlite.run(`UPDATE runners SET state = 'removed', removed_at = ?, credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?`, [r.now(), runnerId]); });
      const refused = await r.asRunner(token, '/worker/claim', { harnesses: OFFERED, capabilities: WORKER_CAPABILITIES });
      r.arm(undefined);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'unauthorized', code: 'runner_removed', removedAt: r.now() });
      expect(r.row(`SELECT status, dispatched_by, leased_runner_id FROM agent_runs WHERE task = 'title-summary'`)).toEqual({ status: 'queued', dispatched_by: null, leased_runner_id: null });
      expect(r.row('SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ?', HARNESS_MEMBER_ID)).toEqual({ n: 0 });
      expect(r.row('SELECT COUNT(*) AS n FROM agent_run_attempts')).toEqual({ n: 0 });
      expect(r.row(`SELECT last_reason FROM runner_contacts`)).not.toEqual({ last_reason: 'claimed' });

    } finally { r.e.sqlite.close(); }
  });
});

describe('rotation and replay', () => {
  it('binds a staged successor once, answers a lost reply with it, moves the lease at its first use, and ends the lineage on a replayed predecessor', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      expect(await r.json(r.asRunner(token, '/runners/rotate', { candidate: bearer() }))).toMatchObject({ persisted: true, rotated: false, code: 'refresh_too_early' });
      await r.queueTitling();
      const { run } = await r.claim(token);
      // Open the refresh window without letting the lease lapse.
      r.e.sqlite.run('UPDATE runner_credentials SET expires_at = ? WHERE runner_id = ?', [r.now() + RUNNER_TOKEN_REFRESH_WINDOW_MS / 2, runnerId]);
      const successor = bearer();
      const rotated = await r.json(r.asRunner(token, '/runners/rotate', { candidate: successor }));
      const predecessorId = String(r.row('SELECT id FROM runner_credentials WHERE predecessor_id IS NULL')!.id);
      const successorId = String(rotated.credentialId);
      expect(successorId).toMatch(/^rc_/);
      expect(successorId).not.toBe(predecessorId);
      expect(rotated).toMatchObject({ persisted: true, rotated: true });
      expect(await r.json(r.asRunner(token, '/runners/rotate', { candidate: successor }))).toEqual({ ...rotated, credentialId: successorId });
      expect(r.row('SELECT COUNT(*) AS n FROM runner_credentials')).toEqual({ n: 2 });
      // Its first use moves the live lease's attribution and retires the predecessor; the attempt stays the same.
      expect(await r.json(r.asRunner(successor, '/worker/lease', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId }))).toMatchObject({ held: true });
      expect(r.row('SELECT leased_runner_credential_id, dispatched_by FROM agent_runs WHERE id = ?', run.id)).toEqual({ leased_runner_credential_id: successorId, dispatched_by: run.attemptId });
      expect((await r.asRunner(token, '/worker/claim', {})).status).toBe(401);
      expect(r.row('SELECT credential_epoch, state FROM runners')).toEqual({ credential_epoch: 1, state: 'enabled' });
      // The superseded credential asking to rotate is a second holder: every credential of the runner ends.
      const replayed = await r.asRunner(token, '/runners/rotate', { candidate: bearer() });
      expect(replayed.status).toBe(401);
      expect(await replayed.json()).toMatchObject({ code: 'lineage_replayed' });
      expect(r.row('SELECT credential_epoch FROM runners')).toEqual({ credential_epoch: 2 });
      expect((await r.asRunner(successor, '/runners/contact', {})).status).toBe(401);
      expect((await r.asRun(run.runToken, '', {}, 'tools/list')).error?.data?.code).toBe('no_run');
      expect(r.row(`SELECT action FROM runner_audit WHERE action = 'lineage_replayed'`)).toEqual({ action: 'lineage_replayed' });
    } finally { r.e.sqlite.close(); }
  });
});

describe('Deployment isolation', () => {
  it('authenticates nothing across two Deployments holding identical runner, credential and run ids', async () => {
    const a = rig({ deploymentId: 'deployment-a' });
    const b = rig({ deploymentId: 'deployment-b' });
    try {
      const registered = await a.register('mini');
      const own = bearer();
      const credentialId = a.row('SELECT id FROM runner_credentials')!.id;
      b.e.sqlite.run(`INSERT INTO runners (id, name, created_at) VALUES (?, 'mini', ?)`, [registered.runnerId, NOW]);
      b.e.sqlite.run(`INSERT INTO runner_credentials (id, runner_id, token_hash, epoch, issued_at, expires_at, lineage_root) VALUES (?, ?, ?, 1, ?, ?, ?)`,
        [credentialId, registered.runnerId, await sha256Hex(own), NOW, NOW + 86_400_000, credentialId]);
      await a.queueTitling();
      await b.queueTitling();
      for (const path of ['/runners/contact', '/worker/claim']) {
        expect((await b.asRunner(registered.token, path, {})).status).toBe(401);
        expect((await a.asRunner(own, path, {})).status).toBe(401);
      }
      expect(b.row(`SELECT status FROM agent_runs WHERE task = 'title-summary'`)).toEqual({ status: 'queued' });
      expect(await b.json(b.asRunner(own, '/runners/contact', {}))).toMatchObject({ runner: { id: registered.runnerId, deploymentId: 'deployment-b' } });
    } finally { a.e.sqlite.close(); b.e.sqlite.close(); }
  });
});

describe('the guards that decide a runner\'s authority', () => {
  it('refuses expired runner credentials on contact and claim but allows rotation', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      r.e.sqlite.run('UPDATE runner_credentials SET expires_at = ? WHERE runner_id = ?', [r.now() - 1, runnerId]);
      expect((await r.asRunner(token, '/runners/contact', {})).status).toBe(401);
      expect((await r.asRunner(token, '/worker/claim', {})).status).toBe(401);
      expect(await r.json(r.asRunner(token, '/runners/rotate', { candidate: bearer() }))).toMatchObject({ rotated: true });
      const moved = await r.register('moved');
      r.e.sqlite.run('UPDATE runners SET credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?', [moved.runnerId]);
      for (const [route, body] of [['/runners/contact', {}], ['/runners/rotate', { candidate: bearer() }]] as const) expect((await r.asRunner(moved.token, route, body)).status).toBe(401);
    } finally { r.e.sqlite.close(); }
  });

  it('refuses one runner every operation on another runner\'s lease and attempt', async () => {
    const r = rig();
    try {
      const a = await r.register('mini');
      const b = await r.register('vm');
      await r.queueTitling();
      const { run } = await r.claim(a.token);
      const named = { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId };
      expect(await r.json(r.asRunner(b.token, '/worker/lease', named))).toMatchObject({ persisted: true, held: false });
      expect(await r.json(r.asRunner(b.token, '/worker/end', { ...named, status: 'completed' }))).toMatchObject({ persisted: true, ended: false });
      expect(await r.json(r.asRunner(b.token, '/worker/repository', named))).toMatchObject({ held: false });
      const page = { ...named, page: 0, pages: 1, total: 0, overflow: 0, unrecognized: { total: 0, shapes: {} }, steps: [] };
      expect(await r.json(r.asRunner(b.token, '/worker/steps', page))).toMatchObject({ persisted: true, stored: false });
      expect(r.row('SELECT status, leased_runner_id FROM agent_runs WHERE id = ?', run.id)).toEqual({ status: 'running', leased_runner_id: a.runnerId });
    } finally { r.e.sqlite.close(); }
  });

  it('commits a registration only for a pending runner request and a live owner or administrator, whoever calls it', async () => {
    const r = rig();
    try {
      const nothing = () => ({ runners: r.row('SELECT COUNT(*) AS n FROM runners'), decided: r.row('SELECT COUNT(*) AS n FROM device_requests WHERE decision IS NOT NULL') });
      const asked = await r.start();
      const requestId = r.row('SELECT id FROM device_requests WHERE subject = ?', 'runner')!.id as string;
      expect(await registerRunner(r.e.db, MEMBER, requestId, 'h', r.now())).toBeNull();
      r.e.sqlite.run(`UPDATE members SET revoked_at = ?, revoked_by = ? WHERE id = ?`, [r.now(), FOREIGN_LINEAGE_REVOKER, ADMIN]);
      expect(await registerRunner(r.e.db, ADMIN, requestId, 'h', r.now())).toBeNull();
      expect(await registerRunner(r.e.db, OWNER, requestId, 'h', r.now() + DEVICE_TTL_MS)).toBeNull();
      const member = await r.json(r.post('/auth/device/start', { machineId: 'laptop_9', machineName: 'Laptop', os: 'darwin' }));
      const memberRequest = r.row('SELECT id FROM device_requests WHERE subject = ?', 'member')!.id as string;
      expect(await registerRunner(r.e.db, OWNER, memberRequest, 'h', r.now())).toBeNull();
      expect(nothing()).toEqual({ runners: { n: 0 }, decided: { n: 0 } });
      const registered = await registerRunner(r.e.db, OWNER, requestId, 'h', r.now());
      expect(registered).toEqual({ runnerId: expect.stringMatching(/^rn_/) });
      expect(await registerRunner(r.e.db, OWNER, requestId, 'h', r.now())).toBeNull();
      expect(nothing()).toEqual({ runners: { n: 1 }, decided: { n: 1 } });
      expect(member.user_code).toBeString();
      expect(asked.user_code).toBeString();
    } finally { r.e.sqlite.close(); }
  });

  for (const surface of ['http', 'core'] as const) it(`lands nothing of a ${surface} claim when runner authority changes after admission and before commit`, async () => {
    for (const late of ['removed', 'revoked', 'expired', 'epoch', 'paused', 'busy', 'taken', 'clock'] as const) {
      if (late === 'clock' && surface === 'core') continue;
      const r = rig();
      try {
        const { token, runnerId } = await r.register();
        await r.queueTitling();
        if (late === 'busy') await r.queueTitling();
        const other = late === 'taken' ? (await r.register('vm')).runnerId : runnerId;
        const inputs = r.e.sqlite.query('SELECT id, instruction, run_context FROM agent_runs ORDER BY id').all();
        const contacts = r.e.sqlite.query('SELECT * FROM runner_contacts ORDER BY runner_id').all();
        let busyRun: string | null = null;
        const at = late === 'clock' ? /FROM work_entries/ : /SET status = 'running', started_at = \?, dispatched_by = \?, leased_by = NULL, leased_runner_id/;
        r.arm((sql) => {
          if (!at.test(sql)) return;
          r.arm(undefined);
          if (late === 'removed') r.e.sqlite.run(`UPDATE runners SET state = 'removed', removed_at = ?, credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?`, [r.now(), runnerId]);
          if (late === 'revoked') r.e.sqlite.run(`UPDATE runner_credentials SET revoked_at = ?, revoked_by = 'test' WHERE runner_id = ?`, [r.now(), runnerId]);
          if (late === 'expired') r.e.sqlite.run(`UPDATE runner_credentials SET expires_at = 1 WHERE runner_id = ?`, [runnerId]);
          if (late === 'epoch') r.e.sqlite.run(`UPDATE runners SET credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?`, [runnerId]);
          if (late === 'paused') r.e.sqlite.run(`UPDATE runners SET state = 'paused', revision = revision + 1 WHERE id = ?`, [runnerId]);
          // The term runs out on this server's clock alone: the store's own still stands before it.
          if (late === 'clock') r.at(Number(r.row('SELECT expires_at FROM runner_credentials')!.expires_at) + 1);
          if (late === 'busy' || late === 'taken') {
            busyRun = String(r.row(`SELECT id FROM agent_runs WHERE status = 'queued' ORDER BY queued_at DESC LIMIT 1`)!.id);
            const credential = String(r.row('SELECT id FROM runner_credentials WHERE runner_id = ?', other)!.id);
            r.e.sqlite.run(`UPDATE agent_runs SET status = 'running', leased_runner_id = ?, leased_runner_credential_id = ?, lease_expires_at = ?, started_at = ? WHERE id = ?`,
              [other, credential, r.now() + WORKER_LEASE_MS, r.now(), busyRun]);
          }
        });
        const answered = surface === 'http'
          ? await r.json(r.asRunner(token, '/worker/claim', { harnesses: OFFERED, capabilities: WORKER_CAPABILITIES }))
          : await claimNextRun(r.e.serverEnv, {
            principal: { kind: 'runner', runnerId, credentialId: String(r.row('SELECT id FROM runner_credentials WHERE runner_id = ?', runnerId)!.id), machineId: null },
            harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: r.now(),
          }).catch(error => { if (error instanceof RunnerWriteRefused) return { claimed: false }; throw error; });
        expect({ late, claimed: answered.claimed ?? false }).toEqual({ late, claimed: false });
        expect({ late, minted: r.row('SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ?', HARNESS_MEMBER_ID) }).toEqual({ late, minted: { n: 0 } });
        expect({ late, attempts: r.row('SELECT COUNT(*) AS n FROM agent_run_attempts') }).toEqual({ late, attempts: { n: 0 } });
        expect({ late, running: r.row(`SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running' AND id IS NOT ?`, busyRun) }).toEqual({ late, running: { n: 0 } });
        expect(r.e.sqlite.query('SELECT id, instruction, run_context FROM agent_runs ORDER BY id').all()).toEqual(inputs);
        if (surface === 'core') expect(r.e.sqlite.query('SELECT * FROM runner_contacts ORDER BY runner_id').all()).toEqual(contacts);
        expect(r.row("SELECT COUNT(*) AS n FROM runner_contacts WHERE last_reason = 'claimed'")).toEqual({ n: 0 });
        expect(r.row('SELECT last_assigned_at FROM runners WHERE id = ?', runnerId)).toEqual({ last_assigned_at: null });
      } finally { r.e.sqlite.close(); }
    }
  });
});

describe('the review corrections', () => {
  it('commits no contact once the runner is removed between admission and the write, and answers the state the store holds', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      r.arm((sql) => {
        if (!/INSERT INTO runner_contacts/.test(sql)) return;
        r.arm(undefined);
        r.e.sqlite.run(`UPDATE runners SET state = 'removed', removed_at = ?, credential_epoch = credential_epoch + 1, revision = revision + 1 WHERE id = ?`, [r.now(), runnerId]);
        r.e.sqlite.run(`UPDATE runner_credentials SET revoked_at = ?, revoked_by = 'test' WHERE runner_id = ?`, [r.now(), runnerId]);
      });
      const contact = await r.asRunner(token, '/runners/contact', { machineId: 'revoked-machine' });
      expect(contact.status).toBe(401);
      expect(await contact.json()).toEqual({ error: 'unauthorized', code: 'runner_removed', removedAt: r.now() });
      expect(r.row('SELECT COUNT(*) AS n FROM runner_contacts WHERE machine_id = ?', 'revoked-machine')).toEqual({ n: 0 });
      // Paused after admission: the answer is the state the write left, not the one authentication read.
      const s = rig();
      try {
        const live = await s.register();
        s.arm((sql) => {
          if (!/INSERT INTO runner_contacts/.test(sql)) return;
          s.arm(undefined);
          s.e.sqlite.run(`UPDATE runners SET state = 'paused', revision = revision + 1 WHERE id = ?`, [live.runnerId]);
        });
        expect(await s.json(s.asRunner(live.token, '/runners/contact', {}))).toMatchObject({ persisted: true, runner: { state: 'paused' } });
      } finally { s.e.sqlite.close(); }
      // Rotation keeps its lapsed admission under the same guard.
      const t = rig();
      try {
        const lapsed = await t.register();
        t.e.sqlite.run('UPDATE runner_credentials SET expires_at = ? WHERE runner_id = ?', [t.now() - 1, lapsed.runnerId]);
        expect(await t.json(t.asRunner(lapsed.token, '/runners/rotate', { candidate: bearer() }))).toMatchObject({ persisted: true, rotated: true });
      } finally { t.e.sqlite.close(); }
    } finally { r.e.sqlite.close(); }
  });
});

describe('runner update commands', () => {

  const report = (at: number, lastResult?: Record<string, unknown>) => ({ observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.2', latestVersion: '2.0.0-alpha.3', lastCheckAt: at, ...(lastResult === undefined ? {} : { lastResult }) });

  it('keeps a mid-run request pending while recording contact and a live lease', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.asRunner(token, '/runners/contact', { update: report(r.now()) });
      await r.queueTitling();
      const claimed = await r.claim(token);
      expect(claimed.claimed).toBe(true);
      const asked = await r.json(r.asSession(`/api/runners/${runnerId}/update`, {}));
      expect(asked.requested).toBe(true);
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: report(r.now()) }))).toMatchObject({ updateRequest: asked.updateRequest });
      const fleet = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
      expect(fleet.runners[0]).toMatchObject({ busy: { runId: claimed.run.id }, updateRequest: asked.updateRequest });
      expect(r.row('SELECT status FROM agent_runs WHERE id = ?', claimed.run.id)).toEqual({ status: 'running' });
    } finally { r.e.sqlite.close(); }
  });

  it('recovery clears commands, keeps receipts and admits the original runner only on replacement', async () => {
    for (const mode of ['replacement', 'fork'] as const) {
      const r = rig();
      try {
        const { token, runnerId } = await r.register();
        await r.asRunner(token, '/runners/contact', { update: report(r.now()) });
        await r.asSession(`/api/runners/${runnerId}/update`, {});
        r.e.sqlite.run('UPDATE deployment_ownership SET member_id = NULL, revision = 0 WHERE id = 1');
        await prepareRecoveredTenant(r.e.db, mode, r.now());
        expect(r.row('SELECT COUNT(*) AS n FROM runner_update_requests')).toEqual({ n: 0 });
        expect(r.row('SELECT COUNT(*) AS n FROM runner_update_reports')).toEqual({ n: 0 });
        expect(r.row('SELECT COUNT(*) AS n FROM runner_update_audit')).toEqual({ n: 1 });
        expect((await r.asRunner(token, '/runners/contact', {})).status).toBe(mode === 'fork' ? 401 : 200);
      } finally { r.e.sqlite.close(); }
    }
  });
});

describe('shared runner fleet projection', () => {

  it('replacement invalidates transient reports and the old assignment while retaining attempt history', async () => {
    const r = rig();
    try {
      const runner = await r.register();
      await r.asRunner(runner.token, '/runners/contact', { arch: 'arm64', availability: 'ready', update: { observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.3', latestVersion: null, lastCheckAt: r.now() } });
      await r.queueTitling();
      const run = (await r.claim(runner.token)).run;
      const replacement = await r.start('mini', bearer(), true);
      expect((await r.asSession(`/api/runners/${runner.runnerId}/recredential`, { user_code: replacement.user_code })).status).toBe(200);
      const listed = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
      expect(listed.runners[0]).toMatchObject({ display: 'Offline', awaitingReplacement: true, busy: null, offers: null, arch: null, version: null, channel: null, models: [], lastAttempted: { runId: run.id } });
      expect((await r.asRunner(runner.token, '/worker/lease', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId })).status).toBe(401);
      await r.asRunner(replacement.candidate, '/runners/contact', { availability: 'ready', arch: 'arm64', update: { observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.3', latestVersion: null, lastCheckAt: r.now(), updateState: { phase: 'probation', since: r.now() } } });
      expect((await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'))).runners[0]).toMatchObject({ display: 'Not ready', readiness: { state: 'unknown' } });
      await r.asSession(`/api/runners/${runner.runnerId}/remove`, {});
      expect((await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'))).runners).toEqual([]);
      expect((await r.json(r.asSession('/api/runners/removed', {}, OWNER_SUB, 'GET'))).runners[0]).toMatchObject({ display: 'Removed', busy: null, lastAttempted: { runId: run.id } });
    } finally { r.e.sqlite.close(); }
  });

  it('reviews replacement requests and keeps the same identity through the CLI device approval path', async () => {
    const r = rig();
    try {
      const runner = await r.register();
      const generic = await r.start('mini');
      expect((await r.asSession(`/api/runners/${runner.runnerId}/recredential`, { user_code: generic.user_code })).status).toBe(409);
      const wrong = await r.start('another-machine');
      expect((await r.asSession(`/api/runners/${runner.runnerId}/recredential`, { user_code: wrong.user_code })).status).toBe(409);
      expect(r.row('SELECT decision FROM device_requests WHERE user_hash = ?', await sha256Hex(wrong.user_code.replace('-', '')))).toEqual({ decision: null });
      const renamedRequest = await r.start('mini', bearer(), true);
      await r.asSession(`/api/runners/${runner.runnerId}/rename`, { name: 'renamed-mini' });
      expect((await r.asSession(`/api/runners/${runner.runnerId}/recredential`, { user_code: renamedRequest.user_code })).status).toBe(409);
      await r.asSession(`/api/runners/${runner.runnerId}/rename`, { name: 'mini' });
      const token = bearer();
      const pending = await r.json(r.post('/auth/runner/start', { name: 'mini', replace: true, machineId: 'replacement-mini', machineName: 'New mini', os: 'darwin', candidate: token }));
      expect(await r.json(r.asSession('/api/device/preview', { user_code: pending.user_code }))).toMatchObject({
        subject: 'runner', runnerName: 'mini', replacingRunnerId: runner.runnerId, machineName: 'New mini', os: 'darwin', ip: '192.0.2.10',
      });
      expect((await r.asSession('/api/device/approve-runner', { user_code: pending.user_code }, MEMBER_SUB)).status).toBe(403);
      expect(await r.json(r.asSession('/api/device/approve-runner', { user_code: pending.user_code }))).toMatchObject({ runnerId: runner.runnerId });
      r.advance(5000);
      expect(await r.poll(pending.device_code)).toMatchObject({ runnerId: runner.runnerId, name: 'mini' });
      expect(r.row('SELECT COUNT(*) AS n FROM runners')).toEqual({ n: 1 });
      expect((await r.asRunner(runner.token, '/runners/contact')).status).toBe(401);
      expect((await r.asRunner(token, '/runners/contact')).status).toBe(200);
    } finally { r.e.sqlite.close(); }
  });

  it('binds a renamed machine by identity and refuses another machine with the requested name', async () => {
    const r = rig();
    try {
      const runner = await r.register();
      const other = await r.register('other');
      await r.asSession(`/api/runners/${runner.runnerId}/rename`, { name: 'renamed-mini' });
      const body = { name: 'renamed-mini', replace: true, runnerId: runner.runnerId, machineId: 'renamed-machine', machineName: 'Mini', os: 'darwin', candidate: bearer() };
      expect((await r.post('/auth/runner/start', { ...body, name: 'other' })).status).toBe(409);
      expect((await r.post('/auth/runner/start', { ...body, runnerId: other.runnerId })).status).toBe(409);
      // A rename to another runner's name is refused with its reason.
      const taken = await r.asSession(`/api/runners/${other.runnerId}/rename`, { name: 'renamed-mini' });
      expect([taken.status, await r.json(taken)]).toEqual([409, { error: 'runner_name_taken', message: expect.stringContaining('another runner has this name') }]);
      expect(r.row('SELECT name FROM runners WHERE id = ?', other.runnerId)).toEqual({ name: 'other' });
      // Two that share a name already keep it: each is replaced by its own id, and either can be renamed.
      const twin = await r.register('twin');
      r.e.sqlite.run("UPDATE runners SET name = 'renamed-mini' WHERE id = ?", [twin.runnerId]);
      expect((await r.asRunner(twin.token, '/runners/contact')).status).toBe(200);
      expect((await r.post('/auth/runner/start', { ...body, runnerId: undefined })).status).toBe(409);
      const pending = await r.json(r.post('/auth/runner/start', body));
      expect(await r.json(r.asSession('/api/device/approve-runner', { user_code: pending.user_code }))).toMatchObject({ runnerId: runner.runnerId });
      r.advance(5000);
      expect(await r.poll(pending.device_code)).toMatchObject({ runnerId: runner.runnerId, name: 'renamed-mini' });
      expect(r.row('SELECT COUNT(*) AS n FROM runners')).toEqual({ n: 3 });
      expect((await r.asSession(`/api/runners/${twin.runnerId}/rename`, { name: 'twin' })).status).toBe(200);
    } finally { r.e.sqlite.close(); }
  });

  it('gives every control only to owner/admin and refuses revoked dashboard sessions', async () => {
    const r = rig();
    try {
      const runner = await r.register();
      await r.asRunner(runner.token, '/runners/contact', { update: { observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.3', latestVersion: null, lastCheckAt: r.now() } });
      const pending = await r.start('mini', bearer(), true);
      for (const action of ['rename', 'pause', 'resume', 'remove', 'recredential', 'update']) {
        const res = await r.asSession(`/api/runners/${runner.runnerId}/${action}`, action === 'rename' ? { name: 'renamed' } : action === 'recredential' ? { user_code: pending.user_code } : {}, MEMBER_SUB);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'not_admin' });
      }
      await expect(renameRunner(r.e.db, MEMBER, runner.runnerId, 'forbidden', r.now())).rejects.toThrow();
      for (const sub of [OWNER_SUB, ADMIN_SUB]) {
        expect((await r.asSession(`/api/runners/${runner.runnerId}/rename`, { name: `name-${sub}` }, sub)).status).toBe(200);
        expect((await r.asSession(`/api/runners/${runner.runnerId}/pause`, {}, sub)).status).toBe(200);
        expect((await r.asSession(`/api/runners/${runner.runnerId}/resume`, {}, sub)).status).toBe(200);
      }
      expect(r.row(`SELECT COUNT(*) AS n FROM runner_metadata_audit WHERE action = 'renamed'`)).toEqual({ n: 2 });
      expect((await r.asSession(`/api/runners/${runner.runnerId}/rename`, { name: `name-${ADMIN_SUB}` }, ADMIN_SUB)).status).toBe(200);
      expect(r.row(`SELECT COUNT(*) AS n FROM runner_metadata_audit WHERE action = 'renamed'`)).toEqual({ n: 2 });
      r.e.sqlite.run('UPDATE members SET revoked_at = ? WHERE id = ?', [r.now(), MEMBER]);
      expect((await r.asSession('/api/runners', {}, MEMBER_SUB, 'GET')).status).toBeGreaterThanOrEqual(400);
      expect(r.row('SELECT name FROM runners WHERE id = ?', runner.runnerId)?.name).toBe(`name-${ADMIN_SUB}`);
    } finally { r.e.sqlite.close(); }
  });
});

describe('the logins a runner uses from the list', () => {
  describe('a stored-key failure and its fallback, as a member and an administrator read them', () => {
    /** The stored key's failed run and the fallback's own failure, with the codes run detail shows each reader. */
    const failedTwice = async () => {
      const r = rig(), ids: string[] = [];
      await enterProjects(r.e.db, MEMBER, 'proj_1');
      await r.storeKey();
      const { token } = await r.register();
      await r.setAgents(KEY, OWN);
      await r.queueTitling();
      for (const _ of ['stored key', 'fallback']) { const { run } = await r.claim(token); ids.push(run.id); await r.end(token, run, NO_CREDIT); }
      const as = (sub: string) => (path: string): Promise<Json> => r.json(r.asSession(path, {}, sub, 'GET'));
      const shown = (read: ReturnType<typeof as>) => Promise.all(ids.map(async (id) => [id, (await read(`/api/projects/proj_1/runs/${id}`)).run.errorCode]));
      const member = as(MEMBER_SUB), admin = as(OWNER_SUB);
      return { ids, member, admin, memberSees: await shown(member), adminSees: await shown(admin) };
    };
    it('tells only the administrator that work was handed to a fallback', async () => {
      const { member, admin, memberSees, adminSees } = await failedTwice();
      for (const [read, sees, failed, handedOn] of [[member, memberSees, 2, undefined], [admin, adminSees, 0, 2]] as const) {
        const { summary: [titles], timeline } = await read('/api/work');
        expect([titles.failed, titles.failure?.runs ?? 0, titles.handedOn]).toEqual([failed, failed, handedOn]);
        const told = timeline.filter((run: Json) => run.failure !== null).map((run: Json) => [run.id, [run.failure.code, run.failure.fallbackQueued]]);
        expect(new Map(told)).toEqual(new Map(sees.map(([id, code]) => [id, [code, handedOn && true]])));
      }
    });
  });

  it('takes a queued retry on the newly chosen stored key and keeps the work waiting after a second refusal', async () => {
    const r = rig();
    try {
      const store = deploymentSecretStore(r.e.db, r.e.serverEnv.wrappingKey);
      await store.put('anthropic', 'sk-ant-api-fixture-initial', OWNER, r.now());
      const { token } = await r.register();
      await r.setAgents(KEY, OWN);
      const end = (run: Json) => r.end(token, run, NO_CREDIT);
      await r.queueTitling();
      await end((await r.claim(token)).run);
      await r.setAgents(KEY);
      expect((await r.claim(token)).claimed).toBe(false);
      await store.put('anthropic', 'sk-ant-api-fixture-replacement', OWNER, r.now());
      const retry = (await r.claim(token)).run;
      expect(Object.keys(retry.credentialEnv)).toHaveLength(1);
      const detail = await r.json(r.asSession(`/api/projects/proj_1/runs/${retry.id}`, {}, OWNER_SUB, 'GET'));
      expect(detail.run.payment).toEqual({ payer: 'stored', login: { name: 'anthropic', pays: 'use' } });
      await end(retry);
      expect((await r.json(r.asSession('/api/projects/proj_1/runs?status=queued', {}, OWNER_SUB, 'GET'))).rows).toHaveLength(1);
      expect((await r.claim(token)).claimed).toBe(false);
    } finally { r.e.sqlite.close(); }
  });

  it('claims queued and pulled work on the sign-in chosen while it was asking, and opens no stored object', async () => {
    for (const work of ['queued', 'pulled']) for (const chosen of ['stored', 'own']) {
      const r = rig();
      try {
        await r.storeKey();
        const { token } = await r.register();
        await r.setAgents(chosen === 'own' ? KEY : OWN);
        r.e.sqlite.run("INSERT OR IGNORE INTO logins(id,provider,kind,name,agent,sealed_name,created_at,created_by) VALUES('lg_own_claude-code','anthropic','machine-sign-in','own','claude-code',NULL,1,'t'),('lg_anthropic','anthropic',NULL,'key',NULL,'anthropic',1,'t')");
        if (work === 'queued') await r.queueTitling();
        else {
          await settingsWriter(r.e.db).setLeaf('agent.scheduled_tasks_enabled', true, OWNER, r.now());
          await capture(r.e.db, 'cards', GOTCHAS, 'proj_1', undefined, r.e.serverEnv.wrappingKey);
          await publishFixture(r.e);
        }
        r.env.blobs = new Proxy(r.env.blobs, { get: () => { throw new Error('the claim opened a stored object'); } });
        let read = false;
        r.arm((sql) => {
          if (read) { r.arm(undefined); r.e.sqlite.run('UPDATE work_entries SET login_id=?', [chosen === 'own' ? 'lg_own_claude-code' : 'lg_anthropic']); r.e.sqlite.run('UPDATE work_lists SET revision=revision+1'); }
          read = /FROM work_entries/.test(sql);
        });
        const { run } = await r.claim(token);
        expect({ work, chosen, task: run?.task, keys: Object.keys(run?.credentialEnv ?? {}).length }).toEqual({ work, chosen, task: work === 'queued' ? 'title-summary' : 'turn-cards', keys: chosen === 'own' ? 0 : 1 });
      } finally { r.e.sqlite.close(); }
    }
  });

  it('uses stored credentials for a signed-out agent once the runner chooses them', async () => {
    const r = rig();
    try {
      const key = 'sk-ant-api-fixture-runner-only';
      await deploymentSecretStore(r.e.db, r.e.serverEnv.wrappingKey).put('anthropic', key, OWNER, r.now());
      const { token } = await r.register();
      await r.queueTitling();
      const own = await r.claim(token);
      expect(own.claimed).toBe(true);
      expect(own.run.credentialEnv).toEqual({});
      await expireLeases(r.e.serverEnv, r.now() + WORKER_LEASE_MS + 1);
      await r.setAgents(KEY);
      await r.queueTitling();
      const absent = OFFERED.map(offer => ({ ...offer, authenticated: false, installed: false }));
      const absentClaim = await r.json(r.asRunner(token, '/worker/claim', { harnesses: absent, capabilities: WORKER_CAPABILITIES }));
      expect(absentClaim.claimed).toBe(false);
      expect(absentClaim.run).toBeUndefined();
      const signedOut = OFFERED.map(offer => ({ ...offer, authenticated: false, installed: true }));
      const answer = await r.json(r.asRunner(token, '/worker/claim', { harnesses: signedOut, capabilities: WORKER_CAPABILITIES }));
      expect(answer.claimed).toBe(true);
      expect(answer.run.credentialEnv).toEqual(credentialEnvFor('claude-code', key));
      // Back to the runner's own sign-in while a claim still holds the key it opened: the claim is lost, and the key stays here.
      await expireLeases(r.e.serverEnv, r.now() + WORKER_LEASE_MS + 1);
      r.arm((sql) => { if (/SET status = 'running', started_at = \?, dispatched_by = \?, leased_by = NULL, leased_runner_id/.test(sql)) r.e.sqlite.run('UPDATE work_lists SET revision=revision+1'); });
      const switched = await r.json(r.asRunner(token, '/worker/claim', { harnesses: signedOut, capabilities: WORKER_CAPABILITIES }));
      r.arm(undefined);
      expect({ claimed: switched.claimed, keyed: JSON.stringify(switched).includes(key), running: r.row("SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running'") }).toEqual({ claimed: false, keyed: false, running: { n: 0 } });
    } finally { r.e.sqlite.close(); }
  });

  it('holds stored choices with missing, incompatible or unreadable keys without falling back; fleet agrees', async () => {
    for (const state of ['missing', 'incompatible', 'unreadable'] as const) {
      const r = rig();
      try {
        const { token } = await r.register();
        const agent = state === 'incompatible' ? 'opencode' : 'claude-code';
        await r.setAgents({ agent, slot: 'anthropic', models: agent === 'opencode' ? { low: 'anthropic/claude-fixture' } : {} });
        if (state !== 'missing') await deploymentSecretStore(r.e.db, r.e.serverEnv.wrappingKey)
          .put('anthropic', state === 'incompatible' ? 'sk-ant-oat-fixture' : 'sk-ant-api-fixture', OWNER, r.now());
        const session = await r.publishForTitle();
        if (state === 'unreadable') r.e.sqlite.run("UPDATE deployment_secrets SET ciphertext = 'corrupt'");
        const offers = [{ ...offeredHarness(agent), authenticated: true }];
        await r.queueTitling(session);
        expect(await r.json(r.asRunner(token, '/worker/claim', { harnesses: offers, capabilities: WORKER_CAPABILITIES })))
          .toMatchObject({ claimed: false, reason: 'no_harness' });
        const held = `credential_unavailable:${agent}`;
        expect(r.row("SELECT held_by FROM agent_runs WHERE status = 'queued'")).toEqual({ held_by: held });
        const preview = await readTaskStartPreview(r.env, { kind: 'unrestricted' }, 'proj_1', 'title-summary', OWNER, r.now(), true);
        expect(JSON.stringify(preview)).toContain(held);
        const response = await r.asSession('/api/runners', {}, OWNER_SUB, 'GET');
        const projection = await response.json() as { runners: Array<{ readiness: { code: string } }> };
        expect(projection.runners[0]?.readiness.code).toBe('agent_unavailable');
        expect(JSON.stringify(projection)).not.toContain('sk-ant-');
      } finally { r.e.sqlite.close(); }
    }
  });

  it('keeps sign-in choices and unavailable keys private across member fleet, previews, runs and approvals', async () => {
    const r = rig();
    try {
      await enterProjects(r.e.db, MEMBER, 'proj_1');
      const { token } = await r.register();
      await r.setAgents(KEY);
      await r.queueTitling();
      await r.claim(token);
      const id = String(r.row("SELECT id FROM agent_runs WHERE status = 'queued'")!.id);
      const held = 'credential_unavailable:claude-code';
      const admin = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
      expect(admin.runners[0].readiness.reason).toContain('needs a login this server can open');
      expect(admin.queue.reasons).toContainEqual({ reason: 'credential_unavailable', count: 1 });
      const member = await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'));
      // Not ready, as the administrator reads it, without saying it is a key that is missing.
      expect([member.runners[0].readiness.state, member.runners[0].readiness.code]).toEqual([admin.runners[0].readiness.state, 'agent_unavailable']);
      for (const fact of ['credential_unavailable', 'anthropic', 'queue']) expect(JSON.stringify(member)).not.toContain(fact);
      for (const route of ['/api/tasks/start?project=proj_1&task=canopy-map', '/api/projects/proj_1/runs', `/api/projects/proj_1/runs/${id}`]) {
        const memberResponse = await r.asSession(route, {}, MEMBER_SUB, 'GET');
        expect(memberResponse.status).toBe(200);
        const member = await r.json(memberResponse);
        expect(JSON.stringify(member)).not.toContain('credential_unavailable');
        const admin = await r.json(r.asSession(route, {}, OWNER_SUB, 'GET'));
        expect(JSON.stringify(admin)).toContain(held);
      }
      const queuedRows = async (sub: string) => {
        const listed = await r.json(r.asSession('/api/projects/proj_1/runs?status=queued', {}, sub, 'GET'));
        const detail = await r.json(r.asSession(`/api/projects/proj_1/runs/${id}`, {}, sub, 'GET'));
        return [listed.rows.find((row: Json) => row.id === id), detail.run];
      };
      for (const row of await queuedRows(MEMBER_SUB)) {
        expect({ heldBy: row.heldBy, waitReason: row.waitReason }).toEqual({ heldBy: 'worker', waitReason: 'worker' });
        expect(row.taskQueued).toBe(1);
        expect(row).toHaveProperty('waitingSince');
      }
      for (const row of await queuedRows(OWNER_SUB)) expect({ heldBy: row.heldBy, waitReason: row.waitReason }).toEqual({ heldBy: held, waitReason: held });
      expect((await r.asSession('/api/diagnostics', {}, MEMBER_SUB, 'GET')).status).toBe(403);
    } finally { r.e.sqlite.close(); }
  });

});

describe('work that needs an agent when the agent chosen first cannot run', () => {

  it('answers a member the administrator’s standing, without whose sign-in or key it uses', async () => {
    const r = rig();
    try {
      await r.storeKey();
      await enterProjects(r.e.db, MEMBER, 'proj_1');
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      await r.json(r.asRunner(token, '/worker/claim', { harnesses: [{ ...offeredHarness('claude-code'), authenticated: false, unavailableReason: 'login_missing',
        signInFailure: { name: 'Claude Code', source: 'own', hint: 'Run claude, then /login.' } }], capabilities: WORKER_CAPABILITIES }));
      const held = async (sub: string) => ((await r.json(r.asSession('/api/projects/proj_1/runs?status=queued', {}, sub, 'GET'))).rows as Json[])[0]?.heldBy;
      expect([await held(OWNER_SUB), await held(MEMBER_SUB)]).toEqual(['agent_signed_out:claude-code', 'worker']);
      const read = async (sub: string) => ((await r.json(r.asSession('/api/runners', {}, sub, 'GET'))).runners as Json[])[0]!;
      const learning = (runner: Json) => (runner.agentWork as Json[]).find((standing) => standing.task === 'extract-curate');
      // Signed out on its own sign-in: the administrator reads why; a member reads the same answer without it.
      const owner = await read(OWNER_SUB), member = await read(MEMBER_SUB);
      expect(learning(owner)?.passed).toEqual([expect.objectContaining({ reason: 'agent_signed_out:claude-code' })]);
      expect([member.readiness.state, member.readiness.code, learning(member)?.next, learning(member)?.passed]).toEqual([owner.readiness.state, 'agent_unavailable', null, []]);
      expect(JSON.stringify(member.agentWork)).not.toMatch(/sign-in|signed_out|stored/);
      const signIn = /authenticated|login/i;
      expect(JSON.stringify(owner.offers)).toMatch(signIn);
      expect(member.offers).toEqual([expect.objectContaining({ id: 'claude-code', profile: expect.anything() })]);
      expect(JSON.stringify(member.offers)).not.toMatch(signIn);
      // Paid by the stored key, it can run: both read it ready, and only the administrator reads who pays.
      await r.setAgents(KEY);
      expect([(await read(OWNER_SUB)).readiness.state, learning(await read(OWNER_SUB))]).toEqual(['ready', expect.objectContaining({ next: 'claude-code', payer: 'stored' })]);
      const paid = await read(MEMBER_SUB);
      expect([paid.readiness.state, learning(paid)?.next, learning(paid)?.payer]).toEqual(['ready', 'claude-code', undefined]);
      // Once removed, its record tells a member as little.
      await r.json(r.asSession(`/api/runners/${runnerId}/remove`, {}));
      const removed = async (sub: string) => JSON.stringify((await r.json(r.asSession('/api/runners/removed', {}, sub, 'GET'))).runners[0].offers);
      expect(await removed(OWNER_SUB)).toMatch(signIn);
      expect(await removed(MEMBER_SUB)).toContain('claude-code');
      expect(await removed(MEMBER_SUB)).not.toMatch(signIn);
    } finally { r.e.sqlite.close(); }
  });
});
