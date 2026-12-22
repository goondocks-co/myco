/**
 * The write fence at the request: while an operator holds a maintenance claim, a dashboard session route, a sign-in
 * start and an enrolment answer the same retryable refusal a credential meets on a schema mismatch, on both targets,
 * and a signed-in request alone is told when an update is the reason, whether it holds the claim already or takes it mid-request;
 * and a member write fenced between its authentication and its commit stores nothing and is answered retryable, so the
 * member keeps the event in its spool.
 */
import { expect, it } from 'bun:test';
import { SERVER_UPDATING } from '@goondocks/myco-shared/live-marks';
import type { Database } from 'bun:sqlite';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { SESSION_COOKIE, signSession } from '@myco-server-worker/auth/owner/cookie.js';
import { PLACEMENT_OPERATION } from '@myco-server-worker/db/identity/placement-guard.js';
import { MAINTENANCE_CLAIM_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import { seededSqlite } from './helpers/d1.js';
import { envelope, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';

const CLAIM = JSON.stringify({ owner: 'tok_fixture', operation: 'update', claimed_at: 1 });
const RETRYABLE = { status: 503, retryAfter: true, body: { error: 'unavailable' } };
const UPDATING = { ...RETRYABLE, body: { error: 'unavailable', reasonCode: SERVER_UPDATING, target: 'cloudflare' } };
const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: () => { throw new Error('sign-in start makes no outbound call'); } });

const targets: [string, () => { env: ServerEnv; sqlite: Database }][] = [
  ['cloudflare', () => { const f = sqliteEnv(); return { env: { ...f.serverEnv, secrets: OWNER_ENV }, sqlite: f.sqlite }; }],
  ['self-hosted', () => { const sqlite = seededSqlite(); return { env: serverEnvFromBunConfig({ sqlite, blobDir: '/nonexistent-blobs', ...OWNER_ENV }), sqlite }; }],
];
const answer = async (response: Response) => ({ status: response.status, retryAfter: response.headers.has('retry-after'), body: await response.json() });
const claim = (sqlite: Database) => sqlite.run('INSERT INTO schema_meta(key,value) VALUES(?,?)', [MAINTENANCE_CLAIM_KEY, CLAIM]);

it.each(targets)('on %s, a claim refuses a dashboard session route, a sign-in start and an enrolment as retryable, storing nothing', async (name, build) => {
  const { env, sqlite } = build();
  const send = (path: string, init?: RequestInit) => server.handleRequest(new Request(`https://s${path}`, init), env).then(answer);
  claim(sqlite);
  expect({ session: await send('/api/status', { headers: { cookie: await ownerCookie(env.db) } }), signIn: await send('/auth/login'), enrol: await send('/auth/device/start', {
    method: 'POST', headers: { origin: 'https://s', 'content-type': 'application/json' }, body: JSON.stringify({ machineId: 'fenced_device', machineName: 'Laptop', os: 'linux' }) }),
  requests: (sqlite.query('SELECT COUNT(*) AS n FROM device_requests').get() as { n: number }).n })
    .toEqual({ session: { ...UPDATING, body: { ...UPDATING.body, target: name === 'cloudflare' ? name : 'local' } }, signIn: RETRYABLE, enrol: RETRYABLE, requests: 0 });
  // A session another secret signed, and a claim another operation holds, meet the bare refusal.
  const forged = `${SESSION_COOKIE}=${await signSession('another-session-secret-of-sufficient-length', { aud: 'x', sub: '1', login: 'x', iat: 0, exp: Date.now() + 60_000 })}`;
  expect(await send('/api/status', { headers: { cookie: forged } })).toEqual(RETRYABLE);
  sqlite.run('UPDATE schema_meta SET value=? WHERE key=?', [JSON.stringify({ owner: 'tok_fixture', operation: PLACEMENT_OPERATION, claimed_at: 1 }), MAINTENANCE_CLAIM_KEY]);
  expect(await send('/api/status', { headers: { cookie: await ownerCookie(env.db) } })).toEqual(RETRYABLE);
  sqlite.close();
});

it('rolls back a member event whose commit meets a claim taken after its authentication, answering retryable', async () => {
  let armed = false;
  const f = sqliteEnv({ onSql: (sql, sqlite) => { if (armed && /INSERT INTO events\b/.test(sql)) { armed = false; claim(sqlite); } } });
  const env = serverEnvFromBindings(f.env, f.deferred);
  const { token } = await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
  armed = true;
  const response = await server.handleRequest(memberPost(token, envelope({ eventId: uuid(71), payload: { promptId: uuid(72), text: 'fenced mid-flight', origin: 'user' } })), env);
  expect(await answer(response)).toEqual({ status: 503, retryAfter: true, body: { persisted: false, code: 'unavailable', reason: 'unavailable' } });
  expect({ armed, stored: (f.sqlite.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n }).toEqual({ armed: false, stored: 0 });
  f.sqlite.close();
});

it('names an update that takes its claim after a dashboard change was admitted, and stores nothing of the change', async () => {
  for (const [operation, answered] of [['update', UPDATING], [PLACEMENT_OPERATION, RETRYABLE]] as const) {
    let armed = false;
    const f = sqliteEnv({ onSql: (sql, sqlite) => {
      if (!armed || !/INSERT INTO deployment_settings\b/.test(sql)) return;
      armed = false;
      sqlite.run('INSERT INTO schema_meta(key,value) VALUES(?,?)', [MAINTENANCE_CLAIM_KEY, JSON.stringify({ owner: 'tok_fixture', operation, claimed_at: 1 })]);
    } });
    const env = { ...f.serverEnv, secrets: OWNER_ENV };
    const cookie = await ownerCookie(env.db);
    armed = true;
    const response = await server.handleRequest(new Request('https://s/api/settings/server.update.automatic', { method: 'PUT',
      headers: { cookie, origin: 'https://s', 'content-type': 'application/json', 'if-match': '0' }, body: JSON.stringify({ value: true }) }), env);
    expect({ operation, ...await answer(response) }).toEqual({ operation, ...answered });
    expect({ armed, stored: f.sqlite.query("SELECT value FROM deployment_settings WHERE leaf='server.update.automatic'").all() }).toEqual({ armed: false, stored: [] });
    f.sqlite.close();
  }
});
