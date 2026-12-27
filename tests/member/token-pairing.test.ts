import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { drainBacklog, drainEntryBacklog } from '@myco/member/backlog.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { seedMachineSettings } from '@myco/member/machine-settings.js';
import { prefetchContext, warmProjectContext } from '@myco/member/prefetch.js';
import { refreshMembership } from '@myco/member/refresh.js';
import { deploymentKeyFor, deploymentPath, REGISTRY_VERSION, writeDeploymentMembership, writeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { sessionStatePath, updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { captureQueue } from '@myco/member/capture-health.js';
import { MemberSpool as ObservedSpool } from '@myco/member/capture-observations.js';
import { projectDiagnostics } from '@myco/member/diagnostics.js';
import { backfillTranscriptPrompts } from '@myco/member/transcript-prompts.js';
import { selectedDeploymentMembership } from '@myco/member/token-pairing.js';
import { ServerClient } from '@myco/member/transport.js';
import { tempMycoHome } from './helpers/server.js';
import { withFileLockSync } from '@myco/utils/lifecycle-lock.js';
import { withAsk } from '@myco/member/context-cache.js';
import { requestPromptContext } from '@myco/member/prompt-request.js';
import { shipSessionTranscripts } from '@myco/member/transcript.js';
import { memberSignedIn, readWaits } from '@myco/member/waiting-clocks.js';
import { reviewWaitingMembers, untoldOwnerLines, waitingMemberLines } from '@myco/member/waiting-members.js';
import { PENDING_UNASKED_TTL_MS } from '@myco/member/pending.js';
import { pruneDeliveredSessionState } from '@myco/member/retention.js';
import { run as runMemberCli } from '@myco/cli/member.js';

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

  it('is asked nothing more about once someone else signs in part-way, and its transcript is not read for them', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'one');
    captured(mycoHome, 'two');
    const claude = path.join(mycoHome, 'claude.jsonl');
    fs.writeFileSync(claude, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'private words' } })}\n`);
    for (const id of ['one', 'two']) updateSessionState(spool.dir, id, (state) => {
      Object.assign(state, { agent: 'claude-code', contextAsks: withAsk(undefined, { kind: 'start', at: 1 }), promptBackfill: { transcriptPath: claude, at: 1 } });
    });
    const sent: string[] = [];
    const client = new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'first-1' }, recording(sent, () => {
      signIn(mycoHome, 'mem_second', 'second-1');
      return Response.json({ persisted: true, context: '' });
    }));
    await prefetchContext({ spool, client, serverUrl: A, mycoHome, budget: unboundedBudget(), now: () => 20 });
    expect(sent).toEqual(['first-1 /context/session']);
    expect(backfillTranscriptPrompts(spool, () => 20)).toBe(0);
    signIn(mycoHome, 'mem_first', 'first-1');
    expect(backfillTranscriptPrompts(spool, () => 20)).toBe(2);
  });

  it('is still its member\'s once its state is delivered and gone, or damaged, and is nobody\'s to take where that cannot be told, until they say it is theirs', async () => {
    const mycoHome = tempMycoHome();
    const sent: string[] = [];
    const events = () => sent.splice(0).filter((line) => line.includes('event'));
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'delivered');
    await drainAs(mycoHome, 'first-1', sent);
    expect([events(), pruneDeliveredSessionState(spool, Date.now() + 400 * DAY), spool.stateSessionIds()]).toEqual([['first-1 event delivered'], 1, []]);
    captured(mycoHome, 'damaged');
    fs.writeFileSync(sessionStatePath(spool.dir, 'damaged'), '{torn', { mode: 0o600 });
    captured(mycoHome, 'misdated');
    updateSessionState(spool.dir, 'misdated', (state) => { Object.assign(state, { lastAckAt: 'yesterday' }); });
    signIn(mycoHome, undefined, 'by-hand');
    captured(mycoHome, 'untold');
    fs.writeFileSync(sessionStatePath(spool.dir, 'untold'), '{torn', { mode: 0o600 });
    // The second person's own hooks go on in every one of them.
    signIn(mycoHome, 'mem_second', 'second-1');
    for (const id of ['delivered', 'damaged', 'misdated', 'untold']) captured(mycoHome, id);
    captured(mycoHome, 'of-second');
    await drainAs(mycoHome, 'second-1', sent);
    expect(events()).toEqual(['second-1 event of-second']);
    expect(untoldOwnerLines(mycoHome)).toEqual([
      `Myco cannot tell who captured 1 session on this machine for ${A}, so it keeps it here and sends it for nobody. If it is yours, sign in with \`myco login ${A}\` and run \`myco member claim --server ${A}\`.`]);
    const said: string[] = [];
    await runMemberCli(['claim', '--server', A], { mycoHome, stdout: (line) => said.push(line) });
    expect(said).toEqual(['1 session is yours now. Run `myco member drain --all` to send it.']);
    await drainAs(mycoHome, 'second-1', sent);
    expect(events()).toEqual(['second-1 event untold', 'second-1 event untold']);
    signIn(mycoHome, 'mem_first', 'first-2');
    await drainAs(mycoHome, 'first-2', sent);
    expect(new Set(events())).toEqual(new Set(['delivered', 'damaged', 'misdated'].map((id) => `first-2 event ${id}`)));
  });

  it('keeps its member\'s name while the record of names cannot be read or started anew, and nobody claims it then', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'delivered');
    const record = path.join(mycoHome, 'member', 'session-owners', `${deploymentKeyFor(A)}.log`), older = `${record}.1`;
    fs.appendFileSync(record, `\n["filler","${'x'.repeat(1024 * 1024)}"]\n`);
    // The older file cannot be read, nor replaced by the one that is full.
    fs.mkdirSync(path.join(older, 'held'), { recursive: true });
    captured(mycoHome, 'begun-then');
    updateSessionState(spool.dir, 'delivered', (state) => { state.memberId = null; });
    signIn(mycoHome, 'mem_second', 'second-1');
    const said: string[] = [];
    await runMemberCli(['claim', '--server', A], { mycoHome, stdout: () => {}, stderr: (line) => said.push(line) });
    expect(said.join('')).toContain('2 sessions stay here');
    process.exitCode = 0;
    fs.rmSync(older, { recursive: true });
    expect(['delivered', 'begun-then', 'filler'].map((id) => spool.ownerOf(id))).toEqual(['mem_first', 'mem_first', 'x'.repeat(1024 * 1024)]);
    expect(untoldOwnerLines(mycoHome)).toEqual([]);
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

  it('costs one look at who is signed in, however much of it waits', () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    for (let i = 0; i < 20; i++) captured(mycoHome, `waiting-${i}`);
    const spool = new MemberSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome });
    signIn(mycoHome, 'mem_second', 'second-1');
    const read = spyOn(fs, 'readFileSync');
    try {
      const looks = (work: () => unknown): number => { read.mockClear(); work(); return read.mock.calls.filter(([file]) => file === deploymentPath(A, mycoHome)).length; };
      expect(looks(() => expect(spool.holdsWork()).toBe(false))).toBe(1);
      expect(looks(() => captureQueue(new ObservedSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome })))).toBeLessThan(4);
    } finally { read.mockRestore(); }
  });

  it('does not wait behind another member\'s retry clock', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    captured(mycoHome, 'of-first');
    const sent: string[] = [];
    // The second person signs in while the first person's request is under way: what it met is still the first person's.
    await drainAs(mycoHome, 'first-1', sent, { memberId: 'mem_first', answer: () => {
      signIn(mycoHome, 'mem_second', 'second-1');
      return new Response('{}', { status: 503, headers: { 'retry-after': '600', 'x-myco-protocol': '1' } });
    } });
    expect(sent).toEqual(['first-1 file']);
    captured(mycoHome, 'of-second');
    expect(new MemberSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome }).readLatch()).toBeNull();
    expect(await drainAs(mycoHome, 'second-1', sent)).toMatchObject({ endedBy: 'done' });
    expect(sent.slice(1)).toEqual(['second-1 file', 'second-1 event of-second']);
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

  it('ends after ninety days also where only the record names its member', () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'of-first');
    updateSessionState(spool.dir, 'of-first', (state) => { delete state.memberId; delete state.startedAt; });
    signIn(mycoHome, 'mem_second', 'second-1');
    waited(mycoHome, Date.UTC(2027, 0, 1), Date.UTC(2027, 0, 8) + PENDING_UNASKED_TTL_MS);
    expect(spool.sessionIds()).toEqual([]);
  });

  it('is not removed from under a person who signs in as its time runs out, moves by no look that only reports, and stops nothing when it cannot be looked at', async () => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'of-first');
    signIn(mycoHome, 'mem_second', 'second-1');
    const start = Date.UTC(2027, 0, 1), end = start + PENDING_UNASKED_TTL_MS;
    waited(mycoHome, start - 7 * DAY, end - DAY);
    const before = readWaits(A, mycoHome);
    await runMemberCli(['status'], { mycoHome, now: () => end + DAY, stdout: () => {}, stderr: () => {} });
    expect(readWaits(A, mycoHome)).toEqual(before);
    // A sign-in clears its member's clock first, so it has to wait while what that clock ended is being removed.
    const signInNow = () => withFileLockSync(path.join(mycoHome, 'member', 'waiting-members', `${deploymentKeyFor(A)}.json.lock`), () => 'through', { wait: false });
    expect(signInNow()).toBe('through');
    const remove = fs.rmSync;
    let refused = 0;
    const removing = spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (String(file).endsWith('of-first.jsonl')) { expect(signInNow).toThrow(); refused += 1; }
      remove(file, options);
    });
    try { reviewWaitingMembers(mycoHome, end + DAY); } finally { removing.mockRestore(); }
    expect([refused, spool.sessionIds()]).toEqual([1, []]);

    captured(mycoHome, 'of-second');
    signIn(mycoHome, 'mem_third', 'third-1');
    fs.rmSync(path.join(mycoHome, 'member', 'waiting-members'), { recursive: true });
    fs.writeFileSync(path.join(mycoHome, 'member', 'waiting-members'), '');
    const said: string[] = [];
    const told = spyOn(process.stderr, 'write').mockImplementation(((line: string) => { said.push(line); return true; }) as never);
    try { for (const at of [1, 2]) expect(() => reviewWaitingMembers(mycoHome, end + at * DAY)).not.toThrow(); } finally { told.mockRestore(); }
    expect(said.filter((line) => line.includes('could not be looked at'))).toHaveLength(1);
  });

  it.each([400, -400])('is not ended early, nor kept for ever, by a clock that was %i days off for a while', (off) => {
    const mycoHome = tempMycoHome();
    signIn(mycoHome, 'mem_first', 'first-1');
    const spool = captured(mycoHome, 'of-first');
    signIn(mycoHome, 'mem_second', 'second-1');
    const start = Date.UTC(2027, 0, 1);
    if (off > 0) reviewWaitingMembers(mycoHome, start);
    reviewWaitingMembers(mycoHome, start + off * DAY);
    reviewWaitingMembers(mycoHome, start + DAY);
    waited(mycoHome, start + DAY, start + 80 * DAY);
    expect(spool.sessionIds()).toEqual(['of-first']);
    waited(mycoHome, start + 80 * DAY, start + 92 * DAY);
    expect(spool.sessionIds()).toEqual([]);
    expect(readWaits(A, mycoHome)).toEqual({});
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

  it('keeps independent environment credentials while refusing a token known to another Deployment', () => {
    const mycoHome = tempMycoHome();
    membership(mycoHome, A, 'token-a');
    membership(mycoHome, B, 'token-b');
    const spool = new MemberSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome });
    const env = (token: string) => new ServerClient({ serverUrl: A, projectId: PROJECT, token }, undefined, { credentialSource: 'env' });
    expect(() => spool.assertProjectClient(env('independent-a'))).not.toThrow();
    expect(() => spool.assertProjectClient(env('token-b'))).toThrow('belongs to another Deployment');
    fs.writeFileSync(deploymentPath(B, mycoHome), '{invalid', { mode: 0o600 });
    expect(() => spool.assertProjectClient(env('independent-a'))).toThrow('memberships are unavailable');
  });

  it('fails closed on a missing or unreadable destination membership', () => {
    const mycoHome = tempMycoHome();
    const spool = new MemberSpool({ serverUrl: A, projectId: PROJECT }, { mycoHome });
    const client = new ServerClient({ serverUrl: A, projectId: PROJECT, token: 'token-a' });
    expect(() => spool.assertProjectClient(client)).toThrow('does not belong to its destination membership');
    membership(mycoHome, A, 'token-a');
    fs.writeFileSync(deploymentPath(A, mycoHome), '{invalid', { mode: 0o600 });
    expect(() => spool.assertProjectClient(client)).toThrow('destination membership is unavailable');
  });

  it('selects only an explicit or recorded default membership', () => {
    const mycoHome = tempMycoHome();
    membership(mycoHome, A, 'token-a');
    expect(selectedDeploymentMembership(mycoHome)).toBeNull();
    expect(selectedDeploymentMembership(mycoHome, A)?.serverUrl).toBe(A);
    membership(mycoHome, B, 'token-b');
    expect(selectedDeploymentMembership(mycoHome)).toBeNull();
    recordDefaultDeployment(B, { mycoHome });
    expect(selectedDeploymentMembership(mycoHome)?.serverUrl).toBe(B);
    expect(selectedDeploymentMembership(mycoHome, A)?.serverUrl).toBe(A);
    fs.writeFileSync(deploymentPath(B, mycoHome), '{invalid', { mode: 0o600 });
    expect(selectedDeploymentMembership(mycoHome)).toBeNull();
  });

  it('does not fetch machine settings with a token from another membership', async () => {
    const mycoHome = tempMycoHome();
    membership(mycoHome, A, 'token-a');
    membership(mycoHome, B, 'token-b');
    let calls = 0;
    const seeded = await seedMachineSettings({ serverUrl: A, token: 'token-b' }, {
      mycoHome, fetch: async () => { calls += 1; throw new Error('unexpected network request'); },
    });
    expect(seeded).toBe(false);
    expect(calls).toBe(0);
  });

  it('refuses a token recorded for two Deployments before ordinary and forced non-rotating refresh', async () => {
    for (const nonRotating of [false, true]) {
      const mycoHome = tempMycoHome();
      writeDeploymentMembership({ serverUrl: A, token: 'shared-token', machineId: 'machine_pairing', joinedAt: 1, updatedAt: 1, nonRotating }, { mycoHome });
      membership(mycoHome, B, 'shared-token');
      let fetches = 0;
      const fetch = async (): Promise<Response> => {
        fetches += 1;
        throw new Error('unexpected network request');
      };
      await expect(refreshMembership(A, { mycoHome, fetch, budget: unboundedBudget(), force: true }))
        .rejects.toThrow('belongs to another Deployment');
      expect(fetches).toBe(0);
    }
  });

  it('refuses the backlog refresh before any outbound request', async () => {
    const mycoHome = tempMycoHome();
    const entry: RegistryEntry = {
      version: REGISTRY_VERSION, root: path.join(mycoHome, 'repo'), projectId: PROJECT,
      serverUrl: A, token: 'shared-token', machineId: 'machine_pairing', joinedAt: 1, updatedAt: 1,
    };
    writeRegistryEntry(entry, { mycoHome });
    membership(mycoHome, B, 'shared-token');
    let fetches = 0;
    const fetch = async (): Promise<Response> => {
      fetches += 1;
      throw new Error('unexpected network request');
    };
    await expect(drainEntryBacklog(entry, { mycoHome, fetch })).rejects.toThrow('belongs to another Deployment');
    expect(fetches).toBe(0);
  });

  it('refuses context warming and pending prefetch before their requests', async () => {
    const mycoHome = tempMycoHome();
    membership(mycoHome, A, 'shared-token');
    membership(mycoHome, B, 'shared-token');
    const record = { serverUrl: A, projectId: PROJECT, token: 'shared-token' };
    const spool = new MemberSpool(record, { mycoHome });
    const sessionId = 'session-pairing-context';
    updateSessionState(spool.dir, sessionId, (state) => { state.contextAsks = withAsk(undefined, { kind: 'start', at: 1 }); });
    let fetches = 0;
    const fetch = async (): Promise<Response> => {
      fetches += 1;
      throw new Error('unexpected network request');
    };
    await expect(warmProjectContext(record, { mycoHome, fetch })).rejects.toThrow('belongs to another Deployment');
    await expect(prefetchContext({
      spool, client: new ServerClient(record, fetch), serverUrl: A, mycoHome, budget: unboundedBudget(), now: Date.now,
    })).rejects.toThrow('belongs to another Deployment');
    expect(fetches).toBe(0);
  });
});
