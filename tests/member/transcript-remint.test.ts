/**
 * The Deployment's side of a replaced transcript. The member detects a file
 * rewritten in place by its head before it ships; this is the other path — a
 * pointer whose digest the Deployment disagrees with — answered
 * `transcript_replaced`. The member re-mints the pointer over the bytes the
 * file holds now and ships them as a transcript of their own, once; a second
 * disagreement under the fresh id is a refusal like any other.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deadlineBudget, unboundedBudget } from '@myco/member/budget.js';
import { TRANSCRIPT_HEAD_HASH_BYTES } from '@myco/member/constants.js';
import { blobKeyOf, type EnvelopeContext, type MemberEnvelope } from '@myco/member/envelope.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { shipTranscriptSegments, TAIL_IDLE_MS, transcriptPointerFor } from '@myco/member/transcript.js';
import type { Outcome, ServerClient } from '@myco/member/transport.js';
import { shipSession } from '@myco/member/import.js';
import { tempMycoHome } from './helpers/server.js';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
beforeEach(() => { mycoHome = tempMycoHome(); process.env.MYCO_HOME = mycoHome; });
afterEach(() => { process.env.MYCO_HOME = savedHome; });

const SESSION = 'sess-remint';
const MACHINE = 'machine_1';

/** A Deployment that holds a different head for the member's id, then accepts what follows. */
function disagreeingClient(answers: Array<Outcome | (() => Outcome)>): { client: ServerClient; posted: MemberEnvelope[] } {
  const posted: MemberEnvelope[] = [];
  const client = {
    serverUrl: 'https://s', projectId: 'proj_1',
    postBlob: async (): Promise<Outcome> => ({ class: 'acked', body: {} }),
    outgoing: () => (bytes: Uint8Array) => bytes,
    postEvent: async (envelope: MemberEnvelope): Promise<Outcome> => {
      posted.push(envelope);
      const answer = answers.shift();
      return (typeof answer === 'function' ? answer() : answer) ?? { class: 'acked', body: {}, transcript: { size: envelope.payload.baseOffset as number + (envelope.payload.length as number), segmentCount: posted.length } };
    },
  } as unknown as ServerClient;
  return { client, posted };
}

describe('a transcript the Deployment reports replaced', () => {
  it('is re-minted over the file\'s current bytes and shipped again from offset zero under a new id, once', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-remint-')), `${SESSION}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { content: 'x'.repeat(TRANSCRIPT_HEAD_HASH_BYTES) } }) + '\n');
    const fresh = transcriptPointerFor(file, MACHINE)!;
    // The pointer the member holds was minted over a head the file no longer has; the Deployment holds that head too.
    const stale = { ...fresh, transcriptId: `tx_${'0'.repeat(32)}`, headHash: 'f'.repeat(64) };
    updateSessionState(spool.dir, SESSION, (s) => { s.transcript = stale; });
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId: SESSION, stage: spool.stagerFor(SESSION), version: 'test' };
    const { client, posted } = disagreeingClient([{ class: 'refused', code: 'transcript_replaced', reason: 'transcript was replaced under the same identity' }]);

    const result = await shipTranscriptSegments(ctx, spool, client, unboundedBudget(), { machineId: MACHINE });

    expect(result).toEqual({ shipped: 1, endedBy: 'done' });
    expect(posted.map((e) => e.payload.transcriptId)).toEqual([stale.transcriptId, fresh.transcriptId]);
    expect(posted[1].payload.baseOffset).toBe(0);
    expect(posted[1].payload.headHash).toBe(fresh.headHash);
    const pointer = readSessionState(spool.dir, SESSION).transcript!;
    expect([pointer.transcriptId, pointer.nextOffset]).toEqual([fresh.transcriptId, fs.statSync(file).size]);
    // Nothing was refused: the replacement is a new transcript, not a lost segment.
    expect(spool.readRefused().entries).toEqual([]);
  });

  it('refuses a second disagreement under the fresh id rather than re-minting forever', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-remint-')), `${SESSION}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { content: 'y'.repeat(TRANSCRIPT_HEAD_HASH_BYTES) } }) + '\n');
    const fresh = transcriptPointerFor(file, MACHINE)!;
    updateSessionState(spool.dir, SESSION, (s) => { s.transcript = { ...fresh, transcriptId: `tx_${'1'.repeat(32)}`, headHash: 'e'.repeat(64) }; });
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId: SESSION, stage: spool.stagerFor(SESSION), version: 'test' };
    const refusal: Outcome = { class: 'refused', code: 'transcript_replaced', reason: 'transcript was replaced under the same identity' };
    const { client, posted } = disagreeingClient([refusal, refusal]);

    const result = await shipTranscriptSegments(ctx, spool, client, unboundedBudget(), { machineId: MACHINE });

    expect(result.endedBy).toBe('rejected');
    expect(posted).toHaveLength(2);
    expect(spool.readRefused().entries.map((r) => r.code)).toEqual(['transcript_replaced']);
    expect(readSessionState(spool.dir, SESSION).transcript?.refused).toBe('transcript_replaced');
  });

  it('never re-mints a pointer whose file is too short for a digest: the same bytes mint the same id', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-remint-')), `${SESSION}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { content: 'short' } }) + '\n');
    const pointer = transcriptPointerFor(file, MACHINE)!;
    updateSessionState(spool.dir, SESSION, (s) => { s.transcript = pointer; });
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId: SESSION, stage: spool.stagerFor(SESSION), version: 'test' };
    const { client, posted } = disagreeingClient([{ class: 'refused', code: 'transcript_replaced', reason: 'transcript was replaced under the same identity' }]);

    const result = await shipTranscriptSegments(ctx, spool, client, unboundedBudget(), { machineId: MACHINE });

    expect(result.endedBy).toBe('refused');
    expect(posted).toHaveLength(1);
    expect(readSessionState(spool.dir, SESSION).transcript?.transcriptId).toBe(pointer.transcriptId);
    // A first disagreement it could not answer with a fresh identity is not final: the bytes are sent again later.
    expect(readSessionState(spool.dir, SESSION).transcript?.refused).toBeUndefined();
  });
});

describe('a rewritten transcript sent in several segments', () => {
  const lines = ['one', 'two', 'six', 'ten'].map((text) => `${JSON.stringify({ role: 'assistant', message: { content: text } })}\n`);
  const size = lines[0]!.length;
  const setup = () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-remint-')), `${SESSION}.jsonl`);
    const write = (text: string) => { fs.writeFileSync(`${file}.next`, text); fs.renameSync(`${file}.next`, file); };
    write(lines.join(''));
    const pointer = transcriptPointerFor(file, MACHINE, undefined, 'grok-build')!;
    updateSessionState(spool.dir, SESSION, (s) => { s.transcript = pointer; s.agent = 'grok-build'; });
    const ctx: EnvelopeContext = { agent: 'grok-build', sessionId: SESSION, stage: spool.stagerFor(SESSION), version: 'test' };
    const turnEnds = lines.map((_, i) => ({ transcriptId: pointer.transcriptId, atSize: size * (i + 1), at: i + 1 }));
    return { spool, write, pointer, ctx, opts: { machineId: MACHINE, turnEnds, now: () => Date.now() + TAIL_IDLE_MS } };
  };
  const at = (posted: MemberEnvelope[], id: string) => posted.filter((e) => e.payload.transcriptId === id).map((e) => e.payload.baseOffset);

  it('takes no answer for a version that replaced the one sent', async () => {
    const { spool, write, pointer, ctx, opts } = setup();
    const { client, posted } = disagreeingClient([() => { write(lines.join('').replace('one', 'alt')); return { class: 'acked', body: {} }; }]);
    expect((await shipTranscriptSegments(ctx, spool, client, unboundedBudget(), opts)).endedBy).toBe('done');
    expect(at(posted, pointer.transcriptId)).toEqual([0]);
    const next = readSessionState(spool.dir, SESSION).transcript!;
    expect([next.transcriptId === pointer.transcriptId, next.nextOffset, at(posted, next.transcriptId)]).toEqual([false, size * 4, [0]]);
  });

  it('keeps what it proved when its time runs out, and carries on from there', async () => {
    const { spool, pointer, ctx, opts } = setup();
    const held = lines.slice(0, 3).map((line, i) => ({ baseOffset: size * i, length: size, digestPrefix: blobKeyOf(Buffer.from(line)).slice(0, 32) }));
    let clock = opts.now();
    const overlap = (from: number) => (): Outcome => { clock += 60_000; return { class: 'reslice', code: 'offset_overlap', heldSize: size * 3, held: held.slice(from) }; };
    const { client, posted } = disagreeingClient([overlap(0), overlap(1)]);
    const pass = () => shipTranscriptSegments(ctx, spool, client, deadlineBudget(clock + 30_000), { ...opts, now: () => clock });
    for (const proven of [1, 2]) {
      expect((await pass()).endedBy).toBe('budget');
      expect(readSessionState(spool.dir, SESSION).transcript).toMatchObject({ transcriptId: pointer.transcriptId, nextOffset: size * proven });
    }
    expect((await pass()).endedBy).toBe('done');
    expect(at(posted, pointer.transcriptId)).toEqual([0, size, size * 2, size * 3]);
  });

  it.each(['a hook', 'an import'])('starts a transcript of its own in %s when the Deployment holds more than the file, whatever part matches', async (sender) => {
    const { spool, pointer, ctx, opts } = setup();
    const held = lines.map((line, i) => ({ baseOffset: size * i, length: size, digestPrefix: blobKeyOf(Buffer.from(line)).slice(0, 32) }));
    const { client, posted } = disagreeingClient([{ class: 'reslice', code: 'offset_overlap', heldSize: size * 5, held }]);
    const candidate = { sessionId: SESSION, transcriptId: pointer.transcriptId, agent: 'grok-build', filePath: pointer.path, sizeBytes: size * 4, modifiedAt: 1, headHash: null, root: mycoHome };
    expect(sender === 'a hook' ? (await shipTranscriptSegments(ctx, spool, client, unboundedBudget(), opts)).endedBy
      : await shipSession(candidate, 0, client, spool, MACHINE, opts.now, { facts: false })).toBe('done');
    const next = readSessionState(spool.dir, SESSION).transcript!;
    expect([at(posted, pointer.transcriptId), at(posted, next.transcriptId)[0], next.nextOffset]).toEqual([[0], 0, size * 4]);
    expect(next.transcriptId).not.toBe(pointer.transcriptId);
  });

  it('sends the last segment again to a Deployment that names none of those it holds', async () => {
    const { spool, pointer, ctx, opts } = setup();
    const { client, posted } = disagreeingClient([{ class: 'reslice', code: 'offset_overlap', heldSize: size * 3, lastOffset: size * 2 }]);
    expect((await shipTranscriptSegments(ctx, spool, client, unboundedBudget(), opts)).endedBy).toBe('done');
    expect(at(posted, pointer.transcriptId)).toEqual([0, size * 2, size * 3]);
  });
});
