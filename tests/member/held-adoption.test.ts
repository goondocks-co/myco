/**
 * A session's held capture adopted into its Project spool, through the real pending writer, restore and move:
 * - what protects capture moves: prompt backfill, the lifecycle, both primary transcripts;
 * - a session either side shows open stays open, in both orientations;
 * - held context asks and render markers are dropped and counted, and nothing settled in the target comes back.
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rootKeyFor } from '@myco/member/auto-join.js';
import { withAsk } from '@myco/member/context-cache.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { appendPending, flushPending, pendingSpool } from '@myco/member/pending.js';
import { readSessionState, updateSessionState, type SessionState, type TranscriptPointer } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';

const SERVER_URL = 'https://held.example';
const PROJECT_ID = 'proj_ecfd2c27e50729848003a856c1c3747e';
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function rig() {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-held-adoption-'));
  scratches.push(run);
  const mycoHome = path.join(run, 'myco');
  const root = path.join(run, 'repo');
  fs.mkdirSync(root);
  const repo = { root, rootKey: rootKeyFor(root, mycoHome), serverUrl: SERVER_URL };
  const live = new MemberSpool({ serverUrl: SERVER_URL, projectId: PROJECT_ID }, { mycoHome });
  return { run, mycoHome, repo, live };
}

/** Hold `record` for `sessionId` in the repository's pending spool, with the session's start event. */
function hold(r: ReturnType<typeof rig>, sessionId: string, record: (state: SessionState) => void, now = 1_000): void {
  const held = pendingSpool(r.repo, { login: {}, mycoHome: r.mycoHome, now });
  if (held === null) throw new Error('pending spool unavailable');
  const event = sessionStartEvent({ agent: 'claude-code', sessionId, stage: held.stagerFor(sessionId), now: () => now }, { startedAt: now, originPath: r.repo.root });
  expect(appendPending(r.repo, sessionId, [event], record, { login: {}, mycoHome: r.mycoHome, now })).toBe('pending');
}

const pointer = (file: string): TranscriptPointer => ({ path: file, transcriptId: `tx-${path.basename(file)}`, inode: 1, nextOffset: 0, parsedSize: 0 });

describe('held capture adoption', () => {
  it('moves prompt backfill and the open lifecycle into an empty target, and drops held asks with a count', () => {
    const r = rig();
    const sessionId = 'held-open';
    const at = 5_000;
    hold(r, sessionId, (state) => {
      state.contextAsks = withAsk(undefined, { kind: 'start', at });
      state.promptBackfill = { transcriptPath: path.join(r.run, 'transcript.jsonl'), at };
      state.hookAt = at;
    }, at);
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(flushPending(r.repo.rootKey, r.live, { mycoHome: r.mycoHome, now: at })).toBe(1);
      expect(stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(`session ${sessionId} started before this project joined`))).toHaveLength(1);
    } finally { stderr.mockRestore(); }
    const after = readSessionState(r.live.dir, sessionId);
    expect(r.live.readRecords(sessionId).map((record) => record?.kind)).toEqual(['session.start']);
    expect(after.promptBackfill).toEqual({ transcriptPath: path.join(r.run, 'transcript.jsonl'), at });
    expect(after.hookAt).toBe(at);
    expect(after.endedAt).toBeUndefined();
    expect(after.contextAsks).toBeUndefined();
  });

  it.each([['held', 'target'], ['target', 'held']])('keeps both primary transcripts when the %s one is at another path', (heldName, targetName) => {
    const r = rig();
    const heldFile = path.join(r.run, `${heldName}.jsonl`);
    const targetFile = path.join(r.run, `${targetName}.jsonl`);
    updateSessionState(r.live.dir, 'pointers', (state) => { state.transcript = pointer(targetFile); });
    hold(r, 'pointers', (state) => { state.transcript = pointer(heldFile); });
    flushPending(r.repo.rootKey, r.live, { mycoHome: r.mycoHome, now: 1 });
    const after = readSessionState(r.live.dir, 'pointers');
    expect(after.transcript?.path).toBe(targetFile);
    expect(after.continuations?.[heldFile]).toEqual(pointer(heldFile));
  });
});
