import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { CAPTURE_SAMPLE, captureLeaks, GITHUB_PAT } from '../helpers/secret-corpus.ts';
import { PARSERS } from '@myco-server-worker/ingest/parsers/registry.js';
import { blobKeyOf, BOUNDS } from '@myco/member/envelope.js';
import { TRANSCRIPT_SLICE_BYTES } from '@myco/member/constants.js';
/**
 * The spool: write-ahead append, the wire carries only the seven envelope
 * fields, the drain's high-water on acked and on a refusal final for the record, deletion of a fully
 * acknowledged file via deleteIfSync with the state reset inside the lock,
 * the per-session lease (two concurrent drains → each event once), the
 * offline latch, the protocol-mismatch diagnostic, and the refusal log's
 * content and cap.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { unboundedBudget } from '@myco/member/budget.js';
import { MEMBER_PROTOCOL, OFFLINE_BACKOFF_INITIAL_MS, PROJECT_HEADER } from '@myco/member/constants.js';
import { mintId, promptEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { JOURNAL_VERSION, WIRE_FIELDS, toWire, type SpoolRecord } from '@myco/member/spool.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { shipTranscriptSegments } from '@myco/member/transcript.js';
import { type FetchLike } from '@myco/member/transport.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { recordingFetch, registerTestMember } from './helpers/hooks.js';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
const stderrLines: string[] = [];
const origErr = process.stderr.write.bind(process.stderr);
beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  stderrLines.length = 0;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = ((c: unknown) => { stderrLines.push(String(c)); return true; }) as never;
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  (process.stderr as unknown as { write: unknown }).write = origErr;
});

const clientFor = (rig: MemberRig, fetch: FetchLike = rig.fetch, token = rig.token) => new ServerClient({ serverUrl: 'https://s', token, projectId: 'proj_1' }, fetch);
const ctxFor = (spool: MemberSpool, sessionId: string): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' });
const prompts = (ctx: EnvelopeContext, n: number) => Array.from({ length: n }, (_, i) => promptEvent(ctx, { promptId: mintId(), text: `p${i}` }));

describe('member spool', () => {
  it('appends before sending and the wire carries only the seven envelope fields — never a sidecar or the buffer timestamp', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-wire');
    const other = 'k'.repeat(43);
    registerTestMember({ mycoHome, token: other, projectId: 'proj_other' });
    const big = promptEvent(ctx, {
      promptId: mintId(), text: ['z'.repeat(300_000), CAPTURE_SAMPLE, other].join('\n'),
      threadLabel: ' '.repeat(BOUNDS.threadLabel - 10) + GITHUB_PAT,
    });
    spool.captureAs({}).append('sess-wire', big);
    const records = spool.readRecords('sess-wire') as SpoolRecord[];
    expect(records).toHaveLength(1);
    const staged = fs.readFileSync(big.blobSource!.path, 'utf8');
    expect(captureLeaks(staged)).toEqual([]);
    expect(staged).not.toContain(other);
    expect(records[0].payload.threadLabel).toEndWith('**********');
    expect(records[0]).toMatchObject({ _journal: JOURNAL_VERSION, _memberProtocol: MEMBER_PROTOCOL });
    expect(records[0]._blobSource?.sha256).toBe(big.blobSource!.sha256);
    expect((records[0] as unknown as Record<string, unknown>).timestamp).toBeDefined();
    expect(Object.keys(toWire(records[0])).sort()).toEqual([...WIRE_FIELDS].sort());

    // A short prompt travels inside its record, so the journal itself is where its secrets are masked.
    spool.captureAs({}).append('sess-inline', promptEvent(ctxFor(spool, 'sess-inline'), { promptId: mintId(), text: CAPTURE_SAMPLE }));
    const journal = fs.readFileSync(path.join(spool.dir, 'sess-inline.jsonl'), 'utf8');
    expect(journal).toContain('output');
    expect(captureLeaks(journal)).toEqual([]);

    // A drawing is text under an image's label, also in an older encoding. A picture is sent as it is.
    const stagedAs = (bytes: Uint8Array, mediaType: string) => fs.readFileSync(spool.stagerFor('sess-image')(bytes, mediaType).path);
    for (const encoding of ['utf8', 'latin1'] as const) expect(captureLeaks(stagedAs(Buffer.from(`<svg>caf\u00e9 ${CAPTURE_SAMPLE}</svg>`, encoding), 'image/svg+xml').toString(encoding))).toEqual([]);
    const picture = Buffer.concat([Buffer.from([0x89]), Buffer.from(CAPTURE_SAMPLE)]);
    expect(stagedAs(picture, 'image/png')).toEqual(picture);

    const { fetch, requests } = recordingFetch(rig.fetch);
    const result = await spool.drainSession('sess-wire', clientFor(rig, fetch), unboundedBudget());
    expect(result).toMatchObject({ acked: 1, refused: 0, remaining: 0, endedBy: 'drained' });
    expect(captureLeaks(requests.map(request => request.body).join(''))).toEqual([]);
    const eventPost = requests.find((r) => r.path === '/events')!;
    expect(Object.keys(JSON.parse(eventPost.body!)).sort()).toEqual([...WIRE_FIELDS].sort());
    expect(requests.map((r) => r.path)).toEqual([`/blobs/${big.blobSource!.sha256}`, '/events']);
    // A credential is Deployment-wide, so the Project rides on every request the member
    // makes — the blob upload as much as the event. Without it the server refuses each
    // one `no_project` and nothing this member captures is ever admitted.
    expect(requests.map((r) => r.headers[PROJECT_HEADER])).toEqual(['proj_1', 'proj_1']);
    expect(rig.rows('events')).toBe(1);
    // Fully acknowledged: the file is gone and the high-water reset to 0.
    expect(fs.existsSync(path.join(spool.dir, 'sess-wire.jsonl'))).toBe(false);
    expect(readSessionState(spool.dir, 'sess-wire').highWater).toBe(0);
  });

  it('delivers an older unmasked record and its staged text under the masked digest', async () => {
    const rig = await memberRig(), wire = recordingFetch(rig.fetch);
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const bare = MYCO_TOKENS.member.digestInput(rig.token);
    const id = 'sess-older', text = ' '.repeat(300_000) + bare;
    const event = promptEvent(ctxFor(spool, id), { promptId: mintId(), text, threadLabel: bare });
    spool.captureAs({}).append(id, event);
    expect(event.blobSource!.sha256).toBe(blobKeyOf(Buffer.from(text)));
    expect(spool.readRecords(id)[0]?.payload.threadLabel).toBe(bare);
    expect((await spool.drainSession(id, clientFor(rig, wire.fetch), unboundedBudget())).acked).toBe(1);
    const [blob, post] = wire.requests;
    const mask = '*'.repeat(bare.length), key = blobKeyOf(Buffer.from(text.replace(bare, mask)));
    expect(blob!.path).toBe('/blobs/' + key);
    expect(blob!.body).toEndWith(mask);
    expect(JSON.parse(post!.body!).payload).toMatchObject({ blob: key, threadLabel: mask });
  });

  it('advances the high-water on acked and on a refusal final for the record, logs refusals without payloads, and deletes the file only when all are acknowledged', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-hw');
    const [a, b, c] = prompts(ctx, 3);
    b.envelope.eventId = 'not an id'; // a refusal of the record itself, in the middle
    for (const e of [a, b, c]) spool.captureAs({}).append('sess-hw', e);
    const r = await spool.drainSession('sess-hw', clientFor(rig), unboundedBudget());
    expect(r).toMatchObject({ sent: 3, acked: 2, refused: 1, remaining: 0 });
    expect(rig.rows('events')).toBe(2);
    const refused = spool.readRefused().entries;
    expect(refused).toHaveLength(1);
    expect(Object.keys(refused[0]).sort()).toEqual(['at', 'code', 'eventId', 'kind', 'reason', 'sessionId']);
    expect(refused[0]).toMatchObject({ eventId: 'not an id', kind: 'prompt', code: 'id_grammar' });
    expect(JSON.stringify(refused)).not.toContain('p1');
    expect(fs.existsSync(path.join(spool.dir, 'sess-hw.jsonl'))).toBe(false);
  });

  it('a pass that ends on retry leaves the tail spooled, sets the latch, and the next pass (probe) resumes from the high-water without duplicates', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-retry');
    for (const e of prompts(ctx, 5)) spool.captureAs({}).append('sess-retry', e);
    let calls = 0;
    const flaky: FetchLike = async (input, init) => {
      calls += 1;
      if (calls === 3) throw new Error('ECONNRESET');
      return rig.fetch(input, init);
    };
    const now = { t: 1_000_000 };
    const first = await spool.drainSession('sess-retry', clientFor(rig, flaky), unboundedBudget(), { now: () => now.t });
    expect(first).toMatchObject({ acked: 2, remaining: 3, endedBy: 'retry' });
    expect(spool.readLatch()).toMatchObject({ since: now.t, nextProbeAt: now.t + OFFLINE_BACKOFF_INITIAL_MS, backoffMs: OFFLINE_BACKOFF_INITIAL_MS });
    // While latched, a plain hook drain does not dial.
    const latched = await spool.drainSession('sess-retry', clientFor(rig), unboundedBudget(), { now: () => now.t + 1 });
    expect(latched.skipped).toBe('latched');
    // A probe (Stop/SessionEnd) dials; the tail lands; the latch clears; rows == events, no duplicates.
    const probe = await spool.drainSession('sess-retry', clientFor(rig), unboundedBudget(), { now: () => now.t + 1, force: true });
    expect(probe).toMatchObject({ acked: 3, remaining: 0 });
    expect(spool.readLatch()).toBeNull();
    expect(rig.rows('events')).toBe(5);
    expect((rig.env.sqlite.query('SELECT COUNT(DISTINCT event_id) c FROM events').get() as { c: number }).c).toBe(5);
  });

  it('two concurrent drains of one session: the lease admits one; every event is sent once', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-lease');
    for (const e of prompts(ctx, 6)) spool.captureAs({}).append('sess-lease', e);
    const posts = new Map<string, number>();
    const slow: FetchLike = async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === '/events') {
        const id = (JSON.parse(await req.clone().text()) as { eventId: string }).eventId;
        posts.set(id, (posts.get(id) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 5));
      }
      return rig.fetch(req);
    };
    const [a, b] = await Promise.all([
      spool.drainSession('sess-lease', clientFor(rig, slow), unboundedBudget()),
      spool.drainSession('sess-lease', clientFor(rig, slow), unboundedBudget()),
    ]);
    const winner = a.skipped ? b : a;
    const loser = a.skipped ? a : b;
    expect(loser.skipped).toBe('lease');
    expect(winner).toMatchObject({ acked: 6, remaining: 0 });
    expect([...posts.values()].every((n) => n === 1)).toBe(true);
    expect(posts.size).toBe(6);
    expect(rig.rows('events')).toBe(6);
  });

  it('keeps a prompt whole across a slice cut and an append mid-write, including an unterminated last record', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-lines', transcriptId = 'tx_' + 'c'.repeat(32);
    const ctx = ctxFor(spool, sessionId);
    const file = path.join(mycoHome, 'turns.jsonl');
    const prompt = (uuid: string, content: string) => JSON.stringify({ type: 'user', uuid, promptId: uuid, message: { role: 'user', content } });
    const last = prompt('second', 'output\n' + GITHUB_PAT + '\n' + CAPTURE_SAMPLE);
    const cut = last.indexOf(GITHUB_PAT) + 10;
    const first = prompt('first', 'hello') + '\n';
    const prefix = first.padStart(TRANSCRIPT_SLICE_BYTES - cut);
    fs.writeFileSync(file, prefix + last.slice(0, cut));
    updateSessionState(spool.dir, sessionId, state => {
      state.transcript = { path: file, transcriptId, inode: fs.statSync(file).ino, nextOffset: 0, parsedSize: 0 };
    });
    const wire = recordingFetch(rig.fetch);
    const client = clientFor(rig, wire.fetch);
    const ship = () => shipTranscriptSegments(ctx, spool, client, unboundedBudget());
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'held' });
    fs.appendFileSync(file, last.slice(cut));
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'done' });
    const blobs = wire.requests.filter(request => request.path.startsWith('/blobs/')).map(request => request.body!);
    expect(blobs[0] === prefix).toBe(true);
    expect(captureLeaks(blobs[1])).toEqual([]);
    expect(readSessionState(spool.dir, sessionId).transcript?.nextOffset).toBe(Buffer.byteLength(prefix + last));
    let offset = 0;
    const lines = blobs.map(body => { const line = { offset, value: JSON.parse(body) }; offset += Buffer.byteLength(body); return line; });
    const events = await PARSERS[ctx.agent].parse({ lines, sessionId, transcriptId, now: Date.now(), recordScheme: 'source-record-v1', scheme: 'claude-v1' });
    expect(events.map(event => [event.kind, event.offset])).toEqual([['prompt', 0], ['prompt', prefix.length]]);
  });

  it('masks escaped breaks in a split record and releases the unfinished tail at session end', async () => {
    const rig = await memberRig(), wire = recordingFetch(rig.fetch);
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-cut', file = path.join(mycoHome, 'cut.jsonl'), transcriptId = 'tx_' + 'd'.repeat(32);
    const text = JSON.stringify({ text: 'output\n' + CAPTURE_SAMPLE }).slice(0, -2).padEnd(TRANSCRIPT_SLICE_BYTES) + '","tail":"\\t' + GITHUB_PAT;
    fs.writeFileSync(file, text);
    updateSessionState(spool.dir, sessionId, state => {
      state.transcript = { path: file, transcriptId, inode: fs.statSync(file).ino, nextOffset: 0, parsedSize: 0 };
    });
    const ship = () => shipTranscriptSegments(ctxFor(spool, sessionId), spool, clientFor(rig, wire.fetch), unboundedBudget());
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'held' });
    updateSessionState(spool.dir, sessionId, state => { state.endedAt = Date.now(); });
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'done' });
    const sent = wire.requests.filter(r => r.path.startsWith('/blobs/')).map(r => r.body).join('');
    expect(captureLeaks(sent)).toEqual([]);
    expect(Buffer.byteLength(sent)).toBe(Buffer.byteLength(text));
    expect(sent).toEndWith('","tail":"\\t' + '*'.repeat(GITHUB_PAT.length));
  });

  it.each(['a value committed mid-flight does not regress', 'a rotation committed mid-flight survives untouched'])('the transcript pointer moves only its own transcript: %s', async (change) => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-cas', file = path.join(mycoHome, 'cas.jsonl');
    fs.writeFileSync(file, '{"type":"user"}\n{"type":"assistant"}\n');
    const { ino, size } = fs.statSync(file);
    const before = { path: file, transcriptId: `tx_${'d'.repeat(32)}`, inode: ino, nextOffset: 0, parsedSize: 0 };
    // Another hook commits while the segment is in flight, and the ship path holds the snapshot from before: how far the
    // same transcript is parsed, or the pointer of the new file under a new id, which the old one's offset never reaches.
    const [committed, kept] = change.startsWith('a value') ? [{ ...before, parsedSize: size }, { ...before, parsedSize: size, nextOffset: size }]
      : Array<typeof before>(2).fill({ ...before, transcriptId: `tx_${'e'.repeat(32)}`, inode: ino + 1 }) as [typeof before, typeof before];
    updateSessionState(spool.dir, sessionId, (s) => { s.transcript = before; });
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/events') updateSessionState(spool.dir, sessionId, (s) => { s.transcript = committed; });
      return rig.fetch(request);
    });
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' };
    expect(await shipTranscriptSegments(ctx, spool, client, unboundedBudget())).toEqual({ shipped: 1, endedBy: 'done' });
    expect(readSessionState(spool.dir, sessionId).transcript).toMatchObject(kept);
  });
});
