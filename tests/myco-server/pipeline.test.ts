import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { refusingWrites } from './helpers/refusing-writes.js';
import { jsonBody } from '../helpers/json-body.js';
import { afterEach, describe, it, expect } from 'bun:test';

import worker from '@myco-server-worker/index.js';

import { mintMemberToken } from '@myco-server-worker/auth/tokens.js';
import { MAX_BLOB_BYTES, MIN_COMPAT_MEMBER_PROTOCOL, PROJECT_HEADER, PROTOCOL_HEADER, RETRY_AFTER_SECONDS, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { createIngestThrottle } from './helpers/throttle.js';
import { seedCredential } from './helpers/d1.js';
import { enterProjects, seedProjects } from './helpers/projects.js';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import { PROTOCOL, envelope, sqliteEnv } from './helpers/fixtures.js';

interface EnvOpts {
  sourceLimit?: number;
  tokenLimit?: number;
  authThrows?: boolean;
  writeThrows?: boolean;
  expiresAt?: number;
  revokedAt?: number | null;
  sourceLimitThrows?: boolean;
  tokenLimitThrows?: boolean;
  schemaVersion?: string | null;
}

const fixtures: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.sqlite.close();
});
const PROJECT = 'proj_pipeline';

async function envFor(token: string, opts: EnvOpts = {}) {
  const fixture = sqliteEnv();
  fixtures.push(fixture);
  await seedProjects(fixture.db, PROJECT);
  seedCredential(fixture.sqlite, {
    id: 'mt_1', memberId: 'mem_1', machineId: 'machine_1', hash: await sha256Hex(MYCO_TOKENS.member.digestInput(token)),
    expiresAt: opts.expiresAt ?? Date.now() + 1_000_000, revokedAt: opts.revokedAt ?? null,
  });
  fixture.sqlite.run("UPDATE members SET role='member' WHERE id='mem_1'");
  await enterProjects(fixture.db, 'mem_1', PROJECT);
  if (opts.schemaVersion === null) fixture.sqlite.run("DELETE FROM schema_meta WHERE key='version'");
  else if (opts.schemaVersion !== undefined) fixture.sqlite.query("UPDATE schema_meta SET value=? WHERE key='version'").run(opts.schemaVersion);
  const failure = () => { throw new Error('D1_ERROR: boom'); };
  const observe = (statement: PreparedStatement): PreparedStatement => ({
    ...statement,
    bind: (...values) => observe(statement.bind(...values)),
    run: async () => opts.writeThrows ? failure() : statement.run(),
  });
  const observed: RelationalStore = { ...fixture.db, prepare: sql => observe(fixture.db.prepare(sql)) };
  const db: RelationalStore = opts.writeThrows ? refusingWrites(observed, 'D1_ERROR: boom') : {
    prepare: sql => opts.authThrows ? failure() : observed.prepare(sql),
    batch: statements => fixture.db.batch(statements),
  };
  if (opts.authThrows) db.prepare = () => failure();
  return {
    ...fixture.env,
    MYCO_DB: db,
    SOURCE_LIMIT: opts.sourceLimitThrows ? { limit: async () => { throw new Error('limiter down'); } } : createIngestThrottle(opts.sourceLimit ?? 100, 60_000, 100, () => 0),
    TOKEN_LIMIT: opts.tokenLimitThrows ? { limit: async () => { throw new Error('limiter down'); } } : createIngestThrottle(opts.tokenLimit ?? 100, 60_000, 100, () => 0),
  };
}

const good = envelope();

const post = (token?: string, opts: { source?: string | null; body?: string; protocol?: string | null } = {}) => {
  const headers: Record<string, string> = { [PROJECT_HEADER]: PROJECT };
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.source !== null) headers['cf-connecting-ip'] = opts.source ?? '1.2.3.4';
  if (opts.protocol !== null) headers[PROTOCOL_HEADER] = opts.protocol ?? String(SERVER_PROTOCOL);
  return new Request('https://s/events', { method: 'POST', body: opts.body ?? JSON.stringify(good), headers });
};

describe('pipeline (via the deployed entry)', () => {

  it('refuses malformed credentials even when authentication storage is unavailable', async () => {
    const token = mintMemberToken();
    const env = await envFor(token, { authThrows: true });
    const random = MYCO_TOKENS.member.digestInput(token);
    for (const bad of [random, MYCO_TOKENS.run.format(random), `${token}x`, token.slice(0, 42), 'not a token', `${token.slice(0, 42)}!`]) {
      expect((await worker.fetch(post(bad), env)).status).toBe(401);
    }
    expect((await worker.fetch(post(token), env)).status).toBe(503);
  });

  it('answers 401 for an expired and for a revoked token', async () => {
    const token = mintMemberToken();
    expect((await worker.fetch(post(token), await envFor(token, { expiresAt: 1 }))).status).toBe(401);
    expect((await worker.fetch(post(token), await envFor(token, { revokedAt: 1 }))).status).toBe(401);
  });

  it('rate-limits anonymous failures by source and never refuses an authenticated member by source', async () => {
    const token = mintMemberToken();
    const env = await envFor(token, { sourceLimit: 2 });
    const random = MYCO_TOKENS.member.digestInput(token);
    expect((await worker.fetch(post(random), env)).status).toBe(401);
    expect((await worker.fetch(post(MYCO_TOKENS.run.format(random)), env)).status).toBe(401);
    const exhausted = await worker.fetch(post(mintMemberToken()), env);
    expect(exhausted.status).toBe(429);
    expect(exhausted.headers.get('retry-after')).toBeTruthy();
    expect((await worker.fetch(post(), env)).status).toBe(429);
    expect((await worker.fetch(post(token), env)).status).toBe(200);
    expect((await worker.fetch(post(mintMemberToken()), env)).status).toBe(429);
  });

  it('turns a post-auth storage failure into a retryable 503 with a reason, never 200 and never 500', async () => {
    const token = mintMemberToken();
    const res = await worker.fetch(post(token), await envFor(token, { writeThrows: true }));
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(String(RETRY_AFTER_SECONDS));
    expect(await jsonBody(res)).toEqual({ persisted: false, code: 'unavailable', reason: 'unavailable' });
  });

  it('answers 503 when the database schema version is not this build\'s, before any write and before any token decision', async () => {
    const token = mintMemberToken();
    expect((await worker.fetch(post(token), await envFor(token, { schemaVersion: '999', writeThrows: true }))).status).toBe(503);
    expect((await worker.fetch(post(token), await envFor(token, { schemaVersion: null, writeThrows: true }))).status).toBe(503);
    expect((await worker.fetch(post(mintMemberToken()), await envFor(token, { schemaVersion: '999' }))).status).toBe(503);
    expect((await worker.fetch(post(mintMemberToken()), await envFor(token, { schemaVersion: null }))).status).toBe(503);
  });

  it('logs failed authentication with a digest of the source, never the address', async () => {
    const token = mintMemberToken();
    const lines: string[] = [];
    const orig = console.log;
    console.log = (s: string) => { lines.push(s); };
    try {
      await worker.fetch(post(mintMemberToken(), { source: '203.0.113.7' }), await envFor(token));
    } finally { console.log = orig; }
    const failed = lines.map((l) => JSON.parse(l)).find((e) => e.kind === 'auth_failed');
    expect(failed).toBeDefined();
    expect(failed.source).toBe((await sha256Hex('203.0.113.7')).slice(0, 16));
    expect(JSON.stringify(failed)).not.toContain('203.0.113.7');
  });

  it('stamps security headers on 200, 401, 429, and 503', async () => {
    const token = mintMemberToken();
    const responses = [
      await worker.fetch(new Request('https://s/health'), {} as any),
      await worker.fetch(post(), await envFor(token)),
      await worker.fetch(post(token, { source: null }), await envFor(token)),
    ];
    const limitedEnv = await envFor(token, { sourceLimit: 0 });
    responses.push(await worker.fetch(post(), limitedEnv));
    expect(responses.map((r) => r.status)).toEqual([200, 401, 503, 429]);
    for (const res of responses) {
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('answers 409 with the supported range to a member outside the protocol window, after authentication', async () => {
    const token = mintMemberToken();
    const env = await envFor(token);
    for (const bad of [null, '', '0', String(SERVER_PROTOCOL + 1), '1.5', 'one', '1a', '+1']) {
      const res = await worker.fetch(post(token, { protocol: bad }), env);
      expect({ bad, status: res.status }).toEqual({ bad, status: 409 });
      expect(await jsonBody(res)).toEqual({ error: 'protocol_version_unsupported', server_protocol: SERVER_PROTOCOL, min_compat_member_protocol: MIN_COMPAT_MEMBER_PROTOCOL });
      expect(res.headers.get(PROTOCOL_HEADER)).toBe(String(SERVER_PROTOCOL));
    }
    expect((await worker.fetch(post(undefined, { protocol: null }), env)).status).toBe(401);
    expect((await worker.fetch(post(mintMemberToken(), { protocol: '999' }), env)).status).toBe(401);
    expect((await worker.fetch(post(token), env)).status).toBe(200);
  });

  it('refuses a stream route without content-length or over its cap before touching the body, and stamps the protocol header on every response', async () => {
    const token = mintMemberToken();
    const env = await envFor(token);
    const key = 'b'.repeat(64);
    const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array([1])); c.close(); } });
    const noLength = new Request(`https://s/blobs/${key}`, { method: 'POST', body, headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '1.2.3.4', [PROJECT_HEADER]: PROJECT, 'content-type': 'text/plain', ...PROTOCOL }, duplex: 'half' } as any);
    const res = await worker.fetch(noLength, env);
    expect(await jsonBody(res)).toEqual({ stored: false, code: 'content_length', final: false, reason: 'content-length required' });
    expect(res.headers.get(PROTOCOL_HEADER)).toBe(String(SERVER_PROTOCOL));
    expect({ used: noLength.bodyUsed, locked: noLength.body?.locked }).toEqual({ used: false, locked: false });
    const big = new Request(`https://s/blobs/${key}`, { method: 'POST', body: new Uint8Array(8), headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '1.2.3.4', [PROJECT_HEADER]: PROJECT, 'content-type': 'text/plain', 'content-length': String(MAX_BLOB_BYTES + 1), ...PROTOCOL } });
    expect(await jsonBody((await worker.fetch(big, env)))).toEqual({ stored: false, code: 'blob_cap', final: true, reason: expect.stringContaining(`the limit is ${MAX_BLOB_BYTES} bytes`) });
    for (const bad of ['-1', '1.5', 'x']) {
      const req = new Request(`https://s/blobs/${key}`, { method: 'POST', body: new Uint8Array(8), headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '1.2.3.4', [PROJECT_HEADER]: PROJECT, 'content-type': 'text/plain', 'content-length': bad, ...PROTOCOL } });
      expect(await jsonBody((await worker.fetch(req, env)))).toEqual({ stored: false, code: 'content_length', final: false, reason: 'content-length required' });
    }
  });

  it('discloses the protocol number only to authenticated members: never on /health or a 401', async () => {
    const env = await envFor(mintMemberToken());
    const health = await worker.fetch(new Request('https://s/health'), env);
    expect(health.headers.get(PROTOCOL_HEADER)).toBeNull();
    const anonymous = await worker.fetch(post(), env);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get(PROTOCOL_HEADER)).toBeNull();
    const wrong = await worker.fetch(post(mintMemberToken()), env);
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get(PROTOCOL_HEADER)).toBeNull();
  });
});
