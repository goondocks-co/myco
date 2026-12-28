import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as runMemberCli } from '@myco/cli/member.js';
import { MEMBER_TOKEN_REFRESH_WINDOW_MS } from '@myco/member/constants.js';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL, resolveMemberProjectRoot } from '@myco/member/credential.js';
import { loginEnded, refreshMemberCredential, refreshMembership, refreshableRoot } from '@myco/member/refresh.js';
import { readDeploymentMembership, readRegistryEntry, writeDeploymentMembership, writeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { MemberSpool } from '@myco/member/spool.js';
import { promptContextLogPrefix } from '@myco/member/context-diagnostics.js';
import { type FetchLike } from '@myco/member/transport.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { recordingFetch, registerTestMember, runHookWithHookRows as runHook } from './helpers/hooks.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_URL = 'https://member-test.invalid';
const PROJECT = 'proj_1';

let mycoHome: string;
let root: string;
const savedHome = process.env.MYCO_HOME;
const savedEnv = { url: process.env[ENV_SERVER_URL], token: process.env[ENV_MEMBER_TOKEN], project: process.env[ENV_PROJECT] };

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  root = resolveMemberProjectRoot(process.cwd());
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  for (const [name, value] of [[ENV_SERVER_URL, savedEnv.url], [ENV_MEMBER_TOKEN, savedEnv.token], [ENV_PROJECT, savedEnv.project]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** A rig whose member token was issued 6.5 days ago: live, and inside its refresh window. */
const nearExpiryRig = (): Promise<MemberRig> => memberRig({ now: Date.now() - 6.5 * DAY_MS });

const tokenRow = (rig: MemberRig, id: string): Record<string, unknown> =>
  rig.env.sqlite.query('SELECT predecessor_id, lineage_root, first_used_at, revoked_at FROM member_credentials WHERE id = ?').get(id) as Record<string, unknown>;

const refreshCalls = (spy: ReturnType<typeof recordingFetch>): number => spy.requests.filter((r) => r.path === '/tokens/refresh').length;
const eventCalls = (spy: ReturnType<typeof recordingFetch>): number => spy.requests.filter((r) => r.path === '/events').length;

const session = 'sess-refresh-1';
const transcriptFile = (): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-tx-')), `${session}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'user', cwd: root, message: { role: 'user', content: 'hello' }, uuid: 'u1', timestamp: '2026-01-01T00:00:00Z' }) + '\n');
  return file;
};

/** Copilot's prompt hook ships the prompt row, so each prompt is a live send the rotation can ride. */
/** A hook's own lines, without the member helper's progress lines (the helper runs inside `runHook` in these tests). */
const hookLines = (stderr: string): string => stderr.split('\n').filter((line) => !line.startsWith('[myco] helper:') && !line.startsWith(promptContextLogPrefix(SERVER_URL, PROJECT))).join('\n').trim();
const prompt = (fetchImpl: FetchLike, text: string) =>
  runHook('user-prompt-submit', { session_id: session, hook_event_name: 'UserPromptSubmit', transcript_path: transcriptFile(), prompt: text }, { helpers: 'run', fetch: fetchImpl, symbiont: 'windsurf' });

const budget = () => ({ connectTimeoutMs: 2_000, requestTimeoutMs: 10_000 });

describe('member token rotation', () => {
  it('a hook inside the window writes the successor before it delivers, and delivers on it: the predecessor is revoked at that first use', async () => {
    const rig = await nearExpiryRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    writeDeploymentMembership({ ...readDeploymentMembership(SERVER_URL, mycoHome)!, memberId: 'mem_machine_1' }, { mycoHome });
    const spy = recordingFetch(rig.fetch);

    await prompt(spy.fetch, 'first');
    expect(refreshCalls(spy)).toBe(1);
    expect(spy.requests[0].path).toBe('/tokens/refresh');
    const successor = readRegistryEntry(root, mycoHome)!;
    expect(successor.token).not.toBe(rig.token);
    expect(successor.tokenId).not.toBe(rig.tokenId);
    // A renewed token is the same member's: what they captured before it still goes.
    expect(successor.memberId).toBe('mem_machine_1');
    expect(successor.expiresAt).toBeGreaterThan(rig.expiresAt);
    expect(successor.refreshAfter).toBe(successor.expiresAt! - MEMBER_TOKEN_REFRESH_WINDOW_MS);
    expect(tokenRow(rig, successor.tokenId!)).toMatchObject({ predecessor_id: rig.tokenId, lineage_root: rig.tokenId, revoked_at: null });
    expect(tokenRow(rig, successor.tokenId!).first_used_at).not.toBeNull();
    expect(tokenRow(rig, rig.tokenId).revoked_at).not.toBeNull();
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);

    await prompt(spy.fetch, 'second');
    expect(rig.rows("events WHERE kind='prompt'")).toBe(2);
    // The successor's own window is a full TTL away: the second hook does not dial the refresh route.
    expect(refreshCalls(spy)).toBe(1);
  });

  it('an env-sourced credential never rotates, even with a registry entry for the same root beside it', async () => {
    const rig = await nearExpiryRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    process.env[ENV_SERVER_URL] = SERVER_URL;
    process.env[ENV_MEMBER_TOKEN] = rig.token;
    process.env[ENV_PROJECT] = PROJECT;
    const spy = recordingFetch(rig.fetch);

    const out = await runHook('user-prompt-submit', { session_id: session, hook_event_name: 'UserPromptSubmit', transcript_path: transcriptFile(), prompt: 'hello' }, { helpers: 'run', fetch: spy.fetch, credential: 'env', symbiont: 'windsurf' });
    // A credential from the environment delivers at the turn's end, in the hook.
    await runHook('stop', { session_id: session, hook_event_name: 'Stop', transcript_path: transcriptFile(), last_assistant_message: 'done' }, { helpers: 'run', fetch: spy.fetch, credential: 'env', symbiont: 'windsurf' });

    expect(hookLines(out.stderr)).toBe('');
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);
    expect(refreshCalls(spy)).toBe(0);
    expect(rig.rows('member_credentials')).toBe(1);
    expect(readRegistryEntry(root, mycoHome)!.token).toBe(rig.token);
    expect(refreshableRoot({ source: 'env', root })).toBeNull();
  });

  it('two concurrent refreshes write one successor; the loser continues on the predecessor', async () => {
    const rig = await nearExpiryRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    const spy = recordingFetch(rig.fetch);

    const [a, b] = await Promise.all([
      refreshMemberCredential(root, { mycoHome, fetch: spy.fetch, budget: budget() }),
      refreshMemberCredential(root, { mycoHome, fetch: spy.fetch, budget: budget() }),
    ]);

    expect([a.status, b.status].sort()).toEqual(['busy', 'refreshed']);
    expect(refreshCalls(spy)).toBe(1);
    expect(rig.rows('member_credentials')).toBe(2);
    const winner = a.status === 'refreshed' ? a : b;
    const loser = a.status === 'refreshed' ? b : a;
    expect(loser.entry!.token).toBe(rig.token);
    expect(tokenRow(rig, rig.tokenId).revoked_at).toBeNull();
    expect(readRegistryEntry(root, mycoHome)!.tokenId).toBe(winner.tokenId!);
  });

  it('a 401 on a live send re-reads the registry and retries the record once with the rotated token', async () => {
    const rig = await nearExpiryRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    // Another hook rotated and used the successor: this hook's token is revoked before it sends.
    await refreshMemberCredential(root, { mycoHome, fetch: rig.fetch, budget: budget() });
    const successor = readRegistryEntry(root, mycoHome)!;
    expect((await new ServerClient(successor, rig.fetch).refresh(budget())).class).toBe('refused');
    expect(tokenRow(rig, rig.tokenId).revoked_at).not.toBeNull();

    // This hook resolved the predecessor, recorded with a window it does not see open; the successor lands in the registry while its first send is in flight.
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt + 7 * DAY_MS, serverUrl: SERVER_URL });
    let swapped = false;
    const swapping: FetchLike = async (input, init) => {
      const req = new Request(input, init);
      if (!swapped && new URL(req.url).pathname === '/events') {
        swapped = true;
        writeRegistryEntry({ ...successor, updatedAt: Date.now() } satisfies RegistryEntry, { mycoHome });
      }
      return rig.fetch(req);
    };
    const spy = recordingFetch(swapping);

    const out = await prompt(spy.fetch, 'after rotation');

    // The refused send, the prompt with the rotated token, and the turn it starts.
    expect(eventCalls(spy)).toBe(3);
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);
    expect(new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome }).depth(session)).toBe(0);
    expect(out.stderr).not.toContain('myco login');
    expect(refreshCalls(spy)).toBe(0);
  });

  it('reads `lineage_expired` as final whichever server answers it — one built before #1417 answers it for age — and says the machine was inactive or its credential ended, and how to re-join', async () => {
    writeDeploymentMembership({ serverUrl: SERVER_URL, token: 'x'.repeat(43), expiresAt: Date.now() - DAY_MS, machineId: 'machine_1', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    let dials = 0;
    const olderServer: FetchLike = async () => { dials += 1; return Response.json({ refreshed: false, code: 'lineage_expired', reason: 'token lineage expired' }, { headers: { 'x-myco-protocol': '1' } }); };
    const lines: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let status: string;
    try {
      status = (await refreshMembership(SERVER_URL, { mycoHome, fetch: olderServer, budget: budget() })).status;
    } finally {
      process.stderr.write = write;
    }
    expect(status).toBe('lineage-expired');
    const held = readDeploymentMembership(SERVER_URL, mycoHome)!;
    expect(held.refreshTerminal).toBe(true);
    expect(loginEnded(held)).toBe(true);
    expect(lines.join('')).toContain('this machine was inactive too long, or its credential ended');
    expect(lines.join('')).toContain(`myco login ${SERVER_URL}`);
    expect(lines.join('')).not.toMatch(/90 days|lifetime|ceiling/);
    expect((await refreshMembership(SERVER_URL, { mycoHome, fetch: olderServer, budget: budget() })).status).toBe('not-due');
    expect(dials).toBe(1);
  });

  it('keeps a sign-in an older server refuses to renew for want of a Project, and asks again later', async () => {
    writeDeploymentMembership({ serverUrl: SERVER_URL, token: 'x'.repeat(43), expiresAt: Date.now() + DAY_MS, machineId: 'machine_1', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const olderServer: FetchLike = async () => Response.json({ refreshed: false, code: 'no_project', reason: 'no project' }, { headers: { 'x-myco-protocol': '1' } });
    expect((await refreshMembership(SERVER_URL, { mycoHome, fetch: olderServer, budget: budget() })).status).toBe('retry');
    expect(readDeploymentMembership(SERVER_URL, mycoHome)!.refreshTerminal).toBeUndefined();
  });
});

/** A rig whose credential its issuer minted not to rotate, issued `ageMs` ago. */
const nonRotatingRig = (ageMs: number): Promise<MemberRig> => memberRig({ now: Date.now() - ageMs, rotates: false });

describe('a credential minted not to rotate (#1420)', () => {
  it('in a registry: the first hook inside the window learns it does not rotate, records that without a terminal state, and delivers; nothing dials the refresh route again', async () => {
    const rig = await nonRotatingRig(6.5 * DAY_MS);
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    const spy = recordingFetch(rig.fetch);

    const first = await prompt(spy.fetch, 'first');
    expect(refreshCalls(spy)).toBe(1);
    const entry = readRegistryEntry(root, mycoHome)!;
    expect({ token: entry.token, nonRotating: entry.nonRotating, refreshTerminal: entry.refreshTerminal }).toEqual({ token: rig.token, nonRotating: true, refreshTerminal: false });
    expect(first.stderr).toContain('does not rotate');
    expect(first.stderr).not.toContain('Myco capture is not being delivered');
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);

    const second = await prompt(spy.fetch, 'second');
    expect(hookLines(second.stderr)).toBe('');
    expect(rig.rows("events WHERE kind='prompt'")).toBe(2);
    expect((await refreshMemberCredential(root, { mycoHome, fetch: spy.fetch, budget: budget() })).status).toBe('non-rotating');
    expect(refreshCalls(spy)).toBe(1);
    expect(rig.rows('member_credentials')).toBe(1);

    const out: string[] = [];
    await runMemberCli(['refresh'], { mycoHome, fetch: spy.fetch, stdout: (l) => out.push(l), stderr: () => undefined });
    expect(out.join('\n')).toContain('proj_1: this credential does not rotate');
    expect(refreshCalls(spy)).toBe(1);
  });

  it('in a registry, a 401 that is not the Deployment\'s (a proxy): the confirming dial finds the token live, nothing is recorded, no notice, and the next hook delivers', async () => {
    const rig = await nonRotatingRig(6.5 * DAY_MS);
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    await prompt(rig.fetch, 'before the proxy');
    let refuseOnce = true;
    const proxy: FetchLike = async (input, init) => {
      const req = new Request(input, init);
      if (refuseOnce && new URL(req.url).pathname === '/events') { refuseOnce = false; return new Response('{"error":"unauthorized"}', { status: 401 }); }
      return rig.fetch(req);
    };
    const spy = recordingFetch(proxy);

    const refused = await prompt(spy.fetch, 'through the proxy');

    expect(refreshCalls(spy)).toBe(1);
    const entry = readRegistryEntry(root, mycoHome)!;
    expect({ refusedAt: entry.refusedAt, expiresAt: entry.expiresAt }).toEqual({ refusedAt: undefined, expiresAt: rig.expiresAt });
    expect(refused.stderr).not.toContain('Myco capture is not being delivered');

    const next = await prompt(spy.fetch, 'after the proxy');
    expect(next.stderr).not.toContain('Myco capture is not being delivered');
    expect(rig.rows("events WHERE kind='prompt'")).toBe(3);
    expect(new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome }).depth(session)).toBe(0);
  });
});
