import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import { drainBacklog } from '@myco/member/backlog.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { seedMachineSettings } from '@myco/member/machine-settings.js';
import { refreshMembership } from '@myco/member/refresh.js';
import { REGISTRY_VERSION, writeDeploymentMembership } from '@myco/member/registry.js';
import { updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { captureQueue } from '@myco/member/capture-health.js';
import { MemberSpool as ObservedSpool } from '@myco/member/capture-observations.js';
import { projectDiagnostics } from '@myco/member/diagnostics.js';
import { ServerClient } from '@myco/member/transport.js';
import { tempMycoHome } from './helpers/server.js';
import { requestPromptContext } from '@myco/member/prompt-request.js';
import { shipSessionTranscripts } from '@myco/member/transcript.js';
import { memberSignedIn } from '@myco/member/waiting-clocks.js';
import { reviewWaitingMembers, waitingMemberLines } from '@myco/member/waiting-members.js';
import { PENDING_UNASKED_TTL_MS } from '@myco/member/pending.js';

const A = 'https://a.example';
const B = 'https://b.example';
const PROJECT = 'proj_pairing';
const membership = (mycoHome: string, serverUrl: string, token: string): void => {
  writeDeploymentMembership({ serverUrl, token, machineId: 'machine_pairing', joinedAt: 1, updatedAt: 1 }, { mycoHome });
};

/** Sign in at a server as a member, with a token of that sign-in's own. */
const signIn = (mycoHome: string, memberId: string | undefined, token: string, serverUrl = A): void =>
  writeDeploymentMembership({ serverUrl, token, memberId, machineId: 'machine_pairing', joinedAt: 1, updatedAt: 1 }, { mycoHome });

/** Capture a session, with a file of its own, as whoever is signed in. */
const captured = (mycoHome: string, sessionId: string, serverUrl = A): MemberSpool => {
  const spool = new MemberSpool({ serverUrl, projectId: PROJECT }, { mycoHome });
  const stage = spool.stagerFor(sessionId);
  spool.captureAs({ memberId: spool.login?.memberId }).append(sessionId, { ...sessionStartEvent({ agent: 'claude-code', sessionId, stage, now: () => 1 }, { startedAt: 1, originPath: '/checkout' }), blobSource: stage(Buffer.from(`file of ${sessionId}`), 'text/plain') });
  return spool;
};

/** A server that records each session's request with the token's name, answering as `answer` says. */
const recording = (sent: string[], answer: () => Response = () => Response.json({ persisted: true, stored: true })) => async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const as = request.headers.get('authorization')!.replace('Bearer ', '');
  const { pathname } = new URL(request.url);
  sent.push(pathname === '/events' ? `${as} event ${(await request.json() as { sessionId: string }).sessionId}` : `${as} ${pathname.startsWith('/blobs/') ? 'file' : pathname}`);
  return answer();
};
const DAY = 86_400_000;
const drainAs = (mycoHome: string, token: string, sent: string[], opts: { answer?: () => Response; now?: number; env?: boolean; serverUrl?: string; memberId?: string } = {}) => {
  const serverUrl = opts.serverUrl ?? A;
  return drainBacklog(new MemberSpool({ serverUrl, projectId: PROJECT }, { mycoHome }),
    new ServerClient({ serverUrl, projectId: PROJECT, token, memberId: opts.memberId }, recording(sent, opts.answer), opts.env ? { credentialSource: 'env' } : {}),
    unboundedBudget(), { now: () => opts.now ?? 10, machineId: 'machine_pairing' });
};

/** The looks a machine in use takes at the clocks between two moments, one a week, and the one at the last. */
const waited = (mycoHome: string, from: number, to: number): void => {
  for (let at = from + 7 * DAY; at < to; at += 7 * DAY) reviewWaitingMembers(mycoHome, at);
  reviewWaitingMembers(mycoHome, to);
};

describe('capture of more than one member', () => {
  it('is sent as the member who captured it, however they sign in again, and as nobody else', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'of-first');
    signIn(mycoHome, undefined, 'unnamed');
    captured(mycoHome, 'of-nobody');
    signIn(mycoHome, 'mem_second', 'second-1');
    captured(mycoHome, 'of-second');
    const sent: string[] = [];
    await drainAs(mycoHome, 'second-1', sent);
    expect(sent.sort()).toEqual(['second-1 event of-nobody', 'second-1 event of-second', 'second-1 file', 'second-1 file']);
    // A hook of the second person goes on in the first person's session: it is still the first person's.
    captured(mycoHome, 'of-first');
    const client = new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'second-1' }, recording(sent));
    const ctx = { agent: 'claude-code', sessionId: 'of-first', stage: spool.stagerFor('of-first') };
    expect(await spool.drainSession('of-first', client, unboundedBudget())).toMatchObject({ skipped: 'another-member', sent: 0, remaining: 2 });
    expect(await shipSessionTranscripts(ctx, spool, client, unboundedBudget(), { machineId: 'm' })).toEqual({ shipped: 0, endedBy: 'another-member' });
    expect(await requestPromptContext({ spool, client, mycoHome, sessionId: 'of-first', budget: unboundedBudget(), capMs: 1000, now: () => 20 }, { kind: 'prompt', text: 'private', at: 1 })).toBeUndefined();
    expect(sent).toHaveLength(4);
    signIn(mycoHome, 'mem_first', 'first-2');
    await drainAs(mycoHome, 'first-2', sent);
    expect(sent.slice(4).filter((line) => line.includes('event'))).toEqual(['first-2 event of-first', 'first-2 event of-first']);
    expect(spool.sessionIds()).toEqual([]);
  });

  it('is asked of the server it is for, and waits for a login that says whose it is', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    signIn(mycoHome, 'mem_first', 'first-at-b', B);
    captured(mycoHome, 'at-a');
    captured(mycoHome, 'at-b', B);
    signIn(mycoHome, 'mem_second', 'second-1');
    const sent: string[] = [];
    await drainAs(mycoHome, 'second-1', sent);
    expect(sent).toEqual([]);
    await drainAs(mycoHome, 'first-at-b', sent, { serverUrl: B });
    expect(sent.splice(0)).toEqual(['first-at-b file', 'first-at-b event at-b']);
    // A token given by hand, or by the environment, sends what names nobody and leaves the rest, and the person is told why.
    signIn(mycoHome, undefined, 'by-hand');
    captured(mycoHome, 'of-nobody');
    await drainAs(mycoHome, 'by-hand', sent);
    captured(mycoHome, 'of-ci');
    await drainAs(mycoHome, 'sandbox', sent, { env: true });
    expect(sent).toEqual(['by-hand file', 'by-hand event of-nobody', 'sandbox file', 'sandbox event of-ci']);
    expect(waitingMemberLines(mycoHome, 0)).toEqual([
      `1 session waits on this machine for the person who captured it: the sign-in in use for ${A} does not say whose it is. If that is you, run \`myco login ${A}\`. Nothing is lost until 1970-04-01.`]);
  });

  it('is named before its first line is on disk, so a hook killed there leaves it its own', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const append = fs.appendFileSync;
    const killed = spyOn(fs, 'appendFileSync').mockImplementation(((file: string, ...rest: [string]) => {
      append(file, ...rest);
      if (String(file).endsWith('of-first.jsonl')) throw new Error('killed');
    }) as typeof fs.appendFileSync);
    try { expect(() => captured(mycoHome, 'of-first')).toThrow('killed'); } finally { killed.mockRestore(); }
    const sent: string[] = [];
    signIn(mycoHome, 'mem_second', 'second-1');
    await drainAs(mycoHome, 'second-1', sent);
    expect(sent).toEqual([]);
    signIn(mycoHome, 'mem_first', 'first-1');
    captured(mycoHome, 'of-first');
    await drainAs(mycoHome, 'first-1', sent);
    expect(sent.filter((line) => line.includes('event'))).toEqual(['first-1 event of-first', 'first-1 event of-first']);
  });

  it('is left out of every report to someone else', () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'of-first');
    updateSessionState(spool.dir, 'of-first', (state) => { state.lastDeliveryAt = 5; state.pendingLosses = [{ key: 'lost', kind: 'plan', at: 5 }]; });
    spool.appendRefused({ eventId: 'e', sessionId: 'of-first', kind: 'prompt', code: 'parse', reason: 'their words', at: 5 });
    const told = () => {
      const facts = projectDiagnostics({ version: REGISTRY_VERSION, root: '/checkout', projectId: PROJECT, serverUrl: A, token: 'any', machineId: 'machine_pairing', joinedAt: 1, updatedAt: 1 }, mycoHome, 10);
      return [facts.refusals.entries.length, facts.spool.lastDeliveryAt, facts.captureLoss, captureQueue(new ObservedSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome })).lastDeliveryAt];
    };
    expect(told()).toEqual([1, 5, { readable: true, payloads: 0, plans: 1, records: 0 }, 5]);
    signIn(mycoHome, 'mem_second', 'second-1');
    expect(told()).toEqual([0, null, { readable: true, payloads: 0, plans: 0, records: 0 }, undefined]);
  });

  it('is told without a name, ends ninety days after its own member was last signed in, and takes nobody else\'s with it', () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, undefined, 'unnamed');
    captured(mycoHome, 'of-nobody');
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'of-first');
    signIn(mycoHome, 'mem_second', 'second-1');
    captured(mycoHome, 'of-second');
    const start = Date.UTC(2027, 0, 1);
    reviewWaitingMembers(mycoHome, start);
    expect(waitingMemberLines(mycoHome, start + DAY)).toEqual([
      `1 session waits on this machine for another person who uses this computer to sign in to ${A}. Myco sends it then. Nothing is lost until 2027-04-01.`]);
    signIn(mycoHome, 'mem_third', 'third-1');
    waited(mycoHome, start, start + 30 * DAY);
    expect(waitingMemberLines(mycoHome, start + 30 * DAY)).toEqual([
      `2 sessions wait on this machine for other people who use this computer to sign in to ${A}. Myco sends them then. Nothing is lost until 2027-04-01.`]);
    waited(mycoHome, start + 30 * DAY, start + PENDING_UNASKED_TTL_MS - 1);
    expect(spool.sessionIds().sort()).toEqual(['of-first', 'of-nobody', 'of-second']);
    reviewWaitingMembers(mycoHome, start + PENDING_UNASKED_TTL_MS);
    expect(spool.sessionIds().sort()).toEqual(['of-nobody', 'of-second']);
    // Signing in again gives a member's capture its whole time once more.
    signIn(mycoHome, 'mem_second', 'second-2');
    memberSignedIn(A, 'mem_second', mycoHome);
    signIn(mycoHome, 'mem_third', 'third-1');
    reviewWaitingMembers(mycoHome, start + 200 * DAY);
    expect(spool.sessionIds().sort()).toEqual(['of-nobody', 'of-second']);
  });
});

describe('member destination token pairing', () => {
  it('rejects a same-URL and Project client holding another Deployment token before outbound', async () => {
    const mycoHome = tempMycoHome();
    membership(mycoHome, A, 'token-a');
    membership(mycoHome, B, 'token-b');
    const spool = new MemberSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome });
    expect(() => spool.assertProjectClient(new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'token-b' })))
      .toThrow('belongs to another Deployment');
    expect(() => spool.assertProjectClient(new ServerClient({ serverUrl: `${A}/`, projectId: PROJECT, token: 'token-a' })))
      .not.toThrow();
    membership(mycoHome, A, 'token-a-rotated');
    expect(() => spool.assertProjectClient(new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'token-a' })))
      .toThrow('does not belong to its destination membership');
    expect(() => spool.assertProjectClient(new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'token-a-rotated' })))
      .not.toThrow();
    const sessionId = 'session-pairing';
    spool.captureAs({}).append(sessionId, sessionStartEvent({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), now: () => 1 }, { startedAt: 1, originPath: '/checkout' }));
    let fetches = 0;
    const fetch = async (): Promise<Response> => {
      fetches += 1;
      return new Response(JSON.stringify({ persisted: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await expect(spool.drainSession(sessionId, new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'token-b' }, fetch), unboundedBudget()))
      .rejects.toThrow('belongs to another Deployment');
    expect(fetches).toBe(0);
    expect(await spool.drainSession(sessionId, new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'token-a-rotated' }, fetch), unboundedBudget()))
      .toMatchObject({ acked: 1, remaining: 0 });
    expect(fetches).toBe(1);
  });

  it('sends another Deployment\'s token with no question about settings and no renewal', async () => {
    let calls = 0;
    const fetch = async (): Promise<Response> => { calls += 1; throw new Error('unexpected network request'); };
    const mycoHome = tempMycoHome();
    membership(mycoHome, A, 'token-a');
    membership(mycoHome, B, 'token-b');
    expect(await seedMachineSettings({ serverUrl: A, token: 'token-b' }, { mycoHome, fetch })).toBe(false);
    for (const nonRotating of [false, true]) {
      writeDeploymentMembership({ serverUrl: A, token: 'token-b', machineId: 'machine_pairing', joinedAt: 1, updatedAt: 1, nonRotating }, { mycoHome });
      await expect(refreshMembership(A, { mycoHome, fetch, budget: unboundedBudget(), force: true })).rejects.toThrow('belongs to another Deployment');
    }
    expect(calls).toBe(0);
  });
});
