import { runningEnv as sqliteEnv } from './helpers/running-env.js';
let updateOrder = 0;
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { credentialEnvFor } from '@goondocks/myco-shared/harness-providers';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { readTaskStartPreview } from '@myco-server-worker/read/task-start.js';
import { readFleetProjection } from '@myco-server-worker/db/runs/fleet.js';
import { readWorkNow } from '@myco-server-worker/read/work-now.js';
import { QUEUE_REASON_WORDS } from '@goondocks/myco-shared/runner-fleet';
import { readSetupProgress } from '@myco-server-worker/db/identity/setup.js';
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
import { describe, expect, it, spyOn } from 'bun:test';
import { failingStatement } from './helpers/store-faults.js';
import { CODEX_DEFAULTS_CAPABILITY, WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { createServer } from '@myco-server-worker/pipeline.js';
import { ROUTES } from '@myco-server-worker/routes.js';
import { FOREIGN_LINEAGE_REVOKER, HARNESS_MEMBER_ID, PROJECT_HEADER, SERVER_SCHEMA_VERSION, WORKER_LEASE_MS } from '@myco-server-worker/constants.js';
import { DEVICE_TTL_MS } from '@myco-server-worker/auth/device.js';
import { RUNNER_TOKEN_REFRESH_WINDOW_MS } from '@myco-server-worker/auth/runners.js';
import { claimNextRun, expireLeases } from '@myco-server-worker/core/harness.js';
import { workerLiveness } from '@myco-server-worker/db/runs/status.js';
import { commit } from '@myco-server-worker/db/index.js';
import { runnerOperations } from '@myco-server-worker/core/runner-operations.js';
import { servedAs } from '@myco-server-worker/core/server-updates.js';
import { runnerContactWrite, runnerObservation, readWorkerFleet, pruneWorkerContacts, WORKER_CONTACT_RETENTION_MS } from '@myco-server-worker/core/worker-contacts.js';
import { TASK_TIERS } from '@myco-server-worker/core/task-catalogue.js';
import { titleSession } from '@myco-server-worker/core/titling.js';
import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { prepareRecoveredTenant } from '@myco-server-worker/core/recovered-tenant.js';
import { renameRunner, controlRunner, registerRunner, RUNNER_LINEAGE_IDLE_MS } from '@myco-server-worker/auth/runners.js';
import { runnerWriteStore, RunnerWriteRefused } from '@myco-server-worker/auth/write-authority-store.js';
import { issueMemberToken } from './helpers/member-token.js';
import { enterProjects } from './helpers/projects.js';
import { toBase64Url } from '@myco-server-worker/base64.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { capture, GOTCHAS } from './helpers/learning-stages.ts';
import { insertFixtureEvents, PROTOCOL, publishFixture, memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { setAgents, type Listed } from './helpers/agents-list.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import { mkdtempSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorker } from '@myco/runner/loop.js';
import { RUNNER_CONTACT_PATH } from '@myco/runner/runner-routes.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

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
  it('names the runner on the approval, binds the client\'s candidate at the approval, and mints nothing at the poll', async () => {
    const r = rig();
    try {
      const started = await r.start('homelab-mini');
      expect(started).toMatchObject({ verification_uri: 'https://s/device', verification_uri_complete: `https://s/device?code=${started.user_code}`, interval: 5 });
      const stored = JSON.stringify(r.e.sqlite.query('SELECT * FROM device_requests').all());
      for (const secret of [started.candidate, started.device_code, started.user_code]) expect(stored).not.toContain(secret);
      expect(r.row('SELECT subject, runner_name, candidate_hash FROM device_requests')).toEqual({ subject: 'runner', runner_name: 'homelab-mini', candidate_hash: await sha256Hex(started.candidate) });

      expect(await r.json(r.asSession('/api/device/preview', { user_code: started.user_code })))
        .toMatchObject({ subject: 'runner', runnerName: 'homelab-mini', scope: 'runner', machineName: 'Mac mini', os: 'darwin' });
      expect(await r.poll(started.device_code)).toEqual({ error: 'authorization_pending' });
      // A member sign-in's approval and poll never take a runner request.
      expect((await r.asSession('/api/device/approve', { user_code: started.user_code })).status).toBe(409);
      expect(await r.json(r.post('/auth/device/poll', { device_code: started.device_code }))).toEqual({ error: 'invalid_grant' });

      const approved = await r.json(r.asSession('/api/device/approve-runner', { user_code: started.user_code }, ADMIN_SUB));
      const runnerId = String(approved.runnerId);
      expect(runnerId).toMatch(/^rn_/);
      expect(approved).toEqual({ approved: true, runnerId });
      expect(r.row('SELECT name, state, credential_epoch, created_by_member FROM runners')).toEqual({ name: 'homelab-mini', state: 'enabled', credential_epoch: 1, created_by_member: ADMIN });
      expect(r.row('SELECT token_hash, epoch FROM runner_credentials')).toEqual({ token_hash: await sha256Hex(started.candidate), epoch: 1 });
      expect(r.row('SELECT action, actor_member FROM runner_audit')).toEqual({ action: 'registered', actor_member: ADMIN });
      expect(r.row('SELECT decision, subject FROM device_decision_audit')).toEqual({ decision: 'approved', subject: 'runner' });
      // The registration made no member, no member credential and no machine claim.
      expect(r.row('SELECT COUNT(*) AS n FROM member_credentials')).toEqual({ n: 0 });
      expect(r.row(`SELECT COUNT(*) AS n FROM machine_claims`)).toEqual({ n: 0 });

      r.advance(5000);
      const polled = await r.poll(started.device_code);
      expect(polled).toEqual({ registered: true, runnerId, name: 'homelab-mini', deploymentId: r.row(`SELECT value FROM schema_meta WHERE key = 'deployment_id'`)!.value });
      // Once it is approved nobody is told to slow down, however soon they ask again.
      expect(await r.poll(started.device_code)).toEqual(polled);
      expect(r.row('SELECT COUNT(*) AS n FROM runner_credentials')).toEqual({ n: 1 });

      // A client that lost the poll's answer recovers its registration with the candidate it already holds.
      const contact = await r.json(r.asRunner(started.candidate, '/runners/contact', { machineId: 'mini-1', os: 'darwin', version: '2.0.0' }));
      expect(contact).toMatchObject({ persisted: true, schemaVersion: SERVER_SCHEMA_VERSION, runner: { id: runnerId, name: 'homelab-mini', state: 'enabled' }, credential: { id: r.row('SELECT id FROM runner_credentials')!.id } });
      // It says what the server is: how it is updated, and the release it runs. A source build names none.
      expect([contact.target, 'release' in contact]).toEqual(['cloudflare', false]);
      const { id: credentialId, expires_at: expiresAt } = r.row('SELECT id, expires_at FROM runner_credentials')!;
      expect(await runnerOperations.contact({ db: r.env.db, runnerId, credentialId, expiresAt, deploymentId: polled.deploymentId, serving: servedAs(r.env, '2.0.0-alpha.9'), now: r.now() },
        { machineId: null, os: null, version: null, readiness: null, update: undefined })).toMatchObject({ serving: { target: 'cloudflare', release: '2.0.0-alpha.9' } });

      // The request is spent: a second approval registers nothing.
      expect((await r.asSession('/api/device/approve-runner', { user_code: started.user_code })).status).toBe(409);
      expect(r.row('SELECT COUNT(*) AS n FROM runners')).toEqual({ n: 1 });
    } finally { r.e.sqlite.close(); }
  });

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

  it('names the machine a registration was approved for, to every member, with or without a contact, and moves it only on an approved replacement', async () => {
    const r = rig();
    try {
      const machineOf = async (path: string) => ((await r.json(r.asSession(path, null, MEMBER_SUB, 'GET'))).runners as Array<{ machineId: string | null }>)[0]?.machineId;
      const candidate = bearer();
      const started = await r.json(r.post('/auth/runner/start', { name: 'mini', machineId: 'mini_a1', machineName: 'Mac mini', os: 'darwin', candidate }));
      const { runnerId } = await r.json(r.asSession('/api/device/approve-runner', { user_code: started.user_code }));
      expect(await machineOf('/api/runners')).toBe('mini_a1');
      // A contact reporting another id, and then no contact at all, leave the registration's machine as approved.
      await r.json(r.asRunner(candidate, '/runners/contact', { machineId: 'mini_other' }));
      r.e.sqlite.run('DELETE FROM runner_contacts');
      expect(await machineOf('/api/runners')).toBe('mini_a1');
      const replacing = await r.json(r.post('/auth/runner/start', { name: 'mini', machineId: 'mini_b2', machineName: 'Mac mini', os: 'darwin', candidate: bearer(), replace: true }));
      expect((await r.asSession(`/api/runners/${String(runnerId)}/recredential`, { user_code: replacing.user_code })).status).toBe(200);
      expect(await machineOf('/api/runners')).toBe('mini_b2');
      // A server from before the registration carried the id approves the same way and leaves it unset or as it was:
      // the approval record still names the machine.
      r.e.sqlite.run('UPDATE runners SET machine_id = NULL WHERE id = ?', [String(runnerId)]);
      expect(await machineOf('/api/runners')).toBe('mini_b2');
      r.e.sqlite.run(`UPDATE runners SET machine_id = 'mini_a1' WHERE id = ?`, [String(runnerId)]);
      expect(await machineOf('/api/runners')).toBe('mini_b2');
      expect((await r.asSession(`/api/runners/${String(runnerId)}/remove`, {})).status).toBe(200);
      expect(await machineOf('/api/runners/removed')).toBe('mini_b2');
    } finally { r.e.sqlite.close(); }
  });
});

describe('a runner-only machine', () => {
  it('leaves queued work untouched and reports schema skew once while it keeps contacting an older Deployment', async () => {
    const r = rig();
    try {
      const { token } = await r.register('mini');
      await r.queueTitling();
      const stopping = new AbortController();
      const lines: string[] = [];
      const olderSchema = SERVER_SCHEMA_VERSION - 1;
      let contacts = 0;
      let claims = 0;
      const held = await runWorker({
        serverUrl: 'https://s', token, lockDir: null, runRoot: removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-runner-skew-'))),
        pollIdleMs: 1, only: ['claude-code'], log: line => { lines.push(line); },
        signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(2_000)]), contactBody: () => ({ os: 'linux' }),
        fetchImpl: (async (input, init) => {
          const route = new URL(String(input)).pathname;
          const answer = await r.asRunner(token, route, JSON.parse(String(init?.body)));
          if (route === RUNNER_CONTACT_PATH) {
            if (++contacts === 3) stopping.abort();
            return Response.json({ ...await r.json(answer), schemaVersion: olderSchema }, { headers: answer.headers });
          }
          if (route === '/worker/claim') { claims++; stopping.abort(); }
          return answer;
        }) as typeof fetch,
      });
      expect(held).toEqual({ driven: 0, refused: null });
      expect(contacts).toBe(3);
      expect(claims).toBe(0);
      expect(lines).toEqual([`The Deployment serves schema ${olderSchema} and this runner requires schema ${SERVER_SCHEMA_VERSION}. Run myco server update --target cloudflare on the machine that manages it.`]);
      // The people looking at it are told the same: on its row, and as the reason the work waits.
      const fleet = await r.json(r.asSession('/api/runners', null, OWNER_SUB, 'GET'));
      expect(fleet.runners[0]).toMatchObject({ display: 'Not ready', readiness: { code: 'incompatible',
        reason: 'Newer than its server, so it takes no work. Run myco server update --target cloudflare on the machine that manages it.' } });
      expect((await readFleetProjection(r.env, { kind: 'unrestricted' }, r.now())).queue.reasons).toEqual([{ reason: 'server_behind', count: 1 }]);
      expect((await readWorkNow(r.env, { kind: 'unrestricted' }, { kind: 'unrestricted' }, r.now(), true)).waiting).toContainEqual(expect.objectContaining({ why: QUEUE_REASON_WORDS.server_behind }));
      expect(r.row('SELECT status, error FROM agent_runs')).toEqual({ status: 'queued', error: null });
      expect(r.row('SELECT COUNT(*) AS n FROM agent_run_attempts')).toEqual({ n: 0 });
    } finally { r.e.sqlite.close(); }
  });

  it('claims, runs and closes a title-summary run with no membership: its run is handed no stored login, and history names the runner', async () => {
    const r = rig();
    try {
      const retiredLeaf = 'agent.harnesses.claude-code.credential';
      r.e.sqlite.run('INSERT INTO deployment_settings (leaf,value,updated_at,updated_by) VALUES (?,?,?,?)',
        [retiredLeaf, JSON.stringify('deployment'), r.now(), OWNER]);
      const settings = await r.asSession('/api/settings', null, OWNER_SUB, 'GET');
      expect(settings.status).toBe(200);
      expect((await r.json(settings)).leaves.some((entry: { leaf: string }) => entry.leaf === retiredLeaf)).toBe(false);
      const { token, runnerId } = await r.register('mini');
      await r.queueTitling();
      const opened: string[] = [];
      r.arm((sql) => { if (/ciphertext/.test(sql)) opened.push(sql); });
      const claimed = await r.claim(token);
      r.arm(undefined);
      expect(opened).toEqual([]);
      expect(claimed).toMatchObject({ persisted: true, claimed: true, run: { task: 'title-summary', credentialEnv: {} } });
      const run = claimed.run;
      expect(r.row('SELECT leased_by, leased_runner_id, status FROM agent_runs WHERE id = ?', run.id)).toEqual({ leased_by: null, leased_runner_id: runnerId, status: 'running' });
      expect(r.row('SELECT owner_kind, runner_id, attempt_id FROM agent_run_attempts WHERE run_id = ?', run.id)).toEqual({ owner_kind: 'runner', runner_id: runnerId, attempt_id: run.attemptId });

      const material = await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material', project: 'proj_1' });
      expect(JSON.parse(material.result.content[0].text).session_id).toBe('s1');
      await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'Add a retry to the runner', summary: 'The runner gained a retry.' });
      await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'titled one session' });

      expect(await r.json(r.asRunner(token, '/worker/lease', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId }))).toMatchObject({ persisted: true, held: true });
      // A runner names its attempt; a renewal without one is no renewal.
      expect(await r.json(r.asRunner(token, '/worker/lease', { projectId: 'proj_1', runId: run.id }))).toMatchObject({ persisted: true, held: false });
      expect((await workerLiveness(r.e.db, r.now())).workersBusy).toBe(1);
      expect(await r.json(r.asRunner(token, '/worker/end', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, status: 'completed' })))
        .toEqual({ persisted: true, ended: true, status: 'completed' });
      expect(r.row('SELECT status, error, leased_runner_id FROM agent_runs WHERE id = ?', run.id)).toEqual({ status: 'completed', error: null, leased_runner_id: runnerId });
      expect(r.row('SELECT title FROM sessions WHERE session_id = ?', 's1')).toEqual({ title: 'Add a retry to the runner' });
      expect((await getRunDetail(r.e.db, { projectId: 'proj_1' }, run.id, r.now(), OWNER))?.run.worker).toMatchObject({ runner: { id: runnerId, name: 'mini' }, member: null, machineName: 'mini' });
      expect(r.row('SELECT COUNT(*) AS n FROM members WHERE id NOT IN (SELECT id FROM members WHERE id LIKE ? OR id IN (?, ?, ?))', 'mem_machine_%', 'mem_anon', 'mem_m', HARNESS_MEMBER_ID)).toEqual({ n: 0 });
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

  it('drains on pause: no new claim, while the held attempt renews and ends; resume takes work again', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      await r.queueTitling();
      const { run } = await r.claim(token);
      const paused = await r.json(r.asSession(`/api/runners/${runnerId}/pause`, {}));
      expect(paused).toMatchObject({ changed: true, runner: { state: 'paused' } });
      expect((await r.asSession(`/api/runners/${runnerId}/pause`, {}, MEMBER_SUB)).status).toBe(403);
      expect(await r.claim(token)).toMatchObject({ claimed: false, reason: 'paused' });
      expect(await r.json(r.asRunner(token, '/worker/lease', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId }))).toMatchObject({ held: true });
      expect(await r.json(r.asRunner(token, '/runners/contact', {}))).toMatchObject({ runner: { state: 'paused' } });
      expect(await r.json(r.asRunner(token, '/worker/end', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, status: 'failed' }))).toMatchObject({ ended: true });
      expect(await r.json(r.asSession(`/api/runners/${runnerId}/resume`, {}))).toMatchObject({ changed: true, runner: { state: 'enabled' } });
      expect(await r.claim(token)).toMatchObject({ claimed: true });
      expect(r.e.sqlite.query('SELECT action, actor_member FROM runner_audit ORDER BY revision').all()).toEqual([
        { action: 'registered', actor_member: OWNER }, { action: 'paused', actor_member: OWNER }, { action: 'resumed', actor_member: OWNER },
      ]);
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

  it('refuses every write of the core claim under the runner write guard once the presenting credential is revoked', async () => {
    const r = rig();
    try {
      const { runnerId } = await r.register();
      await r.queueTitling();
      const credentialId = r.row('SELECT id FROM runner_credentials')!.id as string;
      r.e.sqlite.run(`UPDATE runner_credentials SET revoked_at = ?, revoked_by = 'test' WHERE id = ?`, [r.now(), credentialId]);
      const guarded = { ...r.e.serverEnv, db: runnerWriteStore(r.e.db, { credentialId, expiry: 'live', clock: r.now }) };
      await expect(claimNextRun(guarded, { principal: { kind: 'runner', runnerId, credentialId, machineId: null }, harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: r.now() }))
        .rejects.toBeInstanceOf(RunnerWriteRefused);
      expect(r.row(`SELECT status, dispatched_by FROM agent_runs WHERE task = 'title-summary'`)).toEqual({ status: 'queued', dispatched_by: null });
      expect(r.row('SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ?', HARNESS_MEMBER_ID)).toEqual({ n: 0 });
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

describe('the lease lifecycle of a runner', () => {
  it('requeues a lapsed runner lease with a fresh attempt, names the runner in the fleet, and files step pages only under that runner', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register('mini');
      await r.queueTitling();
      const first = (await r.claim(token)).run;
      const fleet = await readWorkerFleet(r.e.db, { kind: 'unrestricted' }, r.now());
      expect(fleet.find((row) => row.runner !== null)).toMatchObject({ credentialId: runnerId, runner: { id: runnerId, name: 'mini' }, busy: { runId: first.id }, eligible: true, recent: true });
      // A legacy worker presenting the same machine as the runner's attempt files nothing under it.
      const member = await issueMemberToken(r.e.db, { memberId: ADMIN, machineId: 'mini-1' }, r.now());
      r.e.sqlite.run(`UPDATE agent_run_attempts SET machine_id = 'mini-1' WHERE run_id = ?`, [first.id]);
      const page = { projectId: 'proj_1', runId: first.id, attemptId: first.attemptId, page: 0, pages: 1, total: 0, overflow: 0, unrecognized: { total: 0, shapes: {} }, steps: [] };
      expect(await r.json(r.post('/worker/steps', page, memberHeaders(member.token)))).toMatchObject({ error: 'unauthorized' });
      expect(await r.json(r.asRunner(token, '/worker/steps', page))).toMatchObject({ persisted: true, stored: true });

      r.advance(WORKER_LEASE_MS + 1);
      expect(await r.json(r.asRunner(token, '/worker/lease', { projectId: 'proj_1', runId: first.id, attemptId: first.attemptId }))).toMatchObject({ persisted: true, held: false });
      expect(await expireLeases(r.e.serverEnv, r.now())).toBe(1);
      const second = (await r.claim(token)).run;
      expect(second.id).toBe(first.id);
      expect(second.attemptId).not.toBe(first.attemptId);
      expect(r.e.sqlite.query('SELECT owner_kind, runner_id FROM agent_run_attempts WHERE run_id = ? ORDER BY claimed_at').all(first.id))
        .toEqual([{ owner_kind: 'runner', runner_id: runnerId }, { owner_kind: 'runner', runner_id: runnerId }]);
      // The requeue retired the first attempt's run token with its lease: it authenticates nothing.
      expect(await r.asRun(first.runToken, '', {}, 'tools/list')).toEqual({ error: 'unauthorized' });
    } finally { r.e.sqlite.close(); }
  });

  it('expires pending registrations and drops runner reports on recovery, and revokes every runner credential on a fork', async () => {
    const r = rig();
    try {
      const { token } = await r.register();
      await r.json(r.asRunner(token, '/runners/contact', { machineId: 'mini-1' }));
      const pending = await r.start('next');
      r.e.sqlite.run('UPDATE deployment_ownership SET setup_completed_at = 7');
      await prepareRecoveredTenant(r.e.db, 'replacement', r.now());
      // The same Deployment keeps its completed Get started; a fork is a different Deployment and has not completed it.
      expect(r.row('SELECT setup_completed_at AS at FROM deployment_ownership')).toEqual({ at: 7 });
      expect(r.row('SELECT COUNT(*) AS n FROM runner_contacts')).toEqual({ n: 0 });
      expect((await r.asSession('/api/device/approve-runner', { user_code: pending.user_code })).status).toBe(409);
      expect((await r.asRunner(token, '/runners/contact', {})).status).toBe(200);
      await prepareRecoveredTenant(r.e.db, 'fork', r.now());
      expect(r.row('SELECT setup_completed_at AS at FROM deployment_ownership')).toEqual({ at: null });
      expect(r.row('SELECT COUNT(*) AS n FROM runner_credentials WHERE revoked_at IS NULL')).toEqual({ n: 0 });
      expect((await r.asRunner(token, '/runners/contact', {})).status).toBe(401);
    } finally { r.e.sqlite.close(); }
  });
});

describe('the guards that decide a runner\'s authority', () => {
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

  it('authenticates an expired runner credential only on rotation inside its idle bound, and refuses revoked or older-epoch credentials generically', async () => {
    const genericRefusal = async (reply: Promise<Response>) => {
      const response = await reply;
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'unauthorized' });
    };
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      r.e.sqlite.run('UPDATE runner_credentials SET expires_at = ? WHERE runner_id = ?', [r.now() - 1, runnerId]);
      await genericRefusal(r.asRunner(token, '/runners/contact', {}));
      await genericRefusal(r.asRunner(token, '/worker/claim', {}));
      expect(await r.json(r.asRunner(token, '/runners/rotate', { candidate: bearer() }))).toMatchObject({ persisted: true, rotated: true });
      const fresh = rig();
      try {
        const lapsed = await fresh.register();
        fresh.e.sqlite.run('UPDATE runner_credentials SET expires_at = ?, issued_at = ? WHERE runner_id = ?', [fresh.now() - 1, fresh.now() - RUNNER_LINEAGE_IDLE_MS, lapsed.runnerId]);
        await genericRefusal(fresh.asRunner(lapsed.token, '/runners/rotate', { candidate: bearer() }));
        expect(fresh.row('SELECT COUNT(*) AS n FROM runner_credentials')).toEqual({ n: 1 });
      } finally { fresh.e.sqlite.close(); }
      const stale = rig();
      try {
        const moved = await stale.register();
        stale.e.sqlite.run('UPDATE runners SET credential_epoch = 2, revision = revision + 1 WHERE id = ?', [moved.runnerId]);
        expect(stale.row('SELECT revoked_at FROM runner_credentials')).toEqual({ revoked_at: null });
        await genericRefusal(stale.asRunner(moved.token, '/runners/contact', {}));
        await genericRefusal(stale.asRunner(moved.token, '/runners/rotate', { candidate: bearer() }));
        const revoked = await stale.register('revoked');
        stale.e.sqlite.run("UPDATE runner_credentials SET revoked_at = ?, revoked_by = 'test' WHERE runner_id = ?", [stale.now(), revoked.runnerId]);
        await genericRefusal(stale.asRunner(revoked.token, '/runners/contact', {}));
      } finally { stale.e.sqlite.close(); }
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

  it('answers a registration that loses a race for the same request as not committed, leaving nothing behind', async () => {
    const r = rig();
    try {
      await r.start();
      const requestId = r.row('SELECT id FROM device_requests WHERE subject = ?', 'runner')!.id as string;
      r.e.sqlite.run(`INSERT INTO runners (id, name, state, credential_epoch, revision, labels, created_at, created_by_member, registration_id)
        VALUES ('rn_other', 'another-name', 'enabled', 1, 1, '[]', ?, ?, ?)`, [r.now(), OWNER, requestId]);
      expect(await registerRunner(r.e.db, OWNER, requestId, 'h', r.now())).toBeNull();
      expect({ runners: r.row('SELECT COUNT(*) AS n FROM runners'), decided: r.row('SELECT COUNT(*) AS n FROM device_requests WHERE decision IS NOT NULL') })
        .toEqual({ runners: { n: 1 }, decided: { n: 0 } });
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

describe('the stored lease owner', () => {
  it('admits one owner class on a run, a runner lease only with that runner\'s credential, and an attempt keeps its owner', async () => {
    const r = rig();
    try {
      const a = await r.register('mini');
      const b = await r.register('vm');
      await r.queueTitling();
      const { run } = await r.claim(a.token);
      const otherCredential = r.row('SELECT id FROM runner_credentials WHERE runner_id = ?', b.runnerId)!.id;
      expect(() => r.e.sqlite.run(`UPDATE agent_runs SET leased_by = 'mt_x' WHERE id = ?`, [run.id])).toThrow(/one lease owner class/);
      expect(() => r.e.sqlite.run(`UPDATE agent_runs SET leased_runner_credential_id = ? WHERE id = ?`, [otherCredential, run.id])).toThrow(/one lease owner class/);
      expect(() => r.e.sqlite.run(`UPDATE agent_runs SET leased_runner_credential_id = NULL WHERE id = ?`, [run.id])).toThrow(/one lease owner class/);
      expect(() => r.e.sqlite.run(`UPDATE agent_run_attempts SET runner_id = ? WHERE run_id = ?`, [b.runnerId, run.id])).toThrow(/keeps the owner/);
      expect(() => r.e.sqlite.run(`UPDATE runners SET state = 'enabled' WHERE id = ?`, [a.runnerId])).not.toThrow();
      await r.json(r.asSession(`/api/runners/${a.runnerId}/remove`, {}));
      expect(() => r.e.sqlite.run(`UPDATE runners SET state = 'enabled' WHERE id = ?`, [a.runnerId])).toThrow(/stays removed/);
      expect(() => r.e.sqlite.run(`DELETE FROM runners WHERE id = ?`, [a.runnerId])).toThrow(/never deleted/);
    } finally { r.e.sqlite.close(); }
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

  it('writes one receipt per transition: the losing control of a race records nothing', async () => {
    for (const control of ['pause', 'remove'] as const) {
      const r = rig();
      try {
        const { runnerId } = await r.register();
        const outcomes = await Promise.all([controlRunner(r.e.db, OWNER, runnerId, control, r.now()), controlRunner(r.e.db, ADMIN, runnerId, control, r.now())]);
        expect({ control, changed: outcomes.map((o) => o?.changed).sort() }).toEqual({ control, changed: [false, true] });
        const winner = outcomes[0]!.changed ? OWNER : ADMIN;
        const action = control === 'pause' ? 'paused' : 'removed';
        expect({ control, receipts: r.e.sqlite.query('SELECT actor_member, revision FROM runner_audit WHERE runner_id = ? AND action = ?').all(runnerId, action) })
          .toEqual({ control, receipts: [{ actor_member: winner, revision: 2 }] });
      } finally { r.e.sqlite.close(); }
    }
  });

  it('names the executor of every attempt, so a requeue keeps the runner that took the earlier one', async () => {
    const r = rig();
    try {
      const a = await r.register('first-runner');
      const b = await r.register('second-runner');
      await r.queueTitling();
      const first = (await r.claim(a.token)).run;
      r.advance(WORKER_LEASE_MS + 1);
      expect(await expireLeases(r.e.serverEnv, r.now())).toBe(1);
      expect((await r.claim(b.token)).run.id).toBe(first.id);
      r.advance(WORKER_LEASE_MS + 1);
      expect(await expireLeases(r.e.serverEnv, r.now())).toBe(1);
      const member = await issueMemberToken(r.e.db, { memberId: ADMIN, machineId: 'm_admin' }, r.now());
      const past = await issueMemberToken(r.e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, r.now());
      r.e.sqlite.run("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,machine_id,claimed_at,owner_kind) VALUES('proj_1',?,?,?,?,?,'member')",
        [first.id, past.tokenId, member.tokenId, 'm_admin', r.now()]);
      const detail = (await getRunDetail(r.e.db, { projectId: 'proj_1' }, first.id, r.now(), OWNER))!;
      expect(detail.attempts.map((attempt) => attempt.executor)).toEqual([
        { kind: 'runner', runnerId: a.runnerId, name: 'first-runner' },
        { kind: 'runner', runnerId: b.runnerId, name: 'second-runner' },
        { kind: 'legacy-worker', memberId: ADMIN },
      ]);
    } finally { r.e.sqlite.close(); }
  });
});

describe('runner update commands', () => {
  it('returns the stored order for stale, duplicate and legacy metadata while keeping contact version', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      const update = { observedOrder: 2, channel: 'alpha', currentVersion: '2.0.0-alpha.2', latestVersion: null, lastCheckAt: r.now() };
      expect(await r.json(r.asRunner(token, '/runners/contact', { version: update.currentVersion, update }))).toMatchObject({ updateRecorded: true, observedOrder: 2 });
      const before = r.row('SELECT * FROM runner_update_reports WHERE runner_id = ?', runnerId);
      for (let i = 0; i < 6; i++) {
        expect(await r.json(r.asRunner(token, '/runners/contact', { version: update.currentVersion, update })))
          .toMatchObject({ updateRecorded: true, observedOrder: 2 });
        expect(r.row('SELECT * FROM runner_update_reports WHERE runner_id = ?', runnerId)).toEqual(before);
      }
      for (const observedOrder of [1, 2, undefined]) {
        expect(await r.json(r.asRunner(token, '/runners/contact', { version: '2.0.0-alpha.1', update: { ...update, observedOrder, currentVersion: '2.0.0-alpha.1' } })))
          .toMatchObject({ persisted: true, updateRecorded: false, observedOrder: 2 });
      }
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: { ...update, updateState: { phase: 'updating', since: r.now() } } })))
        .toMatchObject({ updateRecorded: false, observedOrder: 2 });
      expect(r.row('SELECT current_version, observed_order FROM runner_update_reports WHERE runner_id = ?', runnerId))
        .toEqual({ current_version: update.currentVersion, observed_order: 2 });
      expect(r.row('SELECT version FROM runner_contacts WHERE runner_id = ?', runnerId)).toEqual({ version: '2.0.0-alpha.1' });
    } finally { r.e.sqlite.close(); }
  });

  const report = (at: number, lastResult?: Record<string, unknown>) => ({ observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.2', latestVersion: '2.0.0-alpha.3', lastCheckAt: at, ...(lastResult === undefined ? {} : { lastResult }) });

  it('declares administration, refuses a member, audits each acceptance and delivers one command until its matching outcome', async () => {
    const route = ROUTES.find((entry) => entry.path === '/api/runners/{runnerId}/update');
    expect(route).toMatchObject({ auth: 'session', authority: 'admin', authorization: { resource: 'runner', action: 'admin' } });
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      const path = `/api/runners/${runnerId}/update`;
      expect((await r.asSession(path, {})).status).toBe(409);
      expect(await r.json(r.asRunner(token, '/runners/contact', { version: '2.0.0-alpha.2', update: report(r.now()) }))).toMatchObject({ persisted: true, updateRequest: null });
      expect((await r.asSession(path, {}, MEMBER_SUB)).status).toBe(403);
      expect(r.row('SELECT COUNT(*) AS n FROM runner_update_requests')).toEqual({ n: 0 });
      const asked = await r.json(r.asSession(path, {}, ADMIN_SUB));
      expect(asked).toMatchObject({ requested: true, updateRequest: { requestedAt: r.now() } });
      expect(await r.json(r.asSession(path, {}))).toEqual(asked);
      expect(r.row("SELECT COUNT(*) AS n FROM runner_update_audit WHERE action = 'requested'")).toEqual({ n: 2 });
      expect(r.row("SELECT actor_member FROM runner_update_audit WHERE action = 'requested'")).toEqual({ actor_member: ADMIN });
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: report(r.now()) }))).toMatchObject({ updateRequest: asked.updateRequest });
      const stale = { requestId: 'old-request', fromVersion: '2.0.0-alpha.2', toVersion: '2.0.0-alpha.3', result: 'refused', reason: 'launch probe failed', at: r.now() };
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: report(r.now(), stale) }))).toMatchObject({ updateRequest: asked.updateRequest });
      const completed = { ...stale, requestId: asked.updateRequest.id, result: 'updated' };
      const contact = { update: { ...report(r.now(), completed), currentVersion: '2.0.0-alpha.3' } };
      expect(await r.json(r.asRunner(token, '/runners/contact', contact))).toMatchObject({ persisted: true, updateRequest: null });
      expect(await r.json(r.asRunner(token, '/runners/contact', contact))).toMatchObject({ persisted: true, updateRequest: null });
      expect(r.row("SELECT COUNT(*) AS n FROM runner_update_audit WHERE action = 'reported' AND request_id = ?", asked.updateRequest.id)).toEqual({ n: 1 });
      const listed = await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'));
      expect(listed.runners[0]).toMatchObject({ connected: true, version: '2.0.0-alpha.3', channel: 'alpha', latestVersion: '2.0.0-alpha.3', lastCheckAt: r.now(), lastResult: completed, updateRequest: null });
    } finally { r.e.sqlite.close(); }
  });

  it('audits both concurrent administrators against one pending command and preserves each acceptance time', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.asRunner(token, '/runners/contact', { update: report(r.now()) });
      const path = `/api/runners/${runnerId}/update`;
      const accepted = await Promise.all([OWNER_SUB, ADMIN_SUB].map(async (actor) => r.json(r.asSession(path, {}, actor))));
      expect(accepted.every((reply) => reply.requested === true)).toBe(true);
      expect(accepted[0]!.updateRequest).toEqual(accepted[1]!.updateRequest);
      expect(r.row('SELECT COUNT(*) AS n FROM runner_update_requests')).toEqual({ n: 1 });
      const commandId = accepted[0]!.updateRequest.id;
      const receipts = r.e.sqlite.query("SELECT id, actor_member, request_id, at FROM runner_update_audit WHERE action = 'requested' ORDER BY actor_member").all() as Array<{ id: string; actor_member: string; request_id: string; at: number }>;
      expect(receipts.map(({ actor_member, request_id, at }) => ({ actor_member, request_id, at })))
        .toEqual([OWNER, ADMIN].sort().map(actor_member => ({ actor_member, request_id: commandId, at: r.now() })));
      expect(new Set(receipts.map(({ id }) => id)).size).toBe(2);
      r.advance(1000);
      const later = await r.json(r.asSession(path, {}, ADMIN_SUB));
      expect(later).toEqual(accepted[0]);
      expect(r.row("SELECT COUNT(*) AS n FROM runner_update_audit WHERE action = 'requested'")).toEqual({ n: 3 });
      expect(r.row("SELECT actor_member, request_id, at FROM runner_update_audit WHERE action = 'requested' AND at = ?", r.now()))
        .toEqual({ actor_member: ADMIN, request_id: commandId, at: r.now() });
    } finally { r.e.sqlite.close(); }
  });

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

  it('drops malformed update metadata without refusing contact, and refuses a demotion at commit', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      const bad = await r.json(r.asRunner(token, '/runners/contact', { update: { ...report(r.now()), channel: 'dev' } }));
      expect(bad).toMatchObject({ persisted: true });
      expect(r.row('SELECT COUNT(*) AS n FROM runner_update_reports')).toEqual({ n: 0 });
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: { ...report(r.now()), channel: { toString: {} } } }))).toMatchObject({ persisted: true });
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: { ...report(r.now()), updateState: { phase: { toString: {} }, since: r.now() } } }))).toMatchObject({ persisted: true });
      r.e.sqlite.run('DELETE FROM runner_update_reports');
      await r.asRunner(token, '/runners/contact', {});
      expect(await r.json(r.asSession(`/api/runners/${runnerId}/update`, {}))).toEqual({ error: 'unsupported_channel' });
      await r.asRunner(token, '/runners/contact', { update: { ...report(r.now()), channel: null, lastResult: { fromVersion: '2.0.0-alpha.2', toVersion: '2.0.0-alpha.2', result: 'refused', reason: 'Missing install marker', at: r.now() } } });
      expect(await r.json(r.asSession(`/api/runners/${runnerId}/update`, {}))).toEqual({ error: 'unsupported_channel' });
      await r.asRunner(token, '/runners/contact', { update: report(r.now()) });
      r.arm((sql) => { if (/INSERT OR IGNORE INTO runner_update_requests/.test(sql)) r.e.sqlite.run(`UPDATE members SET role = 'member' WHERE id = ?`, [ADMIN]); });
      expect((await r.asSession(`/api/runners/${runnerId}/update`, {}, ADMIN_SUB)).status).toBe(403);
      expect(r.row('SELECT COUNT(*) AS n FROM runner_update_requests')).toEqual({ n: 0 });
      expect(r.row("SELECT COUNT(*) AS n FROM runner_update_audit WHERE action = 'requested'")).toEqual({ n: 0 });
    } finally { r.e.sqlite.close(); }
  });

  it('sanitizes Unicode and code-point bounded reasons, dropping invalid results without blocking execution', async () => {
    const r = rig();
    const logs = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { token } = await r.register();
      const lastResult = { attemptId: 'attempt_1', fromVersion: '2.0.0-alpha.2', toVersion: '2.0.0-alpha.3', result: 'failed', reason: 'probe\u0085failed\u200bto\u2028launch ' + '😀'.repeat(512), at: r.now() };
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: report(r.now(), lastResult) }))).toMatchObject({ persisted: true });
      const listed = await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'));
      const reason = listed.runners[0].lastResult.reason;
      expect(reason).toStartWith('probe failed to launch ');
      expect(Array.from(reason)).toHaveLength(512);
      expect(reason).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u);
      expect(await r.json(r.asRunner(token, '/runners/contact', { update: report(r.now(), { ...lastResult, at: 'invalid' }) }))).toMatchObject({ persisted: true });
      const retained = await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'));
      expect(retained.runners[0].lastResult).toBeNull();
      expect(logs.mock.calls.some(([line]) => String(line).includes('runner_update_metadata') && String(line).includes('lastResult'))).toBe(true);
      await r.queueTitling();
      expect(await r.claim(token)).toMatchObject({ claimed: true });
    } finally { logs.mockRestore(); r.e.sqlite.close(); }
  });

  it('deduplicates outcome audit while projecting each complete stamped observation', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      const lastResult = { attemptId: 'attempt_stable', fromVersion: '2.0.0-alpha.2', toVersion: '2.0.0-alpha.3', result: 'rolled_back', reason: 'Health check failed', at: r.now() };
      const blockedVersion = { version: '2.0.0-alpha.3', until: r.now() + 3600000, reason: 'Health check failed' };
      const updateState = { phase: 'cleanup_pending', since: r.now(), reason: 'Guardian cleanup failed' };
      for (let retry = 0; retry < 2; retry++) {
        expect(await r.json(r.asRunner(token, '/runners/contact', { update: { ...report(r.now(), { ...lastResult, at: r.now() }), blockedVersion, updateState } }))).toMatchObject({ persisted: true });
        r.advance(1000);
      }
      expect(r.row("SELECT COUNT(*) AS n FROM runner_update_audit WHERE action = 'reported'")).toEqual({ n: 1 });
      expect((await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'))).runners[0]).toMatchObject({ lastResult: { attemptId: 'attempt_stable' }, blockedVersion, updateState });
      expect(await r.json(r.asSession(`/api/runners/${runnerId}/update`, {}))).toMatchObject({ requested: true, updateRequest: { clearBlock: true } });
      await r.asRunner(token, '/runners/contact', { update: report(r.now()) });
      expect((await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'))).runners[0]).toMatchObject({ lastResult: null, blockedVersion: null, updateState: null });
      r.e.sqlite.run('UPDATE runner_update_reports SET last_result = ? WHERE runner_id = ?', [JSON.stringify(lastResult), runnerId]);
      expect((await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'))).runners[0]).toMatchObject({ lastResult, blockedVersion: null, updateState: null });
      await r.asRunner(token, '/runners/contact', { update: report(r.now(), { ...lastResult, at: lastResult.at - 1, reason: 'Current observation' }) });
      expect((await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'))).runners[0]).toMatchObject({ lastResult: { ...lastResult, at: lastResult.at - 1, reason: 'Current observation' }, blockedVersion: null, updateState: null });
    } finally { r.e.sqlite.close(); }
  });

  it('replacement and fork recovery clear pending commands while preserving receipts', async () => {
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
      } finally { r.e.sqlite.close(); }
    }
  });
});

it('runner inventory reports acknowledged offers and their observation time, preserving them across contact-only updates', async () => {
  const r = rig();
  try {
    const { token, runnerId } = await r.register();
    expect(await r.claim(token)).toMatchObject({ persisted: true, claimed: false });
    const observed = r.now();
    const listed = async () => (await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'))).runners.find((row: Json) => row.id === runnerId);
    expect(await listed()).toMatchObject({ offers: [{ id: 'claude-code', authenticated: true }], offersObservedAt: observed });
    r.advance(60_000);
    await r.asRunner(token, '/runners/contact');
    expect(await listed()).toMatchObject({ offers: [{ id: 'claude-code', authenticated: true }], offersObservedAt: observed, lastSeenAt: r.now() });
    r.advance(60_000);
    await r.claim(token);
    expect(await listed()).toMatchObject({ offers: [{ id: 'claude-code', authenticated: true }], offersObservedAt: r.now() });
  } finally { r.e.sqlite.close(); }
});

describe('shared runner fleet projection', () => {
  it('retains every registered display state and names a lease even without any contact', async () => {
    const r = rig();
    try {
      await enterProjects(r.e.db, MEMBER, 'proj_1');
      const never = await r.register('never-contacted');
      const idle = await r.register('idle');
      await r.asRunner(idle.token, '/worker/claim', { harnesses: OFFERED, capabilities: WORKER_CAPABILITIES });
      const empty = await r.register('no-agent');
      await r.asRunner(empty.token, '/worker/claim', { harnesses: [], capabilities: WORKER_CAPABILITIES });
      const unknown = await r.register('unknown');
      await r.asRunner(unknown.token, '/runners/contact', {});
      const stale = await r.register('stale');
      await r.asRunner(stale.token, '/runners/contact', {});
      r.e.sqlite.run('UPDATE runner_contacts SET last_seen_at = ? WHERE runner_id = ?', [r.now() - WORKER_LEASE_MS - 1, stale.runnerId]);
      const settling = await r.register('settling');
      await r.asRunner(settling.token, '/runners/contact', { arch: 'arm64', availability: 'settling', readinessReason: 'Waiting to settle after waking.' });
      const removed = await r.register('removed');
      await r.asSession(`/api/runners/${removed.runnerId}/remove`, {});
      const busy = await r.register('busy');
      await r.queueTitling();
      const run = (await r.claim(busy.token)).run;
      r.e.sqlite.run('DELETE FROM runner_contacts WHERE runner_id = ?', [busy.runnerId]);
      const project = await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'));
      expect(project.runners).toHaveLength(7);
      expect(project.totals).toMatchObject({ active: 7, enabled: 7, paused: 0, busy: 1 });
      const removedView = await r.json(r.asSession('/api/runners/removed', {}, MEMBER_SUB, 'GET'));
      expect(removedView.runners.map((row: Json) => row.id)).toEqual([removed.runnerId]);
      expect(removedView.runners[0]).toMatchObject({ display: 'Removed' });
      expect((await r.asSession('/api/runners/removed?limit=2.5', {}, MEMBER_SUB, 'GET')).status).toBe(400);
      expect((await r.asSession('/api/runners?limit=2.5', {}, MEMBER_SUB, 'GET')).status).toBe(400);
      const by = (id: string) => project.runners.find((row: Json) => row.id === id);
      for (const [runner, display] of [[never, 'Never contacted'], [idle, 'Online'], [empty, 'Not ready'], [unknown, 'Not ready'], [stale, 'Offline'], [settling, 'Not ready'], [busy, 'Busy']] as const) expect(by(runner.runnerId).display).toBe(display);
      expect(by(busy.runnerId)).toMatchObject({ busy: { runId: run.id, task: 'title-summary', projectId: 'proj_1', leaseExpiresAt: run.leaseExpiresAt ?? r.now() + WORKER_LEASE_MS } });
      expect(by(settling.runnerId)).toMatchObject({ arch: 'arm64', readiness: { state: 'settling', observedAt: r.now() - 10000 } });
      expect(by(unknown.runnerId).offers).toBeNull();
      await r.asSession(`/api/runners/${busy.runnerId}/pause`, {});
      const paused = await r.json(r.asSession('/api/runners', {}, MEMBER_SUB, 'GET'));
      expect(paused.runners.find((row: Json) => row.id === busy.runnerId)).toMatchObject({ display: 'Paused', busy: { runId: run.id } });
      expect((await r.asRunner(busy.token, '/worker/lease', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId })).status).toBe(200);
      const status = await r.json(r.asSession('/api/status', {}, OWNER_SUB, 'GET'));
      expect(status.workers.fleet.find((row: Json) => row.runner?.id === busy.runnerId).runnerDetails.display).toBe('Paused');
    } finally { r.e.sqlite.close(); }
  });

  it('keeps last completed, failed and attempted work after credential replacement and contact pruning', async () => {
    const r = rig();
    try {
      const runner = await r.register();
      await r.queueTitling();
      const completed = (await r.claim(runner.token)).run;
      r.e.sqlite.run(`UPDATE agent_runs SET status = 'completed', completed_at = ?, lease_expires_at = NULL WHERE id = ?`, [r.now(), completed.id]);
      r.advance(1);
      await r.queueTitling();
      const failed = (await r.claim(runner.token)).run;
      r.e.sqlite.run(`UPDATE agent_runs SET status = 'failed', completed_at = ?, lease_expires_at = NULL WHERE id = ?`, [r.now(), failed.id]);
      const candidate = await r.start('mini', bearer(), true);
      expect(await r.json(r.asSession(`/api/runners/${runner.runnerId}/recredential`, { user_code: candidate.user_code }))).toEqual({ approved: true, runnerId: runner.runnerId });
      expect(await r.poll(candidate.device_code)).toMatchObject({ registered: true, runnerId: runner.runnerId, name: 'mini' });
      expect((await r.asRunner(runner.token, '/runners/contact')).status).toBe(401);
      r.advance(WORKER_CONTACT_RETENTION_MS + 1);
      await pruneWorkerContacts(r.e.db, r.now(), WORKER_CONTACT_RETENTION_MS, 100);
      const projection = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
      expect(projection.runners).toHaveLength(1);
      expect(projection.runners[0]).toMatchObject({ display: 'Offline', awaitingReplacement: true, lastCompleted: { runId: completed.id }, lastFailed: { runId: failed.id }, lastAttempted: { runId: failed.id } });
      expect(r.row(`SELECT action, actor_member FROM runner_metadata_audit WHERE runner_id = ?`, runner.runnerId)).toEqual({ action: 'recredentialed', actor_member: OWNER });
    } finally { r.e.sqlite.close(); }
  });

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

  it('keeps both runners claiming through malformed auxiliary update metadata over HTTP', async () => {
    const r = rig();
    try {
      const bad = await r.register('bad-update');
      await r.asRunner(bad.token, '/runners/contact', { update: { observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.3', latestVersion: null, lastCheckAt: r.now() } });
      r.e.sqlite.run(`UPDATE runner_update_reports SET last_result = '[1]' WHERE runner_id = ?`, [bad.runnerId]);
      await r.queueTitling();
      expect((await r.claim(bad.token)).claimed).toBe(true);
      const good = await r.register('good-update');
      await r.queueTitling();
      expect((await r.claim(good.token)).claimed).toBe(true);
      const runners = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
      expect(runners.runners.find((row: Json) => row.id === bad.runnerId)).toMatchObject({ updateMetadataUnavailable: true, updateState: null, display: 'Busy' });
      const status = await r.json(r.asSession('/api/status', {}, OWNER_SUB, 'GET'));
      expect(status.workers.available).toBe(true);
    } finally { r.e.sqlite.close(); }
  });

  it('keeps readiness observations monotonic and run history readable when fleet reads fail', async () => {
    const r = rig();
    try {
      const runner = await r.register();
      await commit(r.e.db, runnerObservation(runner.runnerId, { arch: 'arm64', state: 'ready', reason: 'Awake.' }, r.now()));
      await commit(r.e.db, runnerObservation(runner.runnerId, { arch: 'arm64', state: 'settling', reason: 'Waiting.' }, r.now() - 1));
      expect(r.row('SELECT availability,observed_at FROM runner_observations WHERE runner_id = ?', runner.runnerId)).toEqual({ availability: 'ready', observed_at: r.now() });
      await r.queueTitling();
      const id = String(r.row("SELECT id FROM agent_runs WHERE status = 'queued'")!.id);
      const fleetFailures = r.failFleetReads();
      const runs = await r.json(r.asSession('/api/projects/proj_1/runs', {}, OWNER_SUB, 'GET'));
      expect(JSON.stringify(runs)).toContain('"rows"');
      expect(runs.rows.find((row: Json) => row.id === id)).toMatchObject({ fleetWait: { reason: 'unavailable', observedAt: r.now() } });
      const detail = await r.json(r.asSession(`/api/projects/proj_1/runs/${id}`, {}, OWNER_SUB, 'GET'));
      expect(detail.run).toMatchObject({ id, fleetWait: { reason: 'unavailable' } });
      expect(fleetFailures()).toBeGreaterThan(0);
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

  it('names whole-fleet queue reasons and retains queue age across capacity, readiness and limits', async () => {
    const r = rig();
    try {
      await r.queueTitling();
      const oldest = r.now();
      const read = () => readFleetProjection({ ...r.env, platform: { ...r.env.platform, name: 'bun' } }, { kind: 'unrestricted' }, r.now());
      expect((await read()).queue).toMatchObject({ count: 1, oldestAt: oldest, reasons: [{ reason: 'no_runner', count: 1 }] });
      const runner = await r.register();
      const first = (await r.claim(runner.token)).run;
      await r.queueTitling();
      expect((await read()).queue.reasons).toEqual([{ reason: 'capacity', count: 1 }]);
      const preview = await readTaskStartPreview(r.env, { kind: 'unrestricted' }, 'proj_1', 'title-summary', MEMBER, r.now());
      expect(preview.executions).toHaveLength(0);
      r.e.sqlite.run(`UPDATE agent_runs SET status = 'completed', completed_at = ?, lease_expires_at = NULL WHERE id = ?`, [r.now(), first.id]);
      await r.asRunner(runner.token, '/runners/contact', { availability: 'settling', readinessReason: 'Waiting after waking.' });
      expect((await read()).queue.reasons).toEqual([{ reason: 'settling', count: 1 }]);
      await r.asRunner(runner.token, '/runners/contact', { availability: 'ready', readinessReason: 'Awake.' });
      await r.asSession(`/api/runners/${runner.runnerId}/pause`, {});
      expect((await read()).queue).toMatchObject({ reasons: [{ reason: 'paused', count: 1 }], nativeNeedsRunner: true });
      await r.asSession(`/api/runners/${runner.runnerId}/resume`, {});
      await r.asRunner(runner.token, '/runners/contact', { update: { observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.3', latestVersion: null, lastCheckAt: r.now(), updateState: { phase: 'probation', since: r.now() } } });
      expect((await read()).queue.reasons).toEqual([{ reason: 'updating', count: 1 }]);
      await r.asRunner(runner.token, '/runners/contact', { update: { observedOrder: ++updateOrder, channel: 'alpha', currentVersion: '2.0.0-alpha.3', latestVersion: null, lastCheckAt: r.now(), updateState: null } });
      r.e.sqlite.run(`UPDATE runner_contacts SET offers = '[]' WHERE runner_id = ?`, [runner.runnerId]);
      expect((await read()).queue.reasons).toEqual([{ reason: 'not_signed_in', count: 1 }]);
      r.e.sqlite.run(`UPDATE agent_runs SET task = 'canopy-map' WHERE status = 'queued'`);
      r.e.sqlite.run(`UPDATE runner_contacts SET capabilities = '[]' WHERE runner_id = ?`, [runner.runnerId]);
      expect((await read()).queue.reasons).toEqual([{ reason: 'model_profile', count: 1 }]);
      r.e.sqlite.run(`UPDATE runner_contacts SET capabilities = 'invalid' WHERE runner_id = ?`, [runner.runnerId]);
      expect((await read()).queue.reasons).toEqual([{ reason: 'unavailable', count: 1 }]);
      r.e.sqlite.run(`UPDATE agent_runs SET task = 'title-summary' WHERE status = 'queued'`);
      r.e.sqlite.run(`UPDATE runner_contacts SET capabilities = ? WHERE runner_id = ?`, [JSON.stringify(WORKER_CAPABILITIES), runner.runnerId]);
      r.e.sqlite.run(`UPDATE runner_contacts SET offers = 'invalid' WHERE runner_id = ?`, [runner.runnerId]);
      expect((await read()).queue.reasons).toEqual([{ reason: 'unavailable', count: 1 }]);
      r.e.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES ('agent.limits.task_runs_per_hour','1',?,'test')`, [r.now()]);
      expect((await read()).queue.reasons).toEqual([{ reason: 'dispatch_ceiling', count: 1 }]);
      const plan = r.e.sqlite.query(`EXPLAIN QUERY PLAN SELECT task,held_by,COUNT(*),MIN(queued_at),MIN(id) FROM agent_runs INDEXED BY idx_fleet_queue WHERE status = 'queued' GROUP BY task,held_by`).all();
      expect(JSON.stringify(plan)).toContain('COVERING INDEX idx_fleet_queue');
      expect(JSON.stringify(plan)).not.toContain('TEMP B-TREE');
    } finally { r.e.sqlite.close(); }
  });

  it('surfaces failed reads as unavailable, never an empty fleet or zero queue', async () => {
    const r = rig();
    try {
      await r.register();
      const fleetFailures = r.failFleetReads();
      expect((await r.asSession('/api/runners', {}, OWNER_SUB, 'GET')).status).toBe(503);
      const status = await r.json(r.asSession('/api/status', {}, OWNER_SUB, 'GET'));
      expect(status.workers).toMatchObject({ available: false, fleet: null, runsQueued: null, workersBusy: null });
      expect(status.unavailable).toContain('workers');
      expect(fleetFailures()).toBeGreaterThan(0);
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
    it('groups run hours by the cause run detail shows', async () => {
      const { member, admin } = await failedTwice();
      const causes = async (read: typeof member) => Object.fromEntries((await read('/api/runs/hours')).failures.cause.map((group: Json) => [group.key, group.runs]));
      expect(await causes(member)).toEqual({ agent_out_of_credit: 2 });
      expect(await causes(admin)).toEqual({ agent_out_of_credit: 1, stored_key_out_of_credit: 1 });
    });
    it('lists and filters finished runs by that cause, a page at a time', async () => {
      const { ids: [first, retry], member, admin, memberSees, adminSees } = await failedTwice();
      const finished = async (read: typeof member, query = '') => (await read(`/api/runs/finished?${query}`)).rows.map((row: Json) => [row.runId, row.errorCode]);
      expect([new Map(await finished(member)), new Map(await finished(admin))]).toEqual([new Map(memberSees as [string, string][]), new Map(adminSees as [string, string][])]);
      const page = await member('/api/runs/finished?cause=agent_out_of_credit&limit=1');
      const rest = await finished(member, `cause=agent_out_of_credit&limit=1&cursor=${encodeURIComponent(page.cursor)}`);
      expect([page.rows[0].runId, rest[0][0]].sort()).toEqual([first, retry].sort());
      expect(await member('/api/runs/finished?cause=stored_key_out_of_credit')).toEqual({ rows: [], cursor: null });
      for (const [id, code] of adminSees) expect(await finished(admin, `cause=${code}`)).toEqual([[id, code]]);
    });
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
      const { runnerId, token } = await r.register();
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

  it('records the other agent’s own sign-in without assigning it the failed key', async () => {
    const r = rig();
    try {
      await r.storeKey();
      const { token } = await r.register();
      await r.setAgents(KEY, OWN);
      await r.queueTitling();
      const first = (await r.claim(token)).run;
      await r.end(token, first, NO_CREDIT);
      await r.setAgents(KEY, { agent: 'codex', models: { [TASK_TIERS['title-summary']]: 'gpt-5.5' } });
      const { run: retry } = await r.json(r.asRunner(token, '/worker/claim', { harnesses: [offeredHarness('codex')], capabilities: WORKER_CAPABILITIES }));
      expect(retry).toMatchObject({ harness: 'codex', credentialEnv: {} });
      const detail = await r.json(r.asSession(`/api/projects/proj_1/runs/${retry.id}`, {}, OWNER_SUB, 'GET'));
      expect(detail.run.payment).toEqual({ payer: 'own', login: { name: 'Sign-in on the machine', pays: 'unknown' }, movedFrom: 'agent_missing:claude-code' });
    } finally { r.e.sqlite.close(); }
  });

  it('retries the same automatic card work with the runner’s own sign-in', async () => {
    const r = rig();
    try {
      await r.storeKey();
      const { token } = await r.register();
      await r.setAgents(KEY, OWN);
      await settingsWriter(r.e.db).setLeaf('agent.scheduled_tasks_enabled', true, OWNER, r.now());
      await capture(r.e.db, 'cards-for-retry', GOTCHAS, 'proj_1', undefined, r.e.serverEnv.wrappingKey);
      await publishFixture(r.e);
      const first = (await r.claim(token)).run;
      expect(first.task).toBe('turn-cards');
      expect(Object.keys(first.credentialEnv)).toHaveLength(1);
      expect(await r.end(token, first, NO_CREDIT)).toMatchObject({ ended: true });
      const retry = (await r.claim(token)).run;
      expect(retry).toMatchObject({ task: 'turn-cards', credentialEnv: {} });
      expect(await r.json(r.asSession(`/api/projects/proj_1/runs/${retry.id}`, {}, OWNER_SUB, 'GET'))).toMatchObject({
        run: { targetSessionId: 'cards-for-retry', payment: { payer: 'own', movedFrom: 'login_failed:claude-code:api-key:out_of_credit' } },
      });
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

  it('keeps a run queued for supported agents when an older runner offers only retired harnesses', async () => {
    const r = rig();
    try {
      const { token, runnerId } = await r.register();
      await r.queueTitling();
      const harnesses = ['cursor', 'grok-build'].map(id => ({ ...OFFERED[0]!, id }));
      const claim = await r.json(r.asRunner(token, '/worker/claim', { harnesses, capabilities: WORKER_CAPABILITIES }));
      expect(claim.claimed).toBe(false);
      const fleet = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
      const notices = [
        'Cursor was removed from runners because its terminal program was replaced.',
        'Grok Build was removed from runners because Myco cannot restrict all of its tools to the run’s permissions.',
      ];
      expect(fleet.runners[0]).toMatchObject({ offers: [], retiredHarnessNotices: notices, readiness: { code: 'not_signed_in' } });
      const page = await r.json(r.asSession(`/api/runners/${runnerId}/runs`, {}, OWNER_SUB, 'GET'));
      expect(page.runner.retiredHarnessNotices).toEqual(notices);
      expect(await r.claim(token)).toMatchObject({ claimed: true });
    } finally { r.e.sqlite.close(); }
  });

  it('memoizes slot availability for a fleet request and opens no fleet credentials for members', async () => {
    const r = rig();
    try {
      await r.storeKey();
      for (const name of ['stored-a', 'stored-b']) {
        const runner = await r.register(name);
        await setAgents(r.e.db, [KEY], r.now(), runner.runnerId);
        await r.json(r.asRunner(runner.token, '/worker/claim', { harnesses: OFFERED.map(offer => ({ ...offer, authenticated: false })), capabilities: WORKER_CAPABILITIES }));
      }
      expect((await readSetupProgress(r.e.serverEnv, { all: true }, { kind: 'unrestricted' }, r.now())).runnersReady).toBe(2);
      // A member's Get started holds only their own steps: nothing about the Deployment's runners.
      expect((await r.json(r.asSession('/api/setup', {}, MEMBER_SUB, 'GET'))).steps.map((step: { id: string }) => step.id)).toEqual(['machine', 'project-capture']);
      const own = await r.register('own-mini');
      const session = await r.publishForTitle();
      const decrypt = spyOn(crypto.subtle, 'decrypt');
      try {
        await r.queueTitling(session);
        const claimed = await r.claim(own.token);
        expect(claimed.claimed).toBe(true);
        expect(claimed.run.credentialEnv).toEqual({});
        expect(decrypt).toHaveBeenCalledTimes(1);
        decrypt.mockClear();
        expect((await r.asSession('/api/runners', {}, OWNER_SUB, 'GET')).status).toBe(200);
        expect(decrypt).toHaveBeenCalledTimes(1);
        decrypt.mockClear();
        expect((await r.asSession('/api/runners', {}, MEMBER_SUB, 'GET')).status).toBe(200);
        expect(decrypt).not.toHaveBeenCalled();
      } finally { decrypt.mockRestore(); }
      await deploymentSecretStore(r.e.db, r.e.serverEnv.wrappingKey).delete('anthropic', OWNER, r.now());
      expect((await readSetupProgress(r.e.serverEnv, { all: true }, { kind: 'unrestricted' }, r.now())).runnersReady).toBe(1);
    } finally { r.e.sqlite.close(); }
  });

});

it('carries a launch sign-in failure through contact, selection and dashboard readiness', async () => {
  const r = rig();
  try {
    const { token } = await r.register();
    await r.json(r.asRunner(token, '/runners/contact', { machineId: 'mini-fixture', os: 'darwin' }));
    await r.queueTitling();
    const first = await r.claim(token);
    expect(first.claimed).toBe(true);
    expect(await r.json(r.asRunner(token, '/worker/end', { projectId: 'proj_1', runId: first.run.id,
      attemptId: first.run.attemptId, status: 'failed', error: 'the harness stopped: error (login_missing)',
    }))).toMatchObject({ ended: true, status: 'failed' });
    await r.queueTitling();
    const signedOut = OFFERED.map(offer => ({ ...offer, installed: true, authenticated: false, unavailableReason: 'login_missing',
      signInFailure: { name: 'Claude Code', source: 'own', hint: 'Open a GUI Terminal on this Mac, run claude, then /login.' } }));
    expect(await r.json(r.asRunner(token, '/worker/claim', { harnesses: signedOut, capabilities: WORKER_CAPABILITIES })))
      .toMatchObject({ claimed: false, reason: 'no_harness' });
    const projection = await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'));
    expect(projection.runners[0].offers).toEqual(signedOut);
    expect(projection.runners[0].readiness).toMatchObject({ code: 'not_signed_in' });
    expect(projection.runners[0].readiness.reason).toContain('no working sign-in for Claude Code');
    expect(projection.runners[0].readiness.reason).toContain('claude, then /login');
    expect((await r.claim(token)).claimed).toBe(true);
  } finally { r.e.sqlite.close(); }
});

describe('work that needs an agent when the agent chosen first cannot run', () => {
  it('reads not ready, says so after half an hour, and clears once a runner can take it', async () => {
    const r = rig();
    try {
      await r.setAgents(OWN, { agent: 'codex' });
      const { token } = await r.register();
      const offers = [{ ...offeredHarness('claude-code'), authenticated: false }, offeredHarness('codex')];
      const older = WORKER_CAPABILITIES.filter((capability) => capability !== CODEX_DEFAULTS_CAPABILITY);
      const contact = (capabilities: readonly string[]) => r.json(r.asRunner(token, '/worker/claim', { harnesses: offers, capabilities }));
      const attention = async () => (await r.json(r.asSession('/api/attention', {}, OWNER_SUB, 'GET'))).items as Json[];
      expect(await contact(older)).toMatchObject({ claimed: false });
      // Codex is signed in, so the runner read as ready before; neither agent chosen can run there.
      const runner = (await r.json(r.asSession('/api/runners', {}, OWNER_SUB, 'GET'))).runners[0];
      expect(runner.readiness).toMatchObject({ state: 'unknown', code: 'agent_unavailable' });
      expect(runner.readiness.reason).toContain('The background service on mini has no working sign-in for Claude Code. A terminal there can still look signed in.');
      expect(runner.readiness.reason).toContain('The Myco on mini is too old to run Codex with its default models.');
      r.e.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,queued_at,held_by,instruction,run_context,dispatch_spec)
        VALUES ('proj_1','run_learn','myco-agent','extract-curate','queued',?,'worker','learn','{}','{"actor":"clock"}')`, [r.now()]);
      await contact(older);
      expect((await attention()).filter((item) => item.kind === 'agent_work_stopped')).toEqual([]);
      r.advance(31 * 60_000);
      await contact(older);
      expect(await attention()).toContainEqual(expect.objectContaining({ kind: 'agent_work_stopped', tasks: ['extract-curate'], runs: 1, runners: [expect.objectContaining({
        name: 'mini', passed: [expect.objectContaining({ reason: 'agent_signed_out:claude-code' }), expect.objectContaining({ reason: 'runner_update_needed:codex' })] })] }));
      // An administrator's next session is told in one line; a member's is told nothing.
      await enterProjects(r.e.db, MEMBER, 'proj_1');
      const told = async (memberId: string) => {
        const { token: machine } = await issueMemberToken(r.e.db, { memberId, machineId: `m_${memberId}` }, r.now());
        const started = await r.post('/context/session', { sessionId: crypto.randomUUID(), kind: 'start' }, { authorization: `Bearer ${machine}`, ...PROTOCOL, [PROJECT_HEADER]: 'proj_1' });
        return (await started.text()).includes('Myco’s own work has stopped');
      };
      expect([await told(OWNER), await told(MEMBER)]).toEqual([true, false]);
      // The runner updates: Codex can run there now, so the item clears while the work still waits to be taken.
      const reporter = r.row(`SELECT id AS runnerId, machine_id AS machineId FROM runners`)!;
      await commit(r.e.db, runnerContactWrite(r.e.db, { runnerId: reporter.runnerId, machineId: reporter.machineId, offers, capabilities: WORKER_CAPABILITIES, now: r.now() }));
      expect((await attention()).filter((item) => item.kind === 'agent_work_stopped')).toEqual([]);
      expect(r.row(`SELECT status FROM agent_runs WHERE id = 'run_learn'`)).toEqual({ status: 'queued' });
    } finally { r.e.sqlite.close(); }
  });

  it('raises a take-over from a steady run of moved work, and drops it once the later agent no longer does that work', async () => {
    const r = rig();
    try {
      const [, codexEntry] = await r.setAgents(OWN, { agent: 'codex' });
      const { token, runnerId } = await r.register();
      const contact = (codexSignedIn: boolean, capabilities = WORKER_CAPABILITIES) => r.json(r.asRunner(token, '/worker/claim', { capabilities,
        harnesses: [{ ...offeredHarness('claude-code'), authenticated: false }, { ...offeredHarness('codex'), authenticated: codexSignedIn }] }));
      await contact(true);
      // Forty runs a minute apart, each moved from Claude Code to Codex: more than one page of the runner's attempts.
      for (let minute = 40; minute >= 1; minute -= 1) {
        const id = `run_moved_${minute}`, at = r.now() - minute * 60_000;
        r.e.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,queued_at,completed_at,instruction,run_context) VALUES ('proj_1',?,'myco-agent','extract-curate','completed',?,?,'learn','{}')`, [id, at, at]);
        r.e.sqlite.run(`INSERT INTO agent_run_attempts (project_id,run_id,attempt_id,leased_by,claimed_at,owner_kind,runner_id,profile_json,runner_payer,runner_fallback_reason,entry_id)
          VALUES ('proj_1',?,'att_moved','c',?,'runner',?,'{"harness":"codex"}','own','moved:agent_signed_out:claude-code',?)`, [id, at, runnerId, codexEntry!]);
      }
      const tookOver = async () => ((await r.json(r.asSession('/api/attention', {}, OWNER_SUB, 'GET'))).items as Json[]).filter((item) => item.kind === 'agent_took_over');
      expect(await tookOver()).toEqual([expect.objectContaining({ from: 'claude-code', to: 'codex', payer: 'own', since: null, tasks: ['extract-curate'] })]);
      expect((await r.json(r.asSession('/api/agents', {}, OWNER_SUB, 'GET'))).notices).toMatchObject([{ kind: 'moved', runnerIds: [runnerId], toEntryId: codexEntry, billed: false }]);
      // One moved run among other work is not yet a take-over, however full the page.
      r.e.sqlite.run(`UPDATE agent_run_attempts SET runner_fallback_reason = NULL WHERE run_id <> 'run_moved_1'`);
      expect(await tookOver()).toEqual([]);
      r.e.sqlite.run(`UPDATE agent_run_attempts SET runner_fallback_reason = 'moved:agent_signed_out:claude-code'`);
      expect(await tookOver()).toHaveLength(1);
      // Codex signs out too: nothing takes learning there now, so no item says Codex does it.
      await contact(false);
      expect(await tookOver()).toEqual([]);
    } finally { r.e.sqlite.close(); }
  });

  it('answers a member the administrator’s standing, without whose sign-in or key it uses', async () => {
    const r = rig();
    try {
      await r.storeKey();
      await enterProjects(r.e.db, MEMBER, 'proj_1');
      const { token } = await r.register();
      await r.queueTitling();
      await r.json(r.asRunner(token, '/worker/claim', { harnesses: [{ ...offeredHarness('claude-code'), authenticated: false }], capabilities: WORKER_CAPABILITIES }));
      const held = async (sub: string) => ((await r.json(r.asSession('/api/projects/proj_1/runs?status=queued', {}, sub, 'GET'))).rows as Json[])[0]?.heldBy;
      expect([await held(OWNER_SUB), await held(MEMBER_SUB)]).toEqual(['agent_signed_out:claude-code', 'worker']);
      const read = async (sub: string) => ((await r.json(r.asSession('/api/runners', {}, sub, 'GET'))).runners as Json[])[0]!;
      const learning = (runner: Json) => (runner.agentWork as Json[]).find((standing) => standing.task === 'extract-curate');
      // Signed out on its own sign-in: the administrator reads why; a member reads the same answer without it.
      const owner = await read(OWNER_SUB), member = await read(MEMBER_SUB);
      expect(learning(owner)?.passed).toEqual([expect.objectContaining({ reason: 'agent_signed_out:claude-code' })]);
      expect([member.readiness.state, member.readiness.code, learning(member)?.next, learning(member)?.passed]).toEqual([owner.readiness.state, 'agent_unavailable', null, []]);
      expect(JSON.stringify(member.agentWork)).not.toMatch(/sign-in|signed_out|stored/);
      // Paid by the stored key, it can run: both read it ready, and only the administrator reads who pays.
      await r.setAgents(KEY);
      expect([(await read(OWNER_SUB)).readiness.state, learning(await read(OWNER_SUB))]).toEqual(['ready', expect.objectContaining({ next: 'claude-code', payer: 'stored' })]);
      const paid = await read(MEMBER_SUB);
      expect([paid.readiness.state, learning(paid)?.next, learning(paid)?.payer]).toEqual(['ready', 'claude-code', undefined]);
    } finally { r.e.sqlite.close(); }
  });

  it('counts a runner that can’t read repositories as unable to map code, so it raises the item rather than hiding it', async () => {
    const r = rig();
    try {
      const { token } = await r.register();
      const contact = () => r.json(r.asRunner(token, '/worker/claim', { harnesses: [offeredHarness('claude-code')], capabilities: [] }));
      r.e.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,queued_at,held_by,instruction,run_context,dispatch_spec)
        VALUES ('proj_1','run_map','myco-agent','canopy-map','queued',?,'worker','map','{}','{"actor":"clock"}')`, [r.now()]);
      await contact();
      r.advance(31 * 60_000);
      await contact();
      const items = (await r.json(r.asSession('/api/attention', {}, OWNER_SUB, 'GET'))).items as Json[];
      expect(items).toContainEqual(expect.objectContaining({ kind: 'agent_work_stopped', tasks: ['canopy-map'] }));
    } finally { r.e.sqlite.close(); }
  });
});
