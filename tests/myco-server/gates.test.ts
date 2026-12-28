import { join } from 'node:path';
import { FRAME_HEADERS } from '@myco-server-worker/platform/bun/static.js';
import { createHash } from 'node:crypto';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { jsonBody } from '../helpers/json-body.js';
import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import routeLedger from '../fixtures/server/route-ledger.json';
import { readFileSync } from 'node:fs';
import { grantRoutes, RETIRED_ROUTES, isOwnedPath, ROUTES, type Shape } from '@myco-server-worker/routes.js';
import worker from '@myco-server-worker/index.js';
import { createIngestThrottle } from './helpers/throttle.js';
import { MEMBER_TOKEN_PATTERN, MEMBER_TOKEN_REFRESH_WINDOW_MS, MEMBER_TOKEN_TTL_MS, NO_RUNTIME_CLAIMS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { PROJECT_HEADER, RETRY_AFTER_SECONDS, SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { MAX_BODY_BYTES } from '@myco-server-worker/ingest/body.js';
import { envelope as fixture, memberHeaders, sqliteEnv, uuid, PROTOCOL, count, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { memberRouteFixtures } from './helpers/member-route-fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { connectRepository, githubFixture, withApp } from './helpers/github-app.js';
import { REPOSITORY_CHECKOUT_CAPABILITY } from '@goondocks/myco-shared/repository';

const env = () => ({
  MYCO_DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({}) }) }) },
  SOURCE_LIMIT: createIngestThrottle(10_000, 60_000, 100, () => 0),
  TOKEN_LIMIT: createIngestThrottle(10_000, 60_000, 100, () => 0),
}) as any;
const withSource = (path: string, init: RequestInit = {}) =>
  new Request(`https://s${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), 'cf-connecting-ip': '1.2.3.4' } });

const envelope = (over: Record<string, unknown> = {}) => JSON.stringify(fixture(over));
const memberPost = (token: string, body: string) => new Request('https://s/events', { method: 'POST', headers: memberHeaders(token), body });
/** A route's path with every parameter filled by a value of the shape it accepts. */
const concretePath = (path: string) => path.replace(/\{(sha256|key)\}/g, 'a'.repeat(64)).replace('{promptId}', uuid(1)).replace('{planKey}', '00000000-0000-5000-8000-000000000002')
  .replace('{memberId}', 'mem_machine_2').replace('{projectId}', 'proj_1').replace(/\{tier\}/g, '1').replace(/\{[^}]+\}/g, 'a');
/** Every stored row, table by table: what a request that must change nothing is held to. */
const storedRows = (sqlite: Database) => Object.fromEntries(
  (sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name").all() as { name: string }[])
    .map(({ name }) => [name, sqlite.query(`SELECT * FROM "${name}"`).all()]));

describe('gates', () => {
  it('keeps every live and retired route in one reviewed ledger', () => {
    expect([
      ...ROUTES.map(r => `${r.auth === 'session' ? `session:${r.authority}` : r.auth} ${r.method} ${r.path}`),
      ...RETIRED_ROUTES.map(r => `retired ${r.method} ${r.path}`),
    ].sort()).toEqual(routeLedger);
  });

  it('admits an External Agent grant on exactly one route', () => {
    expect(grantRoutes()).toEqual(['POST /mcp']);
  });

  it('routes every server path to the hosted Worker and applies its database migrations', () => {
    const config = Bun.TOML.parse(readFileSync(new URL('../../packages/myco-server/wrangler.toml', import.meta.url), 'utf8')) as {
      d1_databases: unknown[]; assets: { run_worker_first: string[] };
    };
    expect(config.d1_databases).toContainEqual(expect.objectContaining({ binding: 'MYCO_DB', migrations_dir: 'migrations' }));
    const patterns = config.assets.run_worker_first;
    for (const { path } of [...ROUTES, ...RETIRED_ROUTES]) {
      expect({ path, owned: isOwnedPath(path, patterns) }).toEqual({ path, owned: true });
    }
  });

  it('refuses credential-free access to protected routes; public enrollment grants nothing without admitted evidence', async () => {
    for (const r of ROUTES.filter((x) => x.auth !== 'public' && x.auth !== 'enroll')) {
      const res = await worker.fetch(withSource(r.path, { method: r.method, body: r.method === 'GET' ? undefined : '{}' }), env());
      if (r.path === '/auth/me' || r.path === '/auth/login') {
        expect(res.status).toBe(401);
        expect(await res.json() as Record<string, unknown>).toMatchObject({ error: 'sign_in_unconfigured' });
      } else expect(res.status).toBe(401);
    }
    // Enrollment accepts protocol evidence in place of a member credential.
    const e = sqliteEnv({ workerLogin: true });
    for (const key of ['x'.repeat(43), 'not-a-key', '']) {
      const res = await worker.fetch(withSource('/members/join', { method: 'POST', body: JSON.stringify({ key, machineId: 'machine_9' }) }), e.env);
      expect({ key: key.slice(0, 8), status: res.status, body: await res.json() })
        .toEqual({ key: key.slice(0, 8), status: 200, body: { joined: false, code: 'enrollment_unknown', reason: expect.stringContaining('ask an administrator for a new one') } });
    }
    const started = await worker.fetch(withSource('/auth/device/start', { method: 'POST',
      body: JSON.stringify({ machineId: 'unapproved_machine', machineName: 'Unapproved', os: 'linux' }),
    }), e.env);
    expect(started.status).toBe(200);
    const device = await started.json() as { device_code: string };
    const pending = await worker.fetch(withSource('/auth/device/poll', { method: 'POST', body: JSON.stringify({ device_code: device.device_code }) }), e.env);
    expect(await pending.json() as Record<string, unknown>).toEqual({ error: 'authorization_pending' });
    const unknown = await worker.fetch(withSource('/auth/device/poll', { method: 'POST', body: JSON.stringify({ device_code: 'x'.repeat(43) }) }), e.env);
    expect(await unknown.json() as Record<string, unknown>).toEqual({ error: 'invalid_grant' });
    expect((e.sqlite.query(`SELECT COUNT(*) c FROM member_credentials`).get() as any).c).toBe(0);
    // A runner registration grants nothing until an owner or administrator approves it, and never answers a member poll.
    const runnerStart = await worker.fetch(withSource('/auth/runner/start', { method: 'POST',
      body: JSON.stringify({ name: 'mini', machineId: 'unapproved_runner', machineName: 'Mini', os: 'darwin', candidate: `mycorun_${'r'.repeat(43)}` }),
    }), e.env);
    expect(runnerStart.status).toBe(200);
    const registration = await runnerStart.json() as { device_code: string };
    const runnerPending = await worker.fetch(withSource('/auth/runner/poll', { method: 'POST', body: JSON.stringify({ device_code: registration.device_code }) }), e.env);
    expect(await runnerPending.json() as Record<string, unknown>).toEqual({ error: 'authorization_pending' });
    const crossed = await worker.fetch(withSource('/auth/device/poll', { method: 'POST', body: JSON.stringify({ device_code: registration.device_code }) }), e.env);
    expect(await crossed.json() as Record<string, unknown>).toEqual({ error: 'invalid_grant' });
    const memberAsRunner = await worker.fetch(withSource('/auth/runner/poll', { method: 'POST', body: JSON.stringify({ device_code: device.device_code }) }), e.env);
    expect(await memberAsRunner.json() as Record<string, unknown>).toEqual({ error: 'invalid_grant' });
    expect((e.sqlite.query(`SELECT COUNT(*) c FROM runner_credentials`).get() as any).c).toBe(0);
    expect((e.sqlite.query(`SELECT COUNT(*) c FROM runners`).get() as any).c).toBe(0);
  });

  it('takes tenancy and attribution from the authenticated token only, via the deployed entry', async () => {
    const { env: e, db, sqlite } = sqliteEnv({ workerLogin: true });
    const t1 = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const t2 = await issueMemberToken(db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    // The URL, the machine header and the token header all name t1's identity whoever
    // holds the request. Only `x-myco-project` is honoured — it is the request's project
    // scope, not an attribution claim — so each token writes into its own project and
    // the two machines never contend for one session row.
    const post = (token: string, project: string, spoof: Record<string, unknown>) =>
      new Request(`https://s/events?projectId=proj_1&tokenId=${t1.tokenId}&machineId=machine_1`, {
        method: 'POST',
        headers: memberHeaders(token, { 'x-myco-project': project, 'x-myco-machine': 'machine_1', 'x-myco-token': t1.tokenId }),
        body: JSON.stringify(fixture(spoof)),
      });
    expect(await jsonBody((await worker.fetch(post(t1.token, 'proj_1', {}), e)))).toEqual({ persisted: true, projected: true });
    expect(await jsonBody((await worker.fetch(post(t2.token, 'proj_2', {}), e)))).toEqual({ persisted: true, projected: true });
    for (const spoof of [{ projectId: 'proj_1' }, { tokenId: t1.tokenId }, { machineId: 'machine_1' }]) {
      const res = await worker.fetch(post(t2.token, 'proj_2', { ...spoof, eventId: uuid(99) }), e);
      expect(await jsonBody(res)).toEqual({ persisted: false, code: 'unknown_field', final: false, reason: `unknown field ${Object.keys(spoof)[0]}` });
    }
    const sessions = sqlite.query(`SELECT project_id, machine_id, created_by_token_id FROM sessions ORDER BY project_id`).all();
    expect(sessions).toEqual([
      { project_id: 'proj_1', machine_id: 'machine_1', created_by_token_id: t1.tokenId },
      { project_id: 'proj_2', machine_id: 'machine_2', created_by_token_id: t2.tokenId },
    ]);
    const events = sqlite.query(`SELECT project_id, token_id FROM events ORDER BY project_id`).all();
    expect(events).toEqual([{ project_id: 'proj_1', token_id: t1.tokenId }, { project_id: 'proj_2', token_id: t2.tokenId }]);
  });


  it('keys the token limiter on the issued token id and never on credential material', async () => {
    const { env: e, db, tokenKeys } = sqliteEnv({ workerLogin: true });
    const t1 = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const digest = await sha256Hex(MYCO_TOKENS.member.digestInput(t1.token));
    for (let i = 0; i < 3; i++) {
      const res = await worker.fetch(withSource('/events', { method: 'POST', headers: { authorization: `Bearer ${t1.token}`, ...PROTOCOL }, body: '{}' }), e);
      expect(res.status).toBe(200);
    }
    expect(tokenKeys).toEqual([t1.tokenId, t1.tokenId, t1.tokenId]);
    for (const key of tokenKeys) expect(key.includes(t1.token) || key.includes(digest) || t1.token.includes(key)).toBe(false);
  });

  it('keys the source limiter on the adapter identity only, whatever proxy headers the caller sends', async () => {
    const { env: e, sourceKeys, tokenKeys } = sqliteEnv({ workerLogin: true });
    const spoofed: Record<string, string> = {
      'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9', 'true-client-ip': '8.8.8.8', 'x-client-ip': '7.7.7.7',
      forwarded: 'for=6.6.6.6', 'x-real-ip': '5.5.5.5', 'x-cluster-client-ip': '4.4.4.4',
    };
    for (let i = 0; i < 3; i++) {
      const res = await worker.fetch(new Request('https://s/events', { method: 'POST', headers: spoofed, body: '{}' }), e);
      expect(res.status).toBe(401);
    }
    expect(sourceKeys).toEqual(['1.2.3.4', '1.2.3.4', '1.2.3.4']);
    expect(tokenKeys).toEqual([]);
  });

  it('refuses every member request with 503 in the route\'s own refusal shape when the database schema version is not this build\'s', async () => {
    const { env: e, db, sqlite } = sqliteEnv({ workerLogin: true });
    const t1 = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    sqlite.query(`UPDATE schema_meta SET value = ? WHERE key = 'version'`).run(String(SERVER_SCHEMA_VERSION + 1));
    const res = await worker.fetch(memberPost(t1.token, envelope()), e);
    expect(res.status).toBe(503);
    expect(await jsonBody(res)).toEqual({ persisted: false, code: 'unavailable', reason: 'unavailable' });
    expect((sqlite.query(`SELECT COUNT(*) c FROM events`).get() as any).c).toBe(0);
    const blob = await worker.fetch(new Request(`https://s/blobs/${'a'.repeat(64)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t1.token}`, 'cf-connecting-ip': '1.2.3.4', ...PROTOCOL, 'content-type': 'text/plain', 'content-length': '1' },
      body: 'x',
    }), e);
    expect(blob.status).toBe(503);
    expect(await jsonBody(blob)).toEqual({ stored: false, code: 'unavailable', reason: 'unavailable' });
    sqlite.query(`DELETE FROM schema_meta`).run();
    expect((await worker.fetch(memberPost(t1.token, envelope()), e)).status).toBe(503);
  });

  it('answers a post-auth storage failure with 503 and retry-after, never 200', async () => {
    const { env: e, db, sqlite } = sqliteEnv({ workerLogin: true });
    const t1 = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    sqlite.query(`DROP TABLE events`).run();
    const res = await worker.fetch(memberPost(t1.token, envelope()), e);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(RETRY_AFTER_SECONDS));
    expect(await jsonBody(res)).toEqual({ persisted: false, code: 'unavailable', reason: 'unavailable' });
  });

  it('refuses malformed member requests and writes without a machine identity', async () => {
    const { env: e, db, sqlite, bucket } = sqliteEnv({ workerLogin: true });
    /** Issued far enough back that the refresh window is open now, and far enough forward that the tokens are live. */
    const issuedAt = Date.now() - (MEMBER_TOKEN_TTL_MS - MEMBER_TOKEN_REFRESH_WINDOW_MS / 2);
    const t1 = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, issuedAt);
    const revokeOnly = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, issuedAt);
    const anonymous = await issueMemberToken(db, { memberId: 'mem_anon', machineId: null }, issuedAt);
    const FIXTURES = await memberRouteFixtures(sqlite, issuedAt, { otherTokenId: t1.tokenId, machinelessToken: anonymous.token });
    /** How each shape answers: the status of a terminal refusal, where its code and reason sit, and what a well-formed request that stored or answered looks like. */
    const SHAPES: Record<Shape, { refusedStatus: number; refusal: (body: any) => { refused: boolean; code: unknown; reason: unknown }; accepted: (body: any) => boolean }> = {
      persisted: { refusedStatus: 200, refusal: (b) => ({ refused: b.persisted === false, code: b.code, reason: b.reason }), accepted: (b) => b.persisted === true },
      stored: { refusedStatus: 200, refusal: (b) => ({ refused: b.stored === false, code: b.code, reason: b.reason }), accepted: (b) => b.stored === true },
      refreshed: { refusedStatus: 200, refusal: (b) => ({ refused: b.refreshed === false, code: b.code, reason: b.reason }), accepted: (b) => b.refreshed === true },
      answered: { refusedStatus: 400, refusal: (b) => ({ refused: b.jsonrpc === '2.0' && b.id === null && typeof b.error === 'object', code: b.error?.data?.code, reason: b.error?.message }), accepted: (b) => Array.isArray(b.result?.tools) },
    };
    expect(ROUTES.filter((r) => r.auth === 'member').map((r) => `${r.method} ${r.path}`).sort()).toEqual(Object.keys(FIXTURES).sort());
    const machineless: Record<string, unknown>[] = [];
    for (const r of ROUTES) {
      if (r.auth === 'auth' || r.auth === 'session' || r.auth === 'enroll' || r.auth === 'runner' || r.auth === 'telemetry') continue;
      if (r.auth === 'public') continue;
      const fixture = FIXTURES[`${r.method} ${r.path}`];
      expect({ route: r.path, shape: r.shape }).toEqual({ route: r.path, shape: fixture.shape });
      if (r.path.startsWith('/runs/') || r.path.startsWith('/worker/')) {
        expect((await worker.fetch(fixture.malformed(t1.token), e)).status).toBe(401);
        expect((await worker.fetch(fixture.wellFormed(anonymous.token), e)).status).toBe(401);
        continue;
      }
      const answers = SHAPES[fixture.shape];
      const res = await worker.fetch(fixture.malformed(t1.token), e);
      expect({ route: r.path, status: res.status }).toEqual({ route: r.path, status: answers.refusedStatus });
      const refusal = answers.refusal(await res.json());
      expect({ route: r.path, refused: refusal.refused, coded: typeof refusal.code === 'string' }).toEqual({ route: r.path, refused: true, coded: true });
      const refused = await worker.fetch(fixture.wellFormed(anonymous.token), e);
      machineless.push({ route: r.path, status: refused.status, ...answers.refusal(await refused.json()) });
    }
    expect(machineless).toEqual(ROUTES.filter((r) => r.auth === 'member' && r.authorization.subjects.includes('member')).map((r) => {
      const route = `${r.method} ${r.path}`;
      const f = FIXTURES[route];
      return { route: r.path, status: SHAPES[f.shape].refusedStatus, refused: true,
        code: 'no_machine_identity', reason: 'token has no machine identity' };
    }));
    expect({ events: (sqlite.query(`SELECT COUNT(*) c FROM events`).get() as any).c, blobs: (sqlite.query(`SELECT COUNT(*) c FROM blobs`).get() as any).c, puts: bucket.puts }).toEqual({ events: 0, blobs: 0, puts: [] });
    expect((sqlite.query(`SELECT bytes_written b FROM member_credentials WHERE id = ?`).get(anonymous.tokenId) as any).b).toBe(0);
    sqlite.run('UPDATE raw_provenance_backfill SET complete = 1 WHERE id = 1');
    const prepare = (route: string) => {
      if (route === 'POST /members/roles' || route === 'GET /members/raw-claims') sqlite.run("UPDATE deployment_ownership SET member_id='mem_machine_1' WHERE id=1");
      if (route === 'POST /members/ownership/transfer') sqlite.run("UPDATE members SET role='admin',github_id='gate-transfer' WHERE id='mem_machine_2'");
      if (route === 'POST /members/ownership') sqlite.run("UPDATE members SET github_id = 'gate-owner' WHERE id = 'mem_machine_1'");
      if (route === 'POST /members/server-updates/automatic') {
        sqlite.run("UPDATE deployment_ownership SET member_id='mem_machine_1' WHERE id=1");
        const fingerprint = createHash('sha256').update(JSON.stringify(['00000000-0000-4000-8000-000000000000', 0])).digest('hex');
        sqlite.run(`INSERT INTO server_operator (id,machine_id,member_id,bound_at,generation,fingerprint,serving_version,serving_release)
          VALUES (1,'machine_1','mem_machine_1',0,'gate',?,'gate','2.0.0')`, [fingerprint]);
      }
    };
    for (const [route, fixture] of Object.entries(FIXTURES)) {
      prepare(route);
      const token = route === 'POST /members/credential/revoke' ? revokeOnly.token : t1.token;
      const stored = await (await worker.fetch(fixture.wellFormed(token), e)).json() as Record<string, unknown>;
      if (/^POST \/(runs|worker)\//.test(route)) expect(stored).toEqual({ error: 'unauthorized' });
      else expect({ route, accepted: SHAPES[fixture.shape].accepted(stored) }).toEqual({ route, accepted: true });
    }
  });

  it('gives a credential minted not to rotate no authority on any member route: no credential, enrollment, link key, grant, ownership or role, no run credential, and neither the provider key nor a repository credential', async () => {
    const { env: e, db, sqlite, serverEnv } = sqliteEnv({ workerLogin: true });
    turnOnGatedCapabilities(sqlite);
    e.SECRET_WRAP_KEY = { get: async () => btoa('w'.repeat(32)) };
    const issuedAt = Date.now() - (MEMBER_TOKEN_TTL_MS - MEMBER_TOKEN_REFRESH_WINDOW_MS / 2);
    const other = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, issuedAt);
    const machineless = await issueMemberToken(db, { memberId: 'mem_anon', machineId: null }, issuedAt);
    const fixtures = await memberRouteFixtures(sqlite, issuedAt, { otherTokenId: other.tokenId, machinelessToken: machineless.token });
    // What a door could hand out: a provider key a claimed run's harness reads, a repository credential a leased run
    // checks out with, and a queued run either would be answered for.
    const PROVIDER_KEY = 'sk-ant-api03-bm9uLXJvdGF0aW5nLWRvb3ItZml4dHVyZQ';
    const secrets = deploymentSecretStore(serverEnv.db, serverEnv.wrappingKey);
    await secrets.put('anthropic', PROVIDER_KEY, 'mem_machine_1', issuedAt);
    await connectRepository(withApp(serverEnv, githubFixture()), 'proj_1', { now: issuedAt });
    sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'myco-agent', 'built-in', 1, ?)`, [issuedAt]);
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context)
      VALUES ('proj_1', 'run_door', 'myco-agent', 'vault-seed', 'queued', ?, 'worker', ?, '{}')`, [issuedAt, JSON.stringify({ serverUrl: 'https://s', actor: 'mem_machine_1' })]);
    const offer = { harnesses: [offeredHarness('claude-code')], capabilities: [REPOSITORY_CHECKOUT_CAPABILITY] };
    const authority = () => ({
      credentials: sqlite.query('SELECT id FROM member_credentials ORDER BY id').all(),
      enrollments: sqlite.query('SELECT * FROM enrollment_authorities ORDER BY rowid').all(),
      linkKeys: sqlite.query('SELECT * FROM identity_link_authorities ORDER BY rowid').all(),
      grants: sqlite.query('SELECT * FROM external_grants ORDER BY rowid').all(),
      owner: sqlite.query('SELECT member_id FROM deployment_ownership').all(),
      roles: sqlite.query('SELECT id, role FROM members ORDER BY id').all(),
    });
    /** Every string an answer carries that has the shape of a member or run credential, other than the one presented. */
    const credentialsIn = (value: unknown, presented: string): string[] => typeof value === 'string' ? ((MEMBER_TOKEN_PATTERN.test(value) || MYCO_TOKENS.run.pattern.test(value)) && value !== presented ? [value] : [])
      : Array.isArray(value) ? value.flatMap((v) => credentialsIn(v, presented))
        : value !== null && typeof value === 'object' ? Object.values(value).flatMap((v) => credentialsIn(v, presented)) : [];
    for (const [route, fixture] of Object.entries(fixtures)) {
      if (route === 'POST /members/roles' || route === 'GET /members/raw-claims') sqlite.run("UPDATE deployment_ownership SET member_id='mem_machine_1' WHERE id=1");
      if (route === 'POST /members/ownership/transfer') sqlite.run("UPDATE members SET role='admin',github_id='gate-transfer' WHERE id='mem_machine_2'");
      if (route === 'POST /members/ownership') sqlite.run("UPDATE members SET github_id = 'gate-owner' WHERE id = 'mem_machine_1'");
      const nonRotating = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, issuedAt, null, NO_RUNTIME_CLAIMS, { rotates: false });
      let request = fixture.wellFormed(nonRotating.token);
      if (route === 'POST /worker/claim') request = new Request('https://s/worker/claim', { method: 'POST', headers: memberHeaders(nonRotating.token), body: JSON.stringify(offer) });
      const before = authority();
      const answered = await worker.fetch(request, e);
      const text = await answered.text();
      expect({ route, authenticated: answered.status !== 401 }).toEqual({ route, authenticated: !/^POST \/(runs|worker)\//.test(route) });
      expect({ route, authority: authority() }).toEqual({ route, authority: before });
      expect({ route, providerKey: text.includes(PROVIDER_KEY), repositoryCredential: /ghs_/.test(text) }).toEqual({ route, providerKey: false, repositoryCredential: false });
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      expect({ route, credentials: credentialsIn(parsed, nonRotating.token) }).toEqual({ route, credentials: [] });
    }
    sqlite.close();
  });

  it('never rewrites a session\'s identity columns on receipt: a second token of the same machine moves only the last receipt', async () => {
    const { env: e, db, sqlite } = sqliteEnv({ workerLogin: true });
    const first = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const second = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    expect(await jsonBody((await worker.fetch(memberPost(first.token, envelope()), e)))).toEqual({ persisted: true, projected: true });
    const before = sqlite.query(`SELECT machine_id, created_by_token_id, first_received_at FROM sessions`).get();
    expect(before).toEqual({ machine_id: 'machine_1', created_by_token_id: first.tokenId, first_received_at: expect.any(Number) });
    expect(await jsonBody((await worker.fetch(memberPost(second.token, envelope({ eventId: uuid(70), payload: { promptId: uuid(71), text: 'next', origin: 'user' } })), e)))).toEqual({ persisted: true, projected: true });
    expect(sqlite.query(`SELECT machine_id, created_by_token_id, first_received_at FROM sessions`).get()).toEqual(before);
  });

  it('serves a signed-in account ahead of membership on exactly the routes that link it, report it and sign it out, and refuses every other session route to an account that is no member, whatever owner the environment names', async () => {
    const { OWNER_ENV, ownerCookie } = await import('./helpers/owner.js');
    const outsider = '999999';
    const admitted: string[] = [];
    for (const r of ROUTES) {
      if (r.auth !== 'session' || r.authority === 'account') continue;
      const e = sqliteEnv({ workerLogin: true });
      const cookie = await ownerCookie(e.db, Date.now(), outsider);
      const res = await worker.fetch(
        new Request(`https://s${concretePath(r.path)}`, { method: r.method, headers: { cookie, 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' }, body: r.method === 'GET' ? undefined : '{}' }),
        { ...e.env, ...OWNER_ENV, OWNER_GITHUB_ID: outsider },
      );
      if (res.status !== 401 && res.status !== 403) admitted.push(`${r.method} ${r.path} ${res.status}`);
      e.sqlite.close();
    }
    expect(admitted).toEqual([]);
  });

  it('bounds an admin route body before authorization and refuses a non-admin before invoking or writing', async () => {
    const { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } = await import('./helpers/owner.js');
    const e = sqliteEnv({ workerLogin: true });
    seedMemberRoleAccount(e.sqlite);
    const memberCookie = await ownerCookie(e.db, Date.now(), MEMBER_SUB);
    const before = storedRows(e.sqlite);
    let pulled = 0;
    // Nothing is pulled until something reads it; a reader would take four chunks and the end.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulled += 1; if (pulled > 4) controller.close(); else controller.enqueue(new Uint8Array(64 * 1024)); },
    }, { highWaterMark: 0 });
    const res = await worker.fetch(new Request('https://s/api/recovery/exports', {
      method: 'POST', body, duplex: 'half', headers: { cookie: memberCookie, 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' },
    } as RequestInit), { ...e.env, ...OWNER_ENV });
    expect({ status: res.status, pulled, body: await res.json() }).toEqual({ status: 403, pulled: 5, body: { error: 'not_admin', reason: 'this action is for an admin' } });
    expect(storedRows(e.sqlite)).toEqual(before);
    expect({ puts: e.bucket.puts, gets: e.bucket.gets, deletes: e.bucket.deletes, pending: e.deferred.pending }).toEqual({ puts: [], gets: [], deletes: [], pending: [] });

    let oversizedPulls = 0;
    const chunks = Math.floor(MAX_BODY_BYTES / (64 * 1024)) + 1;
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        oversizedPulls += 1;
        if (oversizedPulls > chunks) controller.close();
        else controller.enqueue(new Uint8Array(64 * 1024));
      },
    }, { highWaterMark: 0 });
    const bounded = await worker.fetch(new Request('https://s/api/settings/agent.power', {
      method: 'PUT', body: oversized, duplex: 'half', headers: { cookie: memberCookie, 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' },
    } as RequestInit), { ...e.env, ...OWNER_ENV });
    expect({ status: bounded.status, pulled: oversizedPulls, body: await bounded.json() })
      .toEqual({ status: 400, pulled: chunks + 1, body: { error: 'bad_request', reason: `body exceeds ${MAX_BODY_BYTES} bytes` } });
    expect(storedRows(e.sqlite)).toEqual(before);
    e.sqlite.close();
  });

  it('signs out an account whose member was removed, so it can still clear its cookie (#1491)', async () => {
    const { OWNER_ENV, ownerCookie } = await import('./helpers/owner.js');
    const e = sqliteEnv({ workerLogin: true });
    const res = await worker.fetch(new Request('https://s/auth/logout', {
      method: 'POST', headers: { cookie: await ownerCookie(e.db, Date.now(), '999999'), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' },
    }), { ...e.env, ...OWNER_ENV });
    expect({ status: res.status, clears: /Max-Age=0/i.test(res.headers.get('set-cookie') ?? '') }).toEqual({ status: 204, clears: true });
  });


  it('authenticates a member route by its bearer alone: a signed-in admin\'s cookie opens none of them', async () => {
    const { OWNER_ENV, ownerCookie } = await import('./helpers/owner.js');
    const e = sqliteEnv({ workerLogin: true });
    const cookie = await ownerCookie(e.db);
    const opened: string[] = [];
    for (const r of ROUTES.filter((x) => x.auth === 'member')) {
      const res = await worker.fetch(new Request(`https://s${concretePath(r.path)}`, {
        method: r.method, headers: { cookie, 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', [PROJECT_HEADER]: 'proj_1', ...PROTOCOL }, body: '{}',
      }), { ...e.env, ...OWNER_ENV });
      if (res.status !== 401) opened.push(`${r.method} ${r.path} ${res.status}`);
    }
    expect(opened).toEqual([]);
    expect({ events: count(e.sqlite, 'events'), blobs: count(e.sqlite, 'blobs') }).toEqual({ events: 0, blobs: 0 });
    e.sqlite.close();
  });

  it('sends the hosted shell with the same framing refusal the self-hosted server sends', () => {
    const [, everyPath] = /^\/\*\n((?:  .+\n?)+)/m.exec(readFileSync(join(import.meta.dir, '../../packages/myco-server/ui/public/_headers'), 'utf8')) ?? [];
    const hosted = Object.fromEntries((everyPath ?? '').trim().split('\n').map(line => line.trim().split(/:\s*(.*)/s)).map(([name, value]) => [name!.toLowerCase(), value]));
    expect(hosted).toMatchObject(FRAME_HEADERS);
  });
});
