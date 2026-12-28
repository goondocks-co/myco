import { publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
/**
 * A member that could not deliver for a while — offline past its token's TTL,
 * or holding a credential the Deployment refuses — through the real hooks and
 * the in-process worker.
 *
 * A lapsed token of a lineage refreshed within the inactivity bound renews on
 * the first hook back and that hook delivers on it, however old the lineage. A refusal that is final is recorded and said, on stderr and in
 * the session-start injection. What was captured meanwhile, the turn-end
 * transcript included, stays on disk and reaches the Deployment once a new
 * credential is in place, from the next probing hook of any session, after
 * that session's own delivery and inside its budget — once, with no turn
 * doubled.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMBER_LINEAGE_IDLE_MS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { drainBacklog } from '@myco/member/backlog.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { recordJoinAnswer } from '@myco/member/join-code.js';
import { refreshDue } from '@myco/member/refresh.js';
import { readRegistryEntry } from '@myco/member/registry.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { shipSession } from '@myco/member/import.js';
import { shipTranscriptSegments, transcriptPointerFor } from '@myco/member/transcript.js';
import { ServerClient } from './helpers/env-client.js';
import { SEND_FLOOR_BYTES } from '@myco/member/constants.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { recordingFetch, registerTestMember, runHook } from './helpers/hooks.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_URL = 'https://member-test.invalid';
const PROJECT = 'proj_1';
const NOT_DELIVERED = 'capture is not being delivered';
const INACTIVE = 'the machine was inactive too long, or its credential ended';
const TWO_PLACES = 'was used from two places and has been revoked for safety';

let mycoHome: string;
let root: string;
const savedHome = process.env.MYCO_HOME;

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  root = resolveMemberProjectRoot(process.cwd());
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  setSystemTime();
});

const transcript = (sessionId: string, text: string): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-tx-')), `${sessionId}.jsonl`);
  fs.writeFileSync(file, [
    { type: 'user', cwd: '/work/repo', promptId: `p-${sessionId}`, uuid: `u-${sessionId}`, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: text } },
    { type: 'assistant', uuid: `a-${sessionId}`, timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: `re: ${text}` }], stop_reason: 'end_turn' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
};

/** One whole session as its hooks run it: start, a turn end that ships the transcript, and the end. */
async function session(fetchImpl: Parameters<typeof runHook>[2]['fetch'], sessionId: string, text: string) {
  const tx = transcript(sessionId, text);
  const start = await runHook('session-start', { session_id: sessionId, hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: fetchImpl });
  const stop = await runHook('stop', { session_id: sessionId, hook_event_name: 'Stop', transcript_path: tx, cwd: '/work/repo', last_assistant_message: `re: ${text}` }, { helpers: 'run', fetch: fetchImpl });
  const end = await runHook('session-end', { session_id: sessionId, hook_event_name: 'SessionEnd', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: fetchImpl });
  return { tx, start, stop, end };
}

async function parseAll(rig: MemberRig): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) if ((await publishFixtureDocuments(rig.env.serverEnv, Date.now())).changed === 0) return;
}

const prompts = (rig: MemberRig): string[] =>
  (rig.env.sqlite.query('SELECT preview AS text FROM session_prompts ORDER BY preview').all() as Array<{ text: string }>).map((r) => r.text);
const segmentsOf = (rig: MemberRig, sessionId: string): number =>
  (rig.env.sqlite.query('SELECT COUNT(*) AS n FROM transcript_segments s JOIN transcripts t ON t.transcript_id = s.transcript_id WHERE t.session_id = ?').get(sessionId) as { n: number }).n;
const revoke = (rig: MemberRig, tokenId: string): void => { rig.env.sqlite.query('UPDATE member_credentials SET revoked_at = ? WHERE id = ?').run(Date.now(), tokenId); };

/** A second holder of the credential, acting on the Deployment directly: rotating a token and capturing on the result. */
const secondHolder = (rig: MemberRig) => ({
  rotate: async (token: string) => {
    const res = await rig.fetch(new Request('https://s/tokens/refresh', { method: 'POST', headers: rig.headers({ authorization: `Bearer ${token}`, 'content-type': 'application/json' }), body: '{}' }));
    const body = await res.json() as { refreshed: boolean; token: string; tokenId: string };
    expect(body.refreshed).toBe(true);
    return body;
  },
  capture: (token: string) => rig.fetch(new Request('https://s/events', {
    method: 'POST', headers: rig.headers({ authorization: `Bearer ${token}`, 'content-type': 'application/json' }),
    body: JSON.stringify({ eventId: crypto.randomUUID(), sessionId: `thief-${crypto.randomUUID()}`, kind: 'session.start', createdAt: Date.now(), channel: 'cli', producer: { adapter: 'thief', version: '1' }, payload: { agent: 'claude-code', startedAt: Date.now() } }),
  })),
});
const liveRows = (rig: MemberRig): number =>
  (rig.env.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials WHERE revoked_at IS NULL').get() as { n: number }).n;

describe('a credential used from two places', () => {
  it('thief first: the owner\'s next hook, refused, rotates with the head the thief moved past — which revokes the whole lineage, the thief\'s successor included — and says why', async () => {
    const rig = await memberRig({ now: Date.now() - 6.5 * DAY_MS });
    // The registry believes no rotation is due, so the hook's first dial is capture, not a refresh.
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: Date.now() + 5 * DAY_MS, serverUrl: SERVER_URL });
    const thief = secondHolder(rig);
    const stolen = await thief.rotate(rig.token);
    expect((await thief.capture(stolen.token)).status).toBe(200);
    const spy = recordingFetch(rig.fetch);

    const tx = transcript('sess-owner', 'mine');
    const start = await runHook('session-start', { session_id: 'sess-owner', hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: spy.fetch });

    // The hook's first dials are its own work, refused; the rotation it forces follows them.
    const paths = spy.requests.map((r) => r.path);
    expect(paths[0]).not.toBe('/tokens/refresh');
    expect(paths.indexOf('/tokens/refresh')).toBeGreaterThan(0);
    expect(liveRows(rig)).toBe(0);
    expect((await thief.capture(stolen.token)).status).toBe(401);
    const held = readRegistryEntry(root, mycoHome)!;
    expect({ terminal: held.refreshTerminal, reason: held.refreshTerminalReason }).toEqual({ terminal: true, reason: 'replayed' });
    expect(start.stderr).toContain(TWO_PLACES);
    // The hook answered before its helper learned why; the next session's start tells the agent.
    const next = await runHook('session-start', { session_id: 'sess-owner-next', hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: spy.fetch });
    expect(next.stdout).toContain(TWO_PLACES);
    expect(next.stdout).toContain(`myco login ${SERVER_URL}`);
    expect(new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome }).depth('sess-owner')).toBe(1);
  });
});

describe('a member that could not deliver', () => {
  it('renews a token that lapsed offline on its first hook back, before anything else is dialled, and delivers the session on it', async () => {
    const rig = await memberRig({ now: Date.now() - 20 * DAY_MS });
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    expect(rig.expiresAt).toBeLessThan(Date.now());
    const spy = recordingFetch(rig.fetch);

    const { start } = await session(spy.fetch, 'sess-back', 'after the holiday');

    expect(spy.requests[0].path).toBe('/tokens/refresh');
    const renewed = readRegistryEntry(root, mycoHome)!;
    expect(renewed.token).not.toBe(rig.token);
    expect(renewed.refreshTerminal).toBeUndefined();
    expect(renewed.expiresAt).toBeGreaterThan(Date.now());
    expect(start.stderr).not.toContain(NOT_DELIVERED);
    expect(rig.rows('sessions')).toBe(1);
    expect(segmentsOf(rig, 'sess-back')).toBe(1);
    await parseAll(rig);
    expect(prompts(rig)).toEqual(['after the holiday']);
    expect(new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome }).sessionIds()).toEqual([]);
  });

  it('says so at the point of use once the machine has been silent past the inactivity bound, and keeps what it captures', async () => {
    const rig = await memberRig({ now: Date.now() - MEMBER_LINEAGE_IDLE_MS - DAY_MS });
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    const spy = recordingFetch(rig.fetch);

    const tx = transcript('sess-ended', 'nobody hears this');
    const start = await runHook('session-start', { session_id: 'sess-ended', hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: spy.fetch });

    expect(readRegistryEntry(root, mycoHome)!.refreshTerminal).toBe(true);
    expect(start.stderr).toContain(`myco login ${SERVER_URL}`);
    expect(start.stderr).toContain('inactive too long');
    // The hook answered before its helper learned the credential ended; the next session's start says so.
    const next = await runHook('session-start', { session_id: 'sess-ended-next', hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: spy.fetch });
    expect(next.stderr).toContain(NOT_DELIVERED);
    expect(next.stdout).toContain(NOT_DELIVERED);
    expect(next.stdout).toContain(INACTIVE);
    expect(rig.rows('member_credentials')).toBe(1);
    expect(rig.rows('sessions')).toBe(0);
    expect(new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome }).depth('sess-ended')).toBe(1);

    // Terminal: a later hook asks the refresh route nothing, and still says so.
    const refreshes = spy.requests.filter((r) => r.path === '/tokens/refresh').length;
    const stop = await runHook('stop', { session_id: 'sess-ended', hook_event_name: 'Stop', transcript_path: tx, last_assistant_message: 'x' }, { helpers: 'run', fetch: spy.fetch });
    expect(spy.requests.filter((r) => r.path === '/tokens/refresh').length).toBe(refreshes);
    expect(stop.stderr).toContain(NOT_DELIVERED);

    // The session that was open when the credential ended is told at its next prompt, once, and again a day later.
    const prompt = (sessionId: string, at = Date.now()) => runHook('user-prompt-submit',
      { session_id: sessionId, hook_event_name: 'UserPromptSubmit', prompt: 'carry on', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: spy.fetch, now: () => at });
    expect((await prompt('sess-ended')).stdout).toContain(`${NOT_DELIVERED}`);
    expect((await prompt('sess-ended')).stdout).not.toContain(NOT_DELIVERED);
    expect((await prompt('sess-ended', Date.now() + DAY_MS + 60_000)).stdout).toContain(`myco login ${SERVER_URL}`);
    // A session told at its start is not told again by its first prompt.
    expect((await prompt('sess-ended-next')).stdout).not.toContain(NOT_DELIVERED);
  });

  it('delivers a session captured while refused — events and turn-end transcript — from the next session\'s turn end after a re-login, after that session\'s own delivery, once', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    revoke(rig, rig.tokenId);
    const spy = recordingFetch(rig.fetch);

    const refused = await session(spy.fetch, 'sess-refused', 'captured while refused');
    // The session's start answered before its helper was refused; its Stop says so.
    expect(refused.stop.stderr).toContain(NOT_DELIVERED);
    expect(rig.rows('sessions')).toBe(0);
    expect(readRegistryEntry(root, mycoHome)!.refreshTerminal).toBe(true);
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
    expect(spool.depth('sess-refused')).toBe(3);
    expect(spool.transcriptBacklogIds()).toEqual(['sess-refused']);

    // A re-login replaces the credential and every piece of the old token's rotation state.
    const fresh = await issueMemberToken(rig.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    recordJoinAnswer({ serverUrl: SERVER_URL, key: 'k' }, { memberId: 'mem_machine_1', token: fresh.token, tokenId: fresh.tokenId, expiresAt: fresh.expiresAt, role: 'member', projectId: PROJECT }, { mycoHome, root });
    const rejoined = readRegistryEntry(root, mycoHome)!;
    expect({ token: rejoined.token, refreshTerminal: rejoined.refreshTerminal, refreshAfter: rejoined.refreshAfter }).toEqual({ token: fresh.token, refreshTerminal: undefined, refreshAfter: undefined });
    expect(refreshDue(rejoined, Date.now())).toBe(false);

    const seen = spy.requests.length;
    const next = await session(spy.fetch, 'sess-next', 'first turn after re-login');
    expect(next.start.stderr).not.toContain(NOT_DELIVERED);

    // The helper walks the session a person is working in first, then the backlog, each session's records in order.
    const order = (rig.env.sqlite.query(`SELECT session_id AS s, kind AS k FROM events WHERE producer_adapter <> 'transcript-parse' AND kind <> 'turn' ORDER BY received_at, rowid`).all() as Array<{ s: string; k: string }>)
      .map((r) => `${r.s} ${r.k}`);
    expect(order[0]).toBe('sess-next session.start');
    expect(order.filter((o) => o.startsWith('sess-refused'))).toEqual(['sess-refused session.start', 'sess-refused session.end', 'sess-refused transcript.segment']);
    expect(order).toContain('sess-next transcript.segment');
    expect(spy.requests.slice(seen).every((r) => r.path !== '/tokens/refresh')).toBe(true);

    expect(segmentsOf(rig, 'sess-refused')).toBe(1);
    expect(spool.sessionIds()).toEqual([]);
    expect(spool.transcriptBacklogIds()).toEqual([]);
    await parseAll(rig);
    expect(prompts(rig)).toEqual(['captured while refused', 'first turn after re-login']);

    // Nothing is delivered twice: another turn end, and an explicit drain, add no captured row (a turn end is its own).
    const capturedEvents = () => (rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE kind <> 'turn'`).get() as { n: number }).n;
    const counts = () => [capturedEvents(), ...['transcript_segments', 'session_prompts', 'session_documents'].map((t) => rig.rows(t))];
    const before = counts();
    await runHook('stop', { session_id: 'sess-next', hook_event_name: 'Stop', transcript_path: next.tx, last_assistant_message: 'x' }, { helpers: 'run', fetch: spy.fetch });
    await runMemberCli(['drain'], { mycoHome, fetch: spy.fetch, stdout: () => {}, stderr: () => {} });
    await parseAll(rig);
    expect(counts()).toEqual(before);
  });

  for (const recovery of ['turn end', 'member drain'] as const) {
    it(`keeps a session captured offline more than 30 days ago, transcript pointer included, and delivers it by ${recovery} once back`, async () => {
      const rig = await memberRig();
      registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
      const offline: typeof rig.fetch = async () => { throw new TypeError('fetch failed'); };
      const longAgo = Date.now() - 32 * DAY_MS;
      const tx = transcript('sess-early', 'written early in the outage');
      for (const [hook, raw] of [
        ['session-start', { hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }],
        ['stop', { hook_event_name: 'Stop', transcript_path: tx, last_assistant_message: 'x' }],
      ] as const) await runHook(hook, { session_id: 'sess-early', ...raw }, { helpers: 'run', fetch: offline, now: () => longAgo });
      const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
      expect(spool.transcriptBacklogIds()).toEqual(['sess-early']);

      // Still offline, 32 days on: a turn end of another session runs retention and must not quarantine what nothing could deliver.
      await runHook('stop', { session_id: 'sess-late', hook_event_name: 'Stop', transcript_path: transcript('sess-late', 'late'), last_assistant_message: 'x' }, { helpers: 'run', fetch: offline });
      expect(spool.sessionIds().sort()).toEqual(['sess-early', 'sess-late']);
      expect(readSessionState(spool.dir, 'sess-early').transcript?.path).toBe(tx);

      if (recovery === 'turn end') {
        await runHook('stop', { session_id: 'sess-back', hook_event_name: 'Stop', transcript_path: transcript('sess-back', 'back'), last_assistant_message: 'x' }, { helpers: 'run', fetch: rig.fetch });
      } else {
        await runMemberCli(['drain'], { mycoHome, fetch: rig.fetch, stdout: () => {}, stderr: () => {} });
      }
      expect(rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id = 'sess-early' AND kind = 'session.start'`).get()).toEqual({ n: 1 });
      expect(segmentsOf(rig, 'sess-early')).toBe(1);
      expect(fs.existsSync(path.join(spool.dir, 'quarantine', 'sess-early.jsonl'))).toBe(false);
    });
  }
});

describe('the backlog walk', () => {
  /** A session that ended with its transcript undelivered: the pointer and the mark, and no hook left to fire. */
  const stranded = (spool: MemberSpool, sessionId: string, agent: string | null = 'claude-code'): string => {
    const file = transcript(sessionId, `stranded ${sessionId}`);
    spool.captureAs({}).appendAndRecord(sessionId, [], (state) => {
      if (agent !== null) state.agent = agent;
      state.transcript = transcriptPointerFor(file, 'machine_1')!;
    });
    return file;
  };
  const blobUploads = (spy: ReturnType<typeof recordingFetch>): number => spy.requests.filter((r) => r.path.startsWith('/blobs/')).length;

  it('leaves a session whose lease another process holds to that process, and delivers it once the lease is free', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
    stranded(spool, 'sess-held');
    const spy = recordingFetch(rig.fetch);
    const client = new ServerClient({ serverUrl: SERVER_URL, token: rig.token, projectId: PROJECT }, spy.fetch);

    const held = await spool.withSessionLease('sess-held', () => drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1' }));
    expect(held).toEqual({ endedBy: 'skipped', sessions: [{ sessionId: 'sess-held', transcripts: 'lease' }] });
    expect(blobUploads(spy)).toBe(0);
    expect(spool.transcriptBacklogIds()).toEqual(['sess-held']);

    const free = await drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1' });
    expect(free.endedBy).toBe('done');
    expect(segmentsOf(rig, 'sess-held')).toBe(1);
  });

  it('sends a transcript again after a refusal that names a passing cause, once its wait is over', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
    const file = stranded(spool, 'sess-skew');
    let skewed = true;
    const client = new ServerClient({ serverUrl: SERVER_URL, token: rig.token, projectId: PROJECT }, async (input, init) => {
      const req = new Request(input, init);
      if (skewed && new URL(req.url).pathname === '/events' && (await req.clone().text()).includes('"transcript.segment"')) {
        skewed = false;
        return Response.json({ persisted: false, code: 'clock_skew', reason: 'clock_skew' }, { headers: { 'x-myco-protocol': '1' } });
      }
      return rig.fetch(req);
    });
    let at = Date.now();
    const walk = () => drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1', now: () => at });
    expect((await walk()).sessions).toEqual([{ sessionId: 'sess-skew', transcripts: { shipped: 0, endedBy: 'refused' } }]);
    at = readSessionState(spool.dir, 'sess-skew').transcriptRetry!.at + 1;
    expect((await walk()).sessions).toEqual([{ sessionId: 'sess-skew', transcripts: { shipped: 1, endedBy: 'done' } }]);
    expect(readSessionState(spool.dir, 'sess-skew').transcript?.nextOffset).toBe(fs.statSync(file).size);
    expect(segmentsOf(rig, 'sess-skew')).toBe(1);
  });

  it('gives up on a transcript the Deployment refuses for good: logged once, never uploaded again, by a turn end or by `member drain`', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
    stranded(spool, 'sess-refused');
    const refusing: typeof rig.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname.startsWith('/blobs/')) return Response.json({ stored: false, code: 'media_type', reason: 'refused' }, { headers: { 'x-myco-protocol': '1' } });
      return rig.fetch(req);
    };
    const spy = recordingFetch(refusing);
    const client = new ServerClient({ serverUrl: SERVER_URL, token: rig.token, projectId: PROJECT }, spy.fetch);

    await drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1' });
    expect(blobUploads(spy)).toBe(1);
    expect(spool.transcriptBacklogIds()).toEqual([]);
    expect(readSessionState(spool.dir, 'sess-refused').transcript?.refused).toBe('media_type');

    await drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1', rescan: true });
    await runMemberCli(['drain'], { mycoHome, fetch: spy.fetch, stdout: () => {}, stderr: () => {} });
    // Nor does the session's own next turn send the file that has grown since.
    const file = readSessionState(spool.dir, 'sess-refused').transcript!.path;
    fs.appendFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'later' } })}\n`);
    await runHook('stop', { session_id: 'sess-refused', hook_event_name: 'Stop', transcript_path: file, last_assistant_message: 'x' }, { helpers: 'run', fetch: spy.fetch });
    expect(blobUploads(spy)).toBe(1);
    expect(spool.readRefused().entries.map((e) => e.code)).toEqual(['media_type']);
  });

  it('sends less after a send times out and more again once they arrive, without calling the Deployment offline for one that is too large', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const file = path.join(mycoHome, 'long.jsonl');
    const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'w'.repeat(200_000) } })}\n`;
    fs.writeFileSync(file, line.repeat(30));
    spool.captureAs({}).append('sess-a', promptEvent({ agent: 'claude-code', sessionId: 'sess-a', stage: spool.stagerFor('sess-a'), version: 't' }, { promptId: mintId(), text: 'x'.repeat(2_000_000) }));
    spool.captureAs({}).append('sess-b', promptEvent({ agent: 'claude-code', sessionId: 'sess-b', stage: spool.stagerFor('sess-b'), version: 't' }, { promptId: mintId(), text: 'small' }));
    updateSessionState(spool.dir, 'sess-b', (s) => { s.agent = 'claude-code'; s.endedAt = 1; s.transcript = { path: file, transcriptId: `tx_${'a'.repeat(32)}`, inode: 1, nextOffset: 0, parsedSize: 0 }; });
    let carries = 1_000_000;
    const sent: number[] = [];
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      const request = new Request(input, init);
      const size = Number(request.headers.get('content-length') ?? 0);
      if (size > 0) sent.push(size);
      if (size <= carries) return rig.fetch(request);
      if (size > 5_000_000) carries = Infinity;
      return new Promise((_r, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    });
    const budget = { ...unboundedBudget(), connectTimeoutMs: 100, requestTimeoutMs: 1000 };
    const walk = () => drainBacklog(spool, client, budget, { force: true, rescan: true, machineId: 'machine_1' });

    // One prompt's bytes cannot be cut, so they wait; the transcript of the next session goes in pieces the connection carries.
    expect((await walk()).sessions.map((s) => [s.sessionId, s.events?.endedBy, s.transcripts])).toEqual([['sess-a', 'oversize', undefined], ['sess-b', 'drained', { shipped: expect.any(Number), endedBy: 'done' }]]);
    expect(readSessionState(spool.dir, 'sess-b').transcript?.nextOffset).toBe(fs.statSync(file).size);
    expect(spool.readLatch()).toBeNull();
    const [prompt, first, second, ...rest] = sent;
    expect([prompt, first! > 5_000_000, second! < first! / 2, Math.max(...rest) > second!]).toEqual([2_000_000, true, true, true]);

    // Nothing small arrives either: each send is smaller down to the floor, and that is the Deployment out of reach.
    carries = 0;
    sent.length = 0;
    fs.appendFileSync(file, line.repeat(10));
    await walk();
    expect(spool.readLatch()).not.toBeNull();
    const steps = sent.filter((size) => size !== 2_000_000);
    expect(steps.length).toBeGreaterThan(2);
    expect(steps.every((size, i) => i === 0 || size < steps[i - 1]!)).toBe(true);
    expect(spool.sendLimit()).toBe(SEND_FLOOR_BYTES);

    // One record cannot be cut: it waits by itself, and says nothing of what else the connection carries.
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'w'.repeat(3_000_000) } })}\n`);
    updateSessionState(spool.dir, 'sess-b', (s) => { s.transcript = { path: file, transcriptId: `tx_${'b'.repeat(32)}`, inode: 1, nextOffset: 0, parsedSize: 0 }; });
    const ctx = { agent: 'claude-code', sessionId: 'sess-b', stage: spool.stagerFor('sess-b'), version: 't' };
    spool.clearLatch();
    expect(await shipTranscriptSegments(ctx, spool, client, budget)).toEqual({ shipped: 0, endedBy: 'oversize' });
    expect(spool.readLatch()).toBeNull();
    expect(spool.sendLimit()).toBe(SEND_FLOOR_BYTES);
    // An import of it tries again rather than ending there.
    carries = 1_000_000;
    const candidate = { agent: 'claude-code', sessionId: 'sess-c', transcriptId: 'unused', filePath: file, root: mycoHome, sizeBytes: fs.statSync(file).size, modifiedAt: Date.now(), headHash: null };
    expect(await shipSession(candidate, 0, client, spool, 'machine_1', Date.now, { budget })).toBe('retry');
  });

  it('starts each walk after the session the last one ended on, so a session that spends the whole budget cannot starve the ones after it', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: SERVER_URL }, { mycoHome });
    const { sessionStartEvent } = await import('@myco/member/envelope.js');
    for (const id of ['sess-a-slow', 'sess-b']) spool.captureAs({}).appendAndRecord(id, [sessionStartEvent({ agent: 'claude-code', sessionId: id, stage: spool.stagerFor(id) }, { startedAt: Date.now() })]);
    let t = Date.now();
    // The Deployment answers the first session's events with a re-slice, and the answer takes the rest of the budget.
    const slow: typeof rig.fetch = async (input, init) => {
      const req = new Request(input, init);
      const body = req.method === 'POST' ? await req.clone().text() : '';
      if (new URL(req.url).pathname === '/events' && body.includes('"sess-a-slow"')) {
        t += 60 * 60 * 1000;
        return Response.json({ persisted: false, code: 'offset_gap', reason: 'gap', transcript: { size: 0 } }, { headers: { 'x-myco-protocol': '1' } });
      }
      return rig.fetch(req);
    };
    const client = new ServerClient({ serverUrl: SERVER_URL, token: rig.token, projectId: PROJECT }, slow);
    const walk = () => drainBacklog(spool, client, { ...unboundedBudget(), deadline: t + 60_000 }, { force: true, machineId: 'machine_1', now: () => t });

    expect((await walk()).sessions.map((x) => x.sessionId)).toEqual(['sess-a-slow']);
    expect((await walk()).sessions.map((x) => x.sessionId)).toEqual(['sess-b', 'sess-a-slow']);
    expect(rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id = 'sess-b'`).get()).toEqual({ n: 1 });
  });
});
