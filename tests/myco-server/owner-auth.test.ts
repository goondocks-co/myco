import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import type { OutboundFetch } from '@myco-server-worker/core/adapters.js';
import { describe, it, expect } from 'bun:test';
import { SESSION_COOKIE, setCookie, signSession, verifySession } from '@myco-server-worker/auth/owner/cookie.js';

import { ownerConfig } from '@myco-server-worker/auth/owner/config.js';
import { OWNER_ENV, SESSION_SECRET } from './helpers/owner.js';
import { deploymentIdentity } from '@myco-server-worker/auth/authorization.js';

const SECRET = 'test-secret-value-not-a-real-one';
const COOKIE_TEST_AUD = 'deployment-cookie-contract';

const FULL = { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret', SESSION_SECRET };

describe('owner config', () => {

  it('is absent when the session secret is too short to resist offline attack', () => {
    expect(ownerConfig({ secrets: { ...FULL, SESSION_SECRET: 'x'.repeat(31) } } as never)).toBeNull();
    expect(ownerConfig({ secrets: { ...FULL, SESSION_SECRET: 'x'.repeat(32) } } as never)).not.toBeNull();
  });

});

import worker from '@myco-server-worker/index.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { cloudflareSourceOf } from '@myco-server-worker/platform/cloudflare/source.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MEMBER_TOKEN_TTL_MS, NO_RUNTIME_CLAIMS, refreshMemberToken } from '@myco-server-worker/auth/tokens.js';

async function ownerCookie(db: ReturnType<typeof sqliteEnv>['db'], now = Date.now()): Promise<string> {
  const value = await signSession(SESSION_SECRET, { aud: await deploymentIdentity(db), sub: '583231', login: 'octocat', iat: now, exp: now + 60_000 });
  return setCookie(value, 60).split(';')[0];
}

describe('owner route dispatch', () => {

  it('refuses a member token on an owner route without authenticating it: an unused successor stays unused and its predecessor live', async () => {
    const e = sqliteEnv();
    const now = Date.now();
    const root = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now - MEMBER_TOKEN_TTL_MS + 1_000);
    const minted = await refreshMemberToken(e.db, { memberId: 'mem_machine_1', tokenId: root.tokenId, machineId: 'machine_1', expiresAt: root.expiresAt,
      lineageRoot: root.tokenId, lineageStartedAt: now - MEMBER_TOKEN_TTL_MS + 1_000, runtime: NO_RUNTIME_CLAIMS }, now);
    if (!minted.refreshed) throw new Error('fixture: refresh refused');
    const credentials = () => ({ current: e.sqlite.query('SELECT * FROM member_credentials ORDER BY id').all(), retired: e.sqlite.query('SELECT * FROM member_tokens ORDER BY id').all() });
    const before = credentials();
    const res = await worker.fetch(
      new Request('https://s/auth/logout', { method: 'POST', headers: { authorization: `Bearer ${minted.token}`, 'cf-connecting-ip': '1.2.3.4' } }),
      { ...e.env, ...OWNER_ENV }
    );
    expect(res.status).toBe(401);
    expect(credentials()).toEqual(before);
  });

  it('refuses an owner session on a member route WITHOUT verifying it', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(
      new Request('https://s/events', { method: 'POST', headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4' }, body: '{}' }),
      { ...e.env, ...OWNER_ENV }
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer realm="myco"');
  });
});

import { OAUTH_STATE_COOKIE } from '@myco-server-worker/auth/owner/github.js';

/** Drives the worker with a supplied outbound fetch, the way the entry supplies the real one. */
const withFetch = (request: Request, env: unknown, fetchImpl: OutboundFetch) =>
  createServer({ now: () => Date.now(), sourceOf: cloudflareSourceOf, fetchImpl })
    .handleRequest(request, serverEnvFromBindings(env as never));

/** GitHub answering a sign-in: a token for the code, and this account for the token. */
const github = (id: number): OutboundFetch => async (input) => String((input as Request).url ?? input).includes('api.github.com')
  ? Response.json({ id, login: 'octocat' }) : Response.json({ access_token: 'gho_test' });

const cookieValue = (header: string, name: string): string | null => {
  for (const set of header.split(/,(?=[^ ;]+=)/)) {
    const t = set.trim();
    if (t.startsWith(`${name}=`)) return t.slice(name.length + 1).split(';')[0];
  }
  return null;
};

/** Starts a sign-in meant to end on `next`, and answers the state it plants. */
const begin = async (env: Parameters<typeof worker.fetch>[1], next = ''): Promise<string> =>
  cookieValue((await worker.fetch(new Request(`https://s/auth/login${next && `?next=${encodeURIComponent(next)}`}`, { headers: { 'cf-connecting-ip': '1.2.3.4' } }), env)).headers.get('set-cookie')!, OAUTH_STATE_COOKIE)!;

describe('sign-in', () => {

  it('returns a signed-out person to the dashboard page they asked for, and to the start for any other address', async () => {
    const e = sqliteEnv();
    const env = { ...e.env, ...OWNER_ENV };
    const landing = async (next: string) => {
      const state = await begin(env, next);
      const res = await withFetch(new Request(`https://s/auth/callback?code=c&state=${state}`, { headers: { 'cf-connecting-ip': '1.2.3.4', cookie: `${OAUTH_STATE_COOKIE}=${state}` } }), env, github(583231));
      expect(res.status).toBe(302);
      return res.headers.get('location');
    };
    expect(await landing('/settings/repositories?installation=41#github-app')).toBe('/settings/repositories?installation=41#github-app');
    for (const elsewhere of ['https://evil.example/settings', '//evil.example/settings', '/\\evil.example', '/auth/logout', 'settings']) expect(await landing(elsewhere)).toBe('/');
  });

  it('refuses a callback in any browser but the one its state was planted in, and a planted state this server never signed, without asking GitHub', async () => {
    const env = { ...sqliteEnv().env, ...OWNER_ENV };
    const signed = await begin(env);
    for (const [state, planted] of [[signed, ''], [signed, await begin(env)], ['zzz.yyy', 'zzz.yyy']]) {
      const res = await withFetch(new Request(`https://s/auth/callback?code=c&state=${state}`, { headers: { 'cf-connecting-ip': '1.2.3.4', cookie: `${OAUTH_STATE_COOKIE}=${planted}` } }), env,
        () => { throw new Error('a refused sign-in asked GitHub'); });
      expect([res.status, cookieValue(res.headers.get('set-cookie')!, SESSION_COOKIE)]).toEqual([400, null]);
    }
  });
});

describe('owner session cookie', () => {
  it('refuses a payload signed for another purpose with the same key', async () => {
    const { signPayload } = await import('@myco-server-worker/auth/owner/cookie.js');
    const foreign = await signPayload(SECRET, 'oauth_state', { sub: '1234567', login: 'octocat', iat: 1_000, exp: 9_000 } as never);
    expect(await verifySession(SECRET, foreign, 5_000, COOKIE_TEST_AUD)).toBeNull();
  });

  it('refuses a session signed with another secret', async () => {
    const signed = await signSession(SECRET, { aud: COOKIE_TEST_AUD, sub: '1234567', login: 'octocat', iat: 1_000, exp: 9_000 });
    expect(await verifySession('a-different-secret-entirely', signed, 5_000, COOKIE_TEST_AUD)).toBeNull();
  });

  it('refuses a tampered payload', async () => {
    const signed = await signSession(SECRET, { aud: COOKIE_TEST_AUD, sub: '1234567', login: 'octocat', iat: 1_000, exp: 9_000 });
    expect(signed).toMatch(MYCO_TOKENS.session.pattern);
    expect(await verifySession(SECRET, signed.slice(MYCO_TOKENS.session.prefix.length), 5_000, COOKIE_TEST_AUD)).toBeNull();
    const forged = `${MYCO_TOKENS.session.prefix}${btoa(JSON.stringify({ sub: '9999999', login: 'octocat', iat: 1_000, exp: 9_000 })).replace(/=+$/, '')}.${signed.split('.')[1]}`;
    expect(await verifySession(SECRET, forged, 5_000, COOKIE_TEST_AUD)).toBeNull();
  });

  it('refuses an expired session', async () => {
    const signed = await signSession(SECRET, { aud: COOKIE_TEST_AUD, sub: '1234567', login: 'octocat', iat: 1_000, exp: 9_000 });
    expect(await verifySession(SECRET, signed, 9_001, COOKIE_TEST_AUD)).toBeNull();
  });
});

describe('same-origin on state-changing owner routes', () => {
  it('refuses a cross-origin POST carrying a valid session', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(
      new Request('https://s/auth/logout', {
        method: 'POST',
        headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://evil.example' },
      }),
      { ...e.env, ...OWNER_ENV }
    );
    expect(res.status).toBe(403);
  });

  it('refuses a POST that offers no origin evidence at all', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(
      new Request('https://s/auth/logout', { method: 'POST', headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4' } }),
      { ...e.env, ...OWNER_ENV }
    );
    expect(res.status).toBe(403);
  });
});

describe('an account no member is linked to reaches nothing', () => {
  it('is refused on every member route, cookie signed by this server or not', async () => {
    const e = sqliteEnv();
    const now = Date.now();
    // Correctly signed by this server, but for a different GitHub account.
    const stranger = await signSession(SESSION_SECRET, { aud: await deploymentIdentity(e.db), sub: '999999', login: 'nobody', iat: now, exp: now + 60_000 });
    for (const path of ['/api/projects', '/api/status', '/api/credentials']) {
      const res = await worker.fetch(
        new Request(`https://s${path}`, { headers: { cookie: `${SESSION_COOKIE}=${stranger}`, 'cf-connecting-ip': '1.2.3.4' } }),
        { ...e.env, ...OWNER_ENV }
      );
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
  });
});

describe('the session cookie a browser actually receives', () => {
  it('carries every flag on the real Set-Cookie of a completed sign-in', async () => {
    const e = sqliteEnv();
    const env = { ...e.env, ...OWNER_ENV };
    const state = await begin(env);
    const res = await withFetch(
      new Request(`https://s/auth/callback?code=the-code&state=${encodeURIComponent(state)}`, {
        headers: { 'cf-connecting-ip': '1.2.3.4', cookie: `${OAUTH_STATE_COOKIE}=${state}` },
      }),
      env,
      async (input) => (String((input as Request).url ?? input).includes('api.github.com')
        ? Response.json({ id: 583231, login: 'octocat' })
        : Response.json({ access_token: 'gho_test' }))
    );
    const header = res.headers.getSetCookie().find((c) => c.startsWith(SESSION_COOKIE))!;
    expect(header).toBeDefined();
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=']) expect(header).toContain(flag);
    expect(header).not.toContain('Domain=');
    expect(res.headers.getSetCookie().length).toBe(2);
  });
});
