import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * `myco member link-github`: mints a one-time link for this root's membership
 * and prints the URL. The key rides the URL fragment; the request body is `{}`;
 * the browser opener runs only on request.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { LINK_REQUIRES_ADMIN_HINT, linkUrl, runLinkGithub } from '@myco/cli/member.js';
import { LINK_REQUIRES_ADMIN } from '@myco-server-worker/auth/members.js';
import { MEMBER_TOKEN_REFRESH_WINDOW_MS } from '@myco/member/constants.js';
import { IDENTITY_LINK_TTL_MS } from '@goondocks/myco-shared/member-protocol';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { classifyLinkAnswer, type FetchLike } from '@myco/member/transport.js';
import { ENV_MEMBER_TOKEN, resolveMemberProjectRoot } from '@myco/member/credential.js';
import { tempMycoHome } from './helpers/server.js';
import { recordingFetch, registerTestMember } from './helpers/hooks.js';

const SERVER_URL = 'https://member-test.invalid';
const KEY = MYCO_TOKENS.link.format('k'.repeat(43));

let mycoHome: string;
let root: string;
const savedHome = process.env.MYCO_HOME;
const savedToken = process.env[ENV_MEMBER_TOKEN];

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  delete process.env[ENV_MEMBER_TOKEN];
  root = resolveMemberProjectRoot(process.cwd());
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  if (savedToken === undefined) delete process.env[ENV_MEMBER_TOKEN]; else process.env[ENV_MEMBER_TOKEN] = savedToken;
});

const answering = (body: unknown, status = 200): FetchLike => async () => Response.json(body, { status });

describe('myco member link-github', () => {
  it('prints the link once, sends an empty body with the credential, and does not open a browser unless asked', async () => {
    const token = MYCO_TOKENS.member.format('a'.repeat(43));
    registerTestMember({ expiresAt: Date.now() + 2 * MEMBER_TOKEN_REFRESH_WINDOW_MS, mycoHome, token, projectId: 'proj_1', serverUrl: SERVER_URL, root });
    const { fetch, requests } = recordingFetch(answering({ persisted: true, key: KEY, expiresAt: 5 }));
    const out: string[] = [];
    const opened: string[] = [];
    const url = await runLinkGithub([], { mycoHome, cwd: root, fetch, stdout: (l) => out.push(l), stderr: () => {}, openBrowser: (u) => opened.push(u) });

    expect(url).toBe(`${SERVER_URL}/link#${KEY}`);
    expect(out[0]).toContain(`within ${IDENTITY_LINK_TTL_MS / 60_000} minutes`);
    expect(out.filter((l) => l.includes(KEY))).toEqual([`${SERVER_URL}/link#${KEY}`]);
    expect(opened).toEqual([]);
    expect(requests).toHaveLength(1);
    expect({ method: requests[0]!.method, path: requests[0]!.path, body: requests[0]!.body }).toEqual({ method: 'POST', path: '/members/link-github', body: '{}' });
    expect(requests[0]!.headers.authorization).toBe(`Bearer ${token}`);
  });

  it('hands the link to the browser with --open', async () => {
    registerTestMember({ expiresAt: Date.now() + 2 * MEMBER_TOKEN_REFRESH_WINDOW_MS, mycoHome, token: 'mt_' + 'a'.repeat(40), projectId: 'proj_1', serverUrl: SERVER_URL, root });
    const opened: string[] = [];
    await runLinkGithub(['--open'], { mycoHome, cwd: root, fetch: answering({ persisted: true, key: KEY, expiresAt: 5 }), stdout: () => {}, stderr: () => {}, openBrowser: (u) => opened.push(u) });
    expect(opened).toEqual([linkUrl(SERVER_URL, KEY)]);
  });

  it('refuses a root with no registry entry, naming the remedy, and never calls the server', async () => {
    const { fetch, requests } = recordingFetch(answering({ persisted: true, key: KEY, expiresAt: 5 }));
    const errs: string[] = [];
    const url = await runLinkGithub([], { mycoHome, cwd: root, fetch, stdout: () => {}, stderr: (l) => errs.push(l) });
    expect(url).toBeNull();
    expect(errs.join('\n')).toContain('no registry entry');
    expect(requests).toHaveLength(0);
    process.exitCode = 0;
  });

  it('reports a refused credential and an unknown option without quoting any value', async () => {
    registerTestMember({ expiresAt: Date.now() + 2 * MEMBER_TOKEN_REFRESH_WINDOW_MS, mycoHome, token: 'mt_' + 'a'.repeat(40), projectId: 'proj_1', serverUrl: SERVER_URL, root });
    const errs: string[] = [];
    expect(await runLinkGithub([], { mycoHome, cwd: root, fetch: answering({}, 401), stdout: () => {}, stderr: (l) => errs.push(l) })).toBeNull();
    expect(errs.join('\n')).toContain('refused this credential');
    expect(await runLinkGithub(['--bogus=secret'], { mycoHome, cwd: root, fetch: answering({}), stdout: () => {}, stderr: (l) => errs.push(l) })).toBeNull();
    expect(errs.join('\n')).toContain('unknown option --bogus');
    expect(errs.join('\n')).not.toContain('secret');
    process.exitCode = 0;
  });
});

describe('myco member link-github once the server has an admin (#1448)', () => {
  it('says only an admin can link the account now, and where they do it, with no link printed', async () => {
    registerTestMember({ expiresAt: Date.now() + 2 * MEMBER_TOKEN_REFRESH_WINDOW_MS, mycoHome, token: 'mt_' + 'a'.repeat(40), projectId: 'proj_1', serverUrl: SERVER_URL, root });
    const out: string[] = [];
    const errs: string[] = [];
    const answer = { persisted: false, code: 'link_requires_admin', reason: LINK_REQUIRES_ADMIN };
    expect(await runLinkGithub([], { mycoHome, cwd: root, fetch: answering(answer), stdout: (l) => out.push(l), stderr: (l) => errs.push(l) })).toBeNull();
    expect(errs).toEqual([`myco member link-github: ${LINK_REQUIRES_ADMIN_HINT}`]);
    expect(LINK_REQUIRES_ADMIN_HINT).toContain(`ask an admin to link yours in the dashboard's ${INVITE_CONTROLS.page} page`);
    expect(out).toEqual([]);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });
});

describe('classifyLinkAnswer', () => {
  it('classifies the shapes the route answers', () => {
    const response = (json: Record<string, unknown> | null, status = 200) => ({ kind: 'response' as const, status, protocolHeader: true, json });
    expect(classifyLinkAnswer(response({ persisted: true, key: KEY, expiresAt: 5 }))).toEqual({ class: 'linked', key: KEY, expiresAt: 5 });
    expect(classifyLinkAnswer(response({ persisted: false, code: 'unknown_field', reason: 'x' }))).toEqual({ class: 'refused', code: 'unknown_field', reason: 'x' });
    expect(classifyLinkAnswer(response(null))).toMatchObject({ class: 'retry' });
    expect(classifyLinkAnswer({ kind: 'transport', detail: 'down' })).toMatchObject({ class: 'retry' });
  });
});
