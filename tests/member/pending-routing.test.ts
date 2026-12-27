import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OutboundEvent } from '@myco/member/envelope.js';
import { rootKeyFor } from '@myco/member/auto-join.js';
import {
  askedAsAnother, autoJoinDir, clearJoinRequest, clearPendingImport, listAutoJoinStates, listJoinRequests, listPendingImports, markSessionsReported,
  noticeOnce, queueImport, readAutoJoinState, recordSessionSeen, requestJoin, unreportedSessions, writeAutoJoinState,
} from '@myco/member/auto-join.js';
import { flushHeldCapture } from '@myco/member/held.js';
import { appendPending, assignLegacyPending, discardPendingForRoot, expirePending, flushPending, listHeldEnds, listHeldJoins, listPending, pendingDir, pendingSpool, recordJoinEvidence, PENDING_MAX_RECORDS, PENDING_TTL_MS, PENDING_UNASKED_TTL_MS } from '@myco/member/pending.js';
import { deploymentKeyFor, deploymentPath, readDeploymentMembership, REGISTRY_VERSION, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { memberRoot } from '@myco/member/store.js';
import { readSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { readWaits } from '@myco/member/waiting-clocks.js';
import { reviewWaitingMembers, waitingMemberLines } from '@myco/member/waiting-members.js';

const FIRST = 'https://first.example';
const SECOND = 'https://second.example';
const WEEK = 7 * 24 * 60 * 60 * 1000;
const homes: string[] = [];
const home = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-pending-route-'));
  homes.push(dir);
  return dir;
};
const repo = { root: '/checkout/widget', rootKey: 'a'.repeat(32) };
const event = (sessionId: string): OutboundEvent => ({ envelope: {
  eventId: '00000000-0000-4000-8000-000000000001', sessionId, kind: 'session.start', createdAt: 1,
  channel: 'cli', producer: { adapter: 'claude-code', version: '1' }, payload: {},
} } as OutboundEvent);

afterEach(() => { for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('pending capture destination', () => {
  it('pins the normalized Deployment at staging and moves only to that Deployment', () => {
    const mycoHome = home();
    const first = { ...repo, serverUrl: `${FIRST}/` };
    const second = { ...repo, serverUrl: SECOND };
    const staged = pendingSpool(first, { login: {}, mycoHome, now: 1 });
    expect(staged?.dir).toBe(pendingDir(repo.rootKey, mycoHome, FIRST));
    expect(JSON.parse(fs.readFileSync(path.join(staged!.dir, 'pending.json'), 'utf8')).serverUrl).toBe(FIRST);
    const blobSource = staged!.stagerFor('first')(Buffer.from('held bytes'), 'text/plain');
    expect(appendPending(first, 'first', [{ ...event('first'), blobSource }], (state) => { state.promptId = 'prompt'; }, { login: {}, mycoHome, now: 2 })).toBe('pending');
    expect(appendPending(second, 'second', [event('second')], undefined, { login: {}, mycoHome, now: 3 })).toBe('pending');

    const wrong = new MemberSpool({ serverUrl: 'https://third.example', projectId: 'project' }, { mycoHome });
    expect(flushPending(repo.rootKey, wrong, { mycoHome, now: 4 })).toBe(0);
    expect(listPending({ mycoHome, now: 4 }).map((entry) => entry.serverUrl).sort()).toEqual([FIRST, SECOND]);

    const into = new MemberSpool({ serverUrl: FIRST, projectId: 'project' }, { mycoHome });
    expect(flushPending(repo.rootKey, into, { mycoHome, now: 5 })).toBe(1);
    expect(into.readRecords('first')).toHaveLength(1);
    expect(fs.readFileSync(into.readRecords('first')[0]!._blobSource!.path, 'utf8')).toBe('held bytes');
    expect(readSessionState(into.dir, 'first').promptId).toBe('prompt');
    expect(into.readRecords('second')).toHaveLength(0);
    expect(listPending({ mycoHome, now: 5 }).map((entry) => entry.serverUrl)).toEqual([SECOND]);
  });

  it('names the member who captured it through a join, is asked for by whoever is signed in, and ends by its own member\'s answers', () => {
    const mycoHome = home();
    const held = { ...repo, serverUrl: FIRST };
    const signIn = (memberId: string): void => writeDeploymentMembership({ serverUrl: FIRST, token: `token-${memberId}`, tokenId: `id-${memberId}`, memberId, machineId: 'test-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const answered = (now: number): void => recordJoinEvidence([repo.rootKey], FIRST, 'answered', readDeploymentMembership(FIRST, mycoHome), { mycoHome, now });
    signIn('mem_first');
    // The second person signs in while the hook runs: the capture is still the first person's.
    signIn('mem_second');
    appendPending(held, 'of-first', [event('of-first')], undefined, { login: { memberId: 'mem_first' }, mycoHome, now: 1 });
    // The folder is asked about for the first person's capture alone, and the second person is told of none of theirs.
    expect(listHeldJoins({ mycoHome, now: 2 }).map(({ root }) => root)).toEqual([repo.root]);
    expect(listPending({ mycoHome, now: 2 })).toEqual([]);
    expect(waitingMemberLines(mycoHome, 2)[0]).toStartWith('1 session waits on this machine for another person who uses this computer');
    appendPending(held, 'of-second', [event('of-second')], undefined, { login: { memberId: 'mem_second' }, mycoHome, now: 2 });
    answered(2);
    // The second person's capture ends by the answer they were given, the first person's does not.
    expect(listPending({ mycoHome, now: 2 + PENDING_TTL_MS })).toEqual([]);
    const spool = new MemberSpool(null, { mycoHome, dir: pendingDir(repo.rootKey, mycoHome, FIRST), initialize: false });
    expect(spool.sessionIds()).toEqual(['of-first']);
    // With nobody signed in, nothing that names a member is shown or used: the folder, the notice of its end, the last attempt.
    writeAutoJoinState({ ...held, label: 'widget', attemptAt: 2, nextAttemptAt: 3, outcome: 'missed', memberId: 'mem_second' }, mycoHome);
    const attempt = () => listAutoJoinStates(mycoHome).filter((state) => !askedAsAnother(state, mycoHome));
    expect([listHeldEnds(mycoHome).length, attempt().length]).toEqual([1, 1]);
    fs.rmSync(deploymentPath(FIRST, mycoHome));
    expect([listHeldEnds(mycoHome).length, attempt().length]).toEqual([0, 0]);
    // A login that does not say whose it is ends none of a named person's capture by an answer it was given.
    writeDeploymentMembership({ serverUrl: FIRST, token: 'token-by-hand', machineId: 'test-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    answered(3);
    expect(listPending({ mycoHome, now: 4 + 2 * PENDING_TTL_MS })).toEqual([]);
    expect(spool.sessionIds()).toEqual(['of-first']);
    signIn('mem_first');
    expect(listPending({ mycoHome, now: 2 + PENDING_TTL_MS })).toMatchObject([{ sessions: 1, discardAfter: null }]);
    // It joins its project while the second person is signed in, and still names the first.
    signIn('mem_second');
    const into = new MemberSpool({ serverUrl: FIRST, projectId: 'project' }, { mycoHome });
    expect(flushPending(repo.rootKey, into, { mycoHome, now: 3 + PENDING_TTL_MS })).toBe(1);
    expect(into.waitsForAnother('of-first')).toBe(true);
    signIn('mem_first');
    expect(into.waitsForAnother('of-first')).toBe(false);
  });

  it('ends by the time its own member was signed in to be answered, added up over their visits', () => {
    const mycoHome = home();
    const held = { ...repo, serverUrl: FIRST }, DAY = WEEK / 7;
    const signIn = (memberId: string, at: number): void => writeDeploymentMembership({ serverUrl: FIRST, token: `token-${memberId}`, tokenId: `id-${memberId}`, memberId, machineId: 'test-machine', joinedAt: 1, updatedAt: at }, { mycoHome });
    const listed = (at: number): number => listPending({ mycoHome, now: at }).length;
    signIn('mem_first', 1);
    appendPending(held, 'of-first', [event('of-first')], undefined, { login: { memberId: 'mem_first' }, mycoHome, now: 1 });
    recordJoinEvidence([repo.rootKey], FIRST, 'answered', readDeploymentMembership(FIRST, mycoHome), { mycoHome, now: 1 });
    for (let day = 1; day <= 4; day++) expect(listed(1 + day * DAY)).toBe(1);
    signIn('mem_second', 5 * DAY);
    listed(60 * DAY);
    signIn('mem_first', 100 * DAY);
    expect([listed(100 * DAY), listed(103 * DAY - 1), listed(103 * DAY)]).toEqual([1, 1, 0]);
  });

  it('keeps the bytes a project still has to send when the person who captured them leaves the repository, beside another person\'s capture', () => {
    const mycoHome = home(), root = fs.realpathSync(home());
    const held = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: FIRST };
    const signIn = (memberId: string): void => writeDeploymentMembership({ serverUrl: FIRST, token: `token-${memberId}`, memberId, machineId: 'test-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const files = ['mem_first', 'mem_second'].map((memberId) => {
      signIn(memberId);
      const login = { memberId };
      const blobSource = pendingSpool(held, { login, mycoHome, now: 1 })!.stagerFor(memberId)(Buffer.from(`bytes of ${memberId}`), 'text/plain');
      appendPending(held, memberId, [{ ...event(memberId), blobSource }], undefined, { login, mycoHome, now: 1 });
      return blobSource;
    });
    // Moved to its project before, with the bytes still named where they were held.
    new MemberSpool({ serverUrl: FIRST, projectId: 'project' }, { mycoHome }).captureAs({ memberId: 'mem_second' }).append('mem_second', { ...event('mem_second'), blobSource: files[1]! });
    discardPendingForRoot(root, mycoHome);
    const spool = new MemberSpool(null, { mycoHome, dir: pendingDir(held.rootKey, mycoHome, FIRST), initialize: false });
    expect([spool.sessionIds(), files.map(({ path: file }) => fs.existsSync(file))]).toEqual([['mem_first'], [true, true]]);
  });

  it('is removed ninety days after its member was last signed in, and the rest stays', () => {
    const mycoHome = home();
    const held = { ...repo, serverUrl: FIRST };
    const signIn = (memberId: string): void => writeDeploymentMembership({ serverUrl: FIRST, token: `token-${memberId}`, memberId, machineId: 'test-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    for (const memberId of ['mem_first', 'mem_second']) {
      signIn(memberId);
      appendPending(held, memberId, [event(memberId)], undefined, { login: { memberId }, mycoHome, now: 1 });
    }
    reviewWaitingMembers(mycoHome, 10);
    const spool = new MemberSpool(null, { mycoHome, dir: pendingDir(repo.rootKey, mycoHome, FIRST), initialize: false });
    for (let at = 10; at < 9 + PENDING_UNASKED_TTL_MS; at += WEEK) reviewWaitingMembers(mycoHome, at);
    reviewWaitingMembers(mycoHome, 9 + PENDING_UNASKED_TTL_MS);
    expect(spool.sessionIds().sort()).toEqual(['mem_first', 'mem_second']);
    reviewWaitingMembers(mycoHome, 10 + PENDING_UNASKED_TTL_MS);
    expect(spool.sessionIds()).toEqual(['mem_second']);
    // A clock ends with what it counts, whether it ran out or the capture went another way.
    signIn('mem_third');
    reviewWaitingMembers(mycoHome, 20 + PENDING_UNASKED_TTL_MS);
    expect(Object.keys(readWaits(FIRST, mycoHome))).toEqual(['mem_second']);
    fs.rmSync(spool.dir, { recursive: true });
    reviewWaitingMembers(mycoHome, 30 + PENDING_UNASKED_TTL_MS);
    expect(readWaits(FIRST, mycoHome)).toEqual({});
  });

  it('costs a hook no look at another member\'s sessions, however many are held', () => {
    const mycoHome = home();
    const held = { ...repo, serverUrl: FIRST };
    const signIn = (memberId: string): void => writeDeploymentMembership({ serverUrl: FIRST, token: `token-${memberId}`, memberId, machineId: 'test-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const hook = (memberId: string, sessionId: string): void => {
      signIn(memberId);
      expect(pendingSpool(held, { login: { memberId }, mycoHome, now: 1 })).not.toBeNull();
      appendPending(held, sessionId, [event(sessionId)], undefined, { login: { memberId }, mycoHome, now: 1 });
    };
    for (let i = 0; i < 5; i++) hook('mem_first', `of-first-${i}`);
    hook('mem_second', 'of-second');
    recordJoinEvidence([repo.rootKey], FIRST, 'answered', readDeploymentMembership(FIRST, mycoHome), { mycoHome, now: 2 });
    const read = spyOn(fs, 'readFileSync');
    try {
      hook('mem_second', 'of-second');
      expect(read.mock.calls.filter(([file]) => String(file).includes('of-first'))).toEqual([]);
    } finally { read.mockRestore(); }
  });

  it('takes a member\'s capture beside a full hold of another\'s when the record of owners is gone, and records nobody the state does not name', () => {
    const mycoHome = home(), held = { ...repo, serverUrl: FIRST }, dir = pendingDir(repo.rootKey, mycoHome, FIRST), list = path.join(memberRoot(mycoHome), 'session-owners', `${deploymentKeyFor(FIRST)}.log`);
    const signIn = (memberId: string): void => writeDeploymentMembership({ serverUrl: FIRST, token: `token-${memberId}`, memberId, machineId: 'test-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const first = { login: { memberId: 'mem_first' }, mycoHome, now: 1 }, second = { login: { memberId: 'mem_second' }, mycoHome, now: 1 };
    signIn('mem_first');
    appendPending(held, 'of-first', Array.from({ length: PENDING_MAX_RECORDS }, () => event('of-first')), undefined, first);
    fs.writeFileSync(path.join(dir, 'older.jsonl'), `${JSON.stringify(event('older').envelope)}\n`, { mode: 0o600 });
    appendPending(held, 'older', [event('older')], undefined, first);
    expect([readSessionState(dir, 'older').memberId, fs.readFileSync(list, 'utf8').includes('older')]).toEqual([undefined, false]);

    recordJoinEvidence([repo.rootKey], FIRST, 'answered', readDeploymentMembership(FIRST, mycoHome), { mycoHome, now: 1 });
    fs.rmSync(list);
    expect(pendingSpool(held, first)).toBeNull();
    signIn('mem_second');
    recordJoinEvidence([repo.rootKey], FIRST, 'answered', readDeploymentMembership(FIRST, mycoHome), { mycoHome, now: 1 });
    expect(pendingSpool(held, second)).not.toBeNull();
    expect(expirePending(repo.rootKey, { mycoHome, now: 2 + PENDING_TTL_MS, serverUrl: FIRST })).toBe(true);
    expect([fs.existsSync(path.join(dir, 'older.jsonl')), fs.existsSync(path.join(dir, 'of-first.jsonl'))]).toEqual([false, true]);
  });

  it('keeps a hook on its original Deployment when the repository binding changes while it runs', () => {
    const mycoHome = home();
    const held = { ...repo, rootKey: rootKeyFor(repo.root, mycoHome), serverUrl: FIRST };
    pendingSpool(held, { login: {}, mycoHome, now: 1 });
    appendPending(held, 'before', [event('before')], undefined, { login: {}, mycoHome, now: 1 });
    writeRegistryEntry({ version: REGISTRY_VERSION, root: repo.root, serverUrl: SECOND, projectId: 'other',
      token: 'test-token', machineId: 'test-machine', joinedAt: 2, updatedAt: 2 }, { mycoHome });
    expect(appendPending(held, 'after', [event('after')], undefined, { login: {}, mycoHome, now: 2 })).toBe('pending');
    expect(flushHeldCapture(repo.root, { serverUrl: SECOND, projectId: 'other' }, { mycoHome, now: 3 })).toBe(0);
    expect(new MemberSpool({ serverUrl: SECOND, projectId: 'other' }, { mycoHome }).readRecords('before')).toHaveLength(0);
    expect(listPending({ mycoHome, now: 3 }).map((entry) => entry.records)).toEqual([2]);
  });

  it('keeps legacy capture whose Deployment is unknown and lists ends for both known Deployments', () => {
    const mycoHome = home();
    appendPending(repo, 'legacy', [event('legacy')], undefined, { login: {}, mycoHome, now: 1 });
    const into = new MemberSpool({ serverUrl: FIRST, projectId: 'project' }, { mycoHome });
    expect(flushPending(repo.rootKey, into, { mycoHome, now: 2 })).toBe(0);
    expect(listPending({ mycoHome, now: 2 }).map((entry) => entry.serverUrl)).toEqual([undefined]);

    const now = PENDING_TTL_MS + 10;
    for (const [serverUrl, sessionId] of [[FIRST, 'first'], [SECOND, 'second']] as const) {
      appendPending({ ...repo, serverUrl }, sessionId, [event(sessionId)], undefined, { login: {}, mycoHome, now: 1 });
      recordJoinEvidence([repo.rootKey], serverUrl, 'answered', readDeploymentMembership(serverUrl, mycoHome), { mycoHome, now: 1 });
    }
    expect(listPending({ mycoHome, now }).map((entry) => entry.serverUrl)).toEqual([undefined]);
    expect(listHeldEnds(mycoHome).map((entry) => entry.serverUrl).sort()).toEqual([FIRST, SECOND]);
    expect(fs.existsSync(pendingDir(repo.rootKey, mycoHome))).toBe(true);
  });

  it('assigns legacy capture explicitly with a durable receipt and preserves its original records', () => {
    const mycoHome = home();
    const source = pendingSpool(repo, { login: {}, mycoHome, now: 1 })!;
    const blobSource = source.stagerFor('legacy')(Buffer.from('legacy bytes'), 'text/plain');
    appendPending(repo, 'legacy', [{ ...event('legacy'), blobSource }], (state) => { state.promptId = 'legacy-prompt'; }, { login: {}, mycoHome, now: 2 });
    const original = fs.readFileSync(path.join(source.dir, 'legacy.jsonl'));
    const route = { serverUrl: FIRST, projectId: 'project' };
    const assignmentAt = PENDING_TTL_MS + 4;

    expect(assignLegacyPending(repo.rootKey, route, { mycoHome, now: assignmentAt })).toBe(true);
    const into = new MemberSpool(route, { mycoHome });
    expect(expirePending(repo.rootKey, { mycoHome, now: assignmentAt + 1, serverUrl: FIRST })).toBe(false);
    fs.rmSync(path.join(source.dir, 'assignment.json'));
    expect(flushPending(repo.rootKey, into, { mycoHome, now: assignmentAt + 1 })).toBe(0);
    expect(assignLegacyPending(repo.rootKey, route, { mycoHome, now: assignmentAt + 2 })).toBe(true);
    expect(flushPending(repo.rootKey, into, { mycoHome, now: assignmentAt + 3 })).toBe(1);
    expect(assignLegacyPending(repo.rootKey, route, { mycoHome, now: assignmentAt + 4 })).toBe(false);
    expect(() => assignLegacyPending(repo.rootKey, { serverUrl: SECOND, projectId: 'other' }, { mycoHome, now: assignmentAt + 5 })).toThrow();
    expect(fs.readFileSync(path.join(source.dir, 'legacy.jsonl'))).toEqual(original);
    expect(fs.readFileSync(blobSource.path, 'utf8')).toBe('legacy bytes');
    expect(fs.readFileSync(into.readRecords('legacy')[0]!._blobSource!.path, 'utf8')).toBe('legacy bytes');
    expect(readSessionState(into.dir, 'legacy').promptId).toBe('legacy-prompt');
    expect(listPending({ mycoHome, now: PENDING_TTL_MS + 100 }).map((entry) => entry.assignedTo)).toEqual([route]);
  });
});

describe('auto-join destination state', () => {
  it('keeps session counts and notices independent for two Deployments', () => {
    const mycoHome = home();
    recordSessionSeen(repo.rootKey, 'same-session', mycoHome, FIRST, {});
    recordSessionSeen(repo.rootKey, 'same-session', mycoHome, SECOND, {});
    expect([unreportedSessions(repo.rootKey, mycoHome, FIRST, {}), unreportedSessions(repo.rootKey, mycoHome, SECOND, {})]).toEqual([1, 1]);
    markSessionsReported(repo.rootKey, 1, mycoHome, FIRST, {});
    expect([unreportedSessions(repo.rootKey, mycoHome, FIRST, {}), unreportedSessions(repo.rootKey, mycoHome, SECOND, {})]).toEqual([0, 1]);
    // Each member's sessions are counted to the server as theirs alone.
    recordSessionSeen(repo.rootKey, 'of-first', mycoHome, FIRST, { memberId: 'mem_first' });
    expect(['mem_first', 'mem_second'].map((memberId) => unreportedSessions(repo.rootKey, mycoHome, FIRST, { memberId }))).toEqual([1, 0]);
    markSessionsReported(repo.rootKey, 1, mycoHome, FIRST, { memberId: 'mem_first' });
    expect(unreportedSessions(repo.rootKey, mycoHome, FIRST, { memberId: 'mem_first' })).toBe(0);
    expect(noticeOnce('same-session', mycoHome, Date.now(), FIRST)).toBe(true);
    expect(noticeOnce('same-session', mycoHome, Date.now(), SECOND)).toBe(true);
    expect(noticeOnce('same-session', mycoHome, Date.now(), FIRST)).toBe(false);
  });

  it('retains separate join requests, import receipts, and attempt state after a default change', () => {
    const mycoHome = home();
    const repo = { root: '/checkout/widget', rootKey: rootKeyFor('/checkout/widget', mycoHome) };
    requestJoin(repo.root, repo.rootKey, FIRST, mycoHome, 1);
    requestJoin(repo.root, repo.rootKey, SECOND, mycoHome, 2);
    expect(listJoinRequests(mycoHome).map((request) => request.serverUrl)).toEqual([FIRST, SECOND]);
    clearJoinRequest(listJoinRequests(mycoHome)[0]!, mycoHome);
    expect(listJoinRequests(mycoHome).map((request) => request.serverUrl)).toEqual([SECOND]);

    for (const [serverUrl, projectId] of [[FIRST, 'first'], [SECOND, 'second']] as const) {
      queueImport({ ...repo, serverUrl, projectId, at: 1 }, mycoHome);
      writeAutoJoinState({ ...repo, serverUrl, projectId, label: 'widget', outcome: 'missed', attemptAt: 1 }, mycoHome);
    }
    queueImport({ ...repo, serverUrl: FIRST, projectId: 'rebound', at: 2 }, mycoHome);
    expect(listPendingImports(mycoHome).map((item) => `${item.serverUrl}/${item.projectId}`).sort()).toEqual([
      `${FIRST}/first`, `${FIRST}/rebound`, `${SECOND}/second`,
    ]);
    expect(listAutoJoinStates(mycoHome).map((state) => state.serverUrl).sort()).toEqual([FIRST, SECOND]);
    expect(readAutoJoinState(repo.rootKey, mycoHome, FIRST)?.projectId).toBe('first');
    expect(readAutoJoinState(repo.rootKey, mycoHome, SECOND)?.projectId).toBe('second');
    clearPendingImport(repo.rootKey, mycoHome, { serverUrl: FIRST, projectId: 'first' });
    expect(listPendingImports(mycoHome).map((item) => item.projectId).sort()).toEqual(['rebound', 'second']);
  });

  it('keeps an older join request with no recorded Deployment separate from a new request', () => {
    const mycoHome = home();
    const repo = { root: '/checkout/widget', rootKey: rootKeyFor('/checkout/widget', mycoHome) };
    const dir = path.join(autoJoinDir(mycoHome), 'requests');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${repo.rootKey}.json`), JSON.stringify({ ...repo, at: 1 }), { mode: 0o600 });
    requestJoin(repo.root, repo.rootKey, SECOND, mycoHome, 2);
    expect(listJoinRequests(mycoHome).map((item) => item.serverUrl)).toEqual([undefined, SECOND]);
  });
});
