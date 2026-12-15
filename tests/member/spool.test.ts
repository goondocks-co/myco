import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { CAPTURE_SAMPLE, captureLeaks, GITHUB_PAT } from '../helpers/secret-corpus.ts';
import { PARSERS } from '@myco-server-worker/ingest/parsers/registry.js';
import { blobKeyOf, BOUNDS } from '@myco/member/envelope.js';
import { TRANSCRIPT_SLICE_BYTES } from '@myco/member/constants.js';
import { TURN_END_HEADER } from '@goondocks/myco-shared/member-protocol';
/**
 * The spool: write-ahead append, the wire carries only the seven envelope
 * fields, the drain's high-water on acked and on a refusal final for the record, deletion of a fully
 * acknowledged file via deleteIfSync with the state reset inside the lock,
 * the per-session lease (two concurrent drains → each event once), the
 * offline latch, the protocol-mismatch diagnostic, and the refusal log's
 * content and cap.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { launchParentSession } from '@myco/member/session-lineage.js';
import { normalizeHookInput } from '@myco/hooks/normalize.js';
import { cacheDeploymentFeatures } from '@myco/member/context-cache.js';
import { FEATURES_HEADER, LAUNCH_PARENT_FEATURE, PROTOCOL_HEADER, PROJECT_NAME_FEATURE, TOOL_RESULT_REASON_FEATURE } from '@goondocks/myco-shared/member-protocol';
import fs from 'node:fs';
import path from 'node:path';
import { RETIRED_BYTE_CEILING } from '../myco-server/helpers/fixtures.js';
import { unboundedBudget, resolveHookBudget } from '@myco/member/budget.js';
import { MEMBER_PROTOCOL, OFFLINE_BACKOFF_INITIAL_MS, OFFLINE_BACKOFF_MAX_MS, PROJECT_HEADER, REFUSED_LOG_MAX_BYTES } from '@myco/member/constants.js';
import { mintId, promptEvent, toolFailureEvent, sessionStartEvent, type MemberEnvelope, type EnvelopeContext } from '@myco/member/envelope.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { drainBacklog } from '@myco/member/backlog.js';
import { WIRE_FIELDS, toWire, type SpoolRecord } from '@myco/member/spool.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { shipTranscriptSegments } from '@myco/member/transcript.js';
import { type FetchLike } from '@myco/member/transport.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, olderServerAtQuota, tempMycoHome, type MemberRig } from './helpers/server.js';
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
  it.each([false, true])('ships projectName only to an advertising Deployment (advertised: %s)', async (advertised) => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    rig.env.sqlite.run(`UPDATE projects SET name = project_id WHERE project_id = 'proj_1'`);
    const features = advertised ? ['turn', PROJECT_NAME_FEATURE] as const : ['turn'] as const;
    cacheDeploymentFeatures('https://s', [...features], mycoHome);
    const payloads: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      const payload = (await request.clone().json() as MemberEnvelope).payload;
      payloads.push(payload);
      if (!advertised && 'projectName' in payload) return Response.json({ code: 'unknown_field', reason: 'projectName' }, { status: 400, headers: { [PROTOCOL_HEADER]: '1', [FEATURES_HEADER]: 'turn' } });
      const response = await rig.fetch(request);
      response.headers.set(FEATURES_HEADER, features.join(','));
      return response;
    };
    spool.append('sess-name', sessionStartEvent(ctxFor(spool, 'sess-name'), { originPath: '/worktrees/agent', projectName: 'whisker-sites' }));
    const result = await spool.drainSession('sess-name', clientFor(rig, fetch), unboundedBudget());
    expect(result).toMatchObject({ acked: 1, refused: 0, remaining: 0, endedBy: 'drained' });
    expect(payloads).toHaveLength(1);
    expect(payloads[0].projectName).toBe(advertised ? 'whisker-sites' : undefined);
    expect(rig.env.sqlite.query('SELECT name FROM projects WHERE project_id = ?').get('proj_1')).toMatchObject({ name: advertised ? 'whisker-sites' : 'agent' });
  });

  it.each([false, true])('ships resultReason only to an advertising Deployment (advertised: %s)', async (advertised) => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const features = advertised ? [TOOL_RESULT_REASON_FEATURE] as const : [] as const;
    cacheDeploymentFeatures('https://s', [...features], mycoHome);
    const payloads: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      const payload = (await request.clone().json() as MemberEnvelope).payload;
      payloads.push(payload);
      if (!advertised && 'resultReason' in payload) return Response.json({ code: 'unknown_field', reason: 'resultReason' }, { status: 400, headers: { [PROTOCOL_HEADER]: '1' } });
      const response = await rig.fetch(request);
      response.headers.set(FEATURES_HEADER, features.join(','));
      return response;
    };
    const input = normalizeHookInput({ tool_name: 'Shell', tool_input: { command: 'false' }, error: 'exit 1' });
    spool.append('sess-reason', toolFailureEvent(ctxFor(spool, 'sess-reason'), input));
    const result = await spool.drainSession('sess-reason', clientFor(rig, fetch), unboundedBudget());
    expect(result).toMatchObject({ acked: 1, refused: 0, remaining: 0, endedBy: 'drained' });
    expect(payloads).toHaveLength(1);
    expect(payloads[0].resultReason).toBe(advertised ? 'reported' : undefined);
    expect(rig.env.sqlite.query(`SELECT json_extract(payload,'$.resultReason') AS result_reason FROM events WHERE kind='tool.failure'`).get()).toEqual({ result_reason: advertised ? 'reported' : null });
  });

  it.each([false, true])('ships launchParentSessionId only to an advertising Deployment (advertised: %s)', async (advertised) => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const features = advertised ? [LAUNCH_PARENT_FEATURE] as const : [] as const;
    cacheDeploymentFeatures('https://s', [...features], mycoHome);
    const payloads: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      const payload = (await request.clone().json() as MemberEnvelope).payload;
      payloads.push(payload);
      if (!advertised && 'launchParentSessionId' in payload) return Response.json({ code: 'unknown_field', reason: 'launchParentSessionId' }, { status: 400, headers: { [PROTOCOL_HEADER]: '1' } });
      const response = await rig.fetch(request);
      response.headers.set(FEATURES_HEADER, features.join(','));
      return response;
    };
    spool.append('sess-launched', sessionStartEvent(ctxFor(spool, 'sess-launched'), { startedAt: Date.now(), launchParentSessionId: launchParentSession('sess-launched', { BAGGAGE: 'gen_ai.conversation.id=sess-orchestrator' }) }));
    const result = await spool.drainSession('sess-launched', clientFor(rig, fetch), unboundedBudget());
    expect(result).toMatchObject({ acked: 1, refused: 0, remaining: 0, endedBy: 'drained' });
    expect(payloads.map((payload) => payload.launchParentSessionId)).toEqual([advertised ? 'sess-orchestrator' : undefined]);
    expect(rig.env.sqlite.query('SELECT launch_parent_session_id AS v FROM sessions').get()).toEqual({ v: advertised ? 'sess-orchestrator' : null });
  });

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
    spool.append('sess-wire', big);
    const records = spool.readRecords('sess-wire') as SpoolRecord[];
    expect(records).toHaveLength(1);
    const staged = fs.readFileSync(big.blobSource!.path, 'utf8');
    expect(captureLeaks(staged)).toEqual([]);
    expect(staged).not.toContain(other);
    expect(records[0].payload.threadLabel).toEndWith('**********');
    expect(records[0]._memberProtocol).toBe(MEMBER_PROTOCOL);
    expect(records[0]._blobSource?.sha256).toBe(big.blobSource!.sha256);
    expect((records[0] as unknown as Record<string, unknown>).timestamp).toBeDefined();
    expect(Object.keys(toWire(records[0])).sort()).toEqual([...WIRE_FIELDS].sort());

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
    spool.append(id, event);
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
    for (const e of [a, b, c]) spool.append('sess-hw', e);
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
    for (const e of prompts(ctx, 5)) spool.append('sess-retry', e);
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

  it('the latch backs off 30 s → ×2 → 10 min and honours a longer retry-after', () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    let t = 0;
    let backoff = OFFLINE_BACKOFF_INITIAL_MS;
    for (let i = 0; i < 8; i++) {
      const latch = spool.markOffline(t);
      expect(latch.backoffMs).toBe(backoff);
      expect(latch.nextProbeAt).toBe(t + backoff);
      expect(spool.shouldDial(t + backoff - 1)).toBe(false);
      expect(spool.shouldDial(t + backoff)).toBe(true);
      t += backoff;
      backoff = Math.min(backoff * 2, OFFLINE_BACKOFF_MAX_MS);
    }
    expect(spool.readLatch()!.backoffMs).toBe(OFFLINE_BACKOFF_MAX_MS);
    const stretched = spool.markOffline(t, OFFLINE_BACKOFF_MAX_MS * 3);
    expect(stretched.nextProbeAt).toBe(t + OFFLINE_BACKOFF_MAX_MS * 3);
    expect(spool.shouldDial(t, true)).toBe(true);
  });

  it('parked on an older server\'s quota ends the pass with the quota line on stderr and keeps every event spooled; nothing reaches refused.jsonl', async () => {
    const rig = await memberRig();
    const older = olderServerAtQuota(rig.fetch);
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-parked');
    for (const e of prompts(ctx, 3)) spool.append('sess-parked', e);
    const r = await spool.drainSession('sess-parked', clientFor(rig, older.fetch), unboundedBudget());
    expect(r).toMatchObject({ sent: 1, acked: 0, refused: 0, remaining: 3, endedBy: 'parked' });
    expect(stderrLines.join('')).toContain('the Deployment refused capture for its write quota — capture stays spooled');
    expect(spool.readRefused().entries).toEqual([]);
  });

  it('drains capture parked on an older server\'s quota on the next pass once the Deployment is updated, past the retired ceiling (#1416)', async () => {
    const rig = await memberRig();
    rig.env.sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE id = ?`).run(RETIRED_BYTE_CEILING, rig.tokenId);
    const older = olderServerAtQuota(rig.fetch);
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-parked-drains');
    for (const e of prompts(ctx, 3)) spool.append('sess-parked-drains', e);
    expect(await spool.drainSession('sess-parked-drains', clientFor(rig, older.fetch), unboundedBudget())).toMatchObject({ remaining: 3, endedBy: 'parked' });
    expect(rig.rows('events')).toBe(0);

    older.atQuota = false;
    const r = await spool.drainSession('sess-parked-drains', clientFor(rig, older.fetch), unboundedBudget());
    expect(r).toMatchObject({ acked: 3, refused: 0, remaining: 0 });
    expect(rig.rows('events')).toBe(3);
    expect(spool.readRefused().entries).toEqual([]);
    expect((rig.env.sqlite.query('SELECT bytes_written AS b FROM member_credentials WHERE id = ?').get(rig.tokenId) as { b: number }).b).toBeGreaterThan(RETIRED_BYTE_CEILING);
  });

  it('a 401 without the header ends the pass as unauthorized; a 429 without the header after a 401 in the same pass is unauthorized too', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-401');
    for (const e of prompts(ctx, 2)) spool.append('sess-401', e);
    const r = await spool.drainSession('sess-401', clientFor(rig, rig.fetch, 'x'.repeat(43)), unboundedBudget());
    expect(r).toMatchObject({ endedBy: 'unauthorized', remaining: 2 });
    expect(stderrLines.join('')).toContain('member token refused — events stay spooled');
    // onUnauthorized supplies a good record once: the pass continues on it.
    stderrLines.length = 0;
    const retried = await spool.drainSession('sess-401', clientFor(rig, rig.fetch, 'x'.repeat(43)), unboundedBudget(), {
      onUnauthorized: async () => ({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }),
      clientFor: (record) => new ServerClient(record, rig.fetch),
    });
    expect(retried).toMatchObject({ acked: 2, remaining: 0 });
    // 429-after-401 in one pass: the unknown token is answered 401, then the source bucket refuses.
    for (const e of prompts(ctx, 1)) spool.append('sess-401', e);
    let n = 0;
    const limitedAfter401: FetchLike = async (input, init) => {
      n += 1;
      if (n === 1) return rig.fetch(input, init);
      return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429, headers: { 'retry-after': '60' } });
    };
    const bad = new ServerClient({ serverUrl: 'https://s', token: 'y'.repeat(43), projectId: 'proj_1' }, limitedAfter401);
    const twice = await spool.drainSession('sess-401', bad, unboundedBudget(), {
      onUnauthorized: async () => ({ serverUrl: 'https://s', token: 'y'.repeat(43), projectId: 'proj_1' }),
      clientFor: () => bad,
    });
    expect(twice.endedBy).toBe('unauthorized');
    expect(spool.readLatch()).toBeNull();
  });

  it('a protocol mismatch on a spool record is a named diagnostic and is not drained; a 409 names the server window', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-proto');
    const [e] = prompts(ctx, 1);
    spool.append('sess-proto', e);
    const file = path.join(spool.dir, 'sess-proto.jsonl');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(`"_memberProtocol":${MEMBER_PROTOCOL}`, '"_memberProtocol":77'), { mode: 0o600 });
    const r = await spool.drainSession('sess-proto', clientFor(rig), unboundedBudget());
    expect(r).toMatchObject({ sent: 0, remaining: 1, endedBy: 'protocol_mismatch' });
    expect(stderrLines.join('')).toContain(`produced by member protocol 77; this build speaks ${MEMBER_PROTOCOL}`);
    const old = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch, { protocol: 999 });
    spool.append('sess-proto2', e);
    const r2 = await spool.drainSession('sess-proto2', old, unboundedBudget());
    expect(r2.endedBy).toBe('protocol');
    expect(stderrLines.join('')).toContain('server_protocol=1, min_compat_member_protocol=1');
  });

  it('two concurrent drains of one session: the lease admits one; every event is sent once', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-lease');
    for (const e of prompts(ctx, 6)) spool.append('sess-lease', e);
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

  it('the refused log holds {eventId, sessionId, kind, code, reason, at} only and stays under its cap', () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const big = 'r'.repeat(4096);
    for (let i = 0; i < 400; i++) spool.appendRefused({ eventId: mintId(), sessionId: 's', kind: 'prompt', code: 'refused', reason: big, at: i });
    const file = path.join(spool.dir, 'refused.jsonl');
    expect(fs.statSync(file).size).toBeLessThanOrEqual(REFUSED_LOG_MAX_BYTES);
    for (const line of fs.readFileSync(file, 'utf-8').split('\n').filter(Boolean)) {
      expect(Object.keys(JSON.parse(line)).sort()).toEqual(['at', 'code', 'eventId', 'kind', 'reason', 'sessionId']);
    }
  });

  it('keeps a prompt whole across a slice cut and a mid-write turn end, including an unterminated last record', async () => {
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
    const ship = () => shipTranscriptSegments(ctx, spool, client, unboundedBudget(), {
      turnEnds: [{ transcriptId, atSize: TRANSCRIPT_SLICE_BYTES, at: Date.now() }], holdTail: true,
    });
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'held' });
    fs.appendFileSync(file, last.slice(cut));
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'done' });
    const blobs = wire.requests.filter(request => request.path.startsWith('/blobs/')).map(request => request.body!);
    expect(blobs[0] === prefix).toBe(true);
    expect(captureLeaks(blobs[1])).toEqual([]);
    expect(wire.requests.at(-1)!.headers[TURN_END_HEADER]).toBe('1');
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
    const ship = () => shipTranscriptSegments(ctxFor(spool, sessionId), spool, clientFor(rig, wire.fetch), unboundedBudget(), {
      turnEnds: [{ transcriptId, atSize: text.length, at: Date.now() }],
    });
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'held' });
    updateSessionState(spool.dir, sessionId, state => { state.endedAt = Date.now(); });
    expect(await ship()).toEqual({ shipped: 1, endedBy: 'done' });
    const sent = wire.requests.filter(r => r.path.startsWith('/blobs/')).map(r => r.body).join('');
    expect(captureLeaks(sent)).toEqual([]);
    expect(Buffer.byteLength(sent)).toBe(Buffer.byteLength(text));
    expect(sent).toEndWith('","tail":"\\t' + '*'.repeat(GITHUB_PAT.length));
    expect(wire.requests.at(-1)!.headers[TURN_END_HEADER]).toBe('1');
  });

  it('the transcript-segment path ends its passes through the same policy: route_missing latches and names itself', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s/v9' }, { mycoHome });
    const sessionId = 'sess-ship';
    const file = path.join(mycoHome, 'ship.jsonl');
    fs.writeFileSync(file, '{"type":"user"}\n');
    updateSessionState(spool.dir, sessionId, (s) => {
      s.transcript = { path: file, transcriptId: `tx_${'b'.repeat(32)}`, inode: fs.statSync(file).ino, nextOffset: 0, parsedSize: 0 };
    });
    // A 401 WITH the protocol header on a capture route: `route_missing`. The
    // event path latches and names it; before the policy was shared, the
    // segment path did neither.
    const client = new ServerClient({ serverUrl: 'https://s/v9', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' };

    const result = await shipTranscriptSegments(ctx, spool, client, unboundedBudget());

    expect(result).toEqual({ shipped: 0, endedBy: 'route_missing' });
    expect(spool.readLatch()).not.toBeNull();
    expect(stderrLines.join('')).toContain('contract bug');
  });

  it('a transcript parked on an older server\'s quota keeps its offset, and ships whole on the next pass once the Deployment is updated (#1416)', async () => {
    const rig = await memberRig();
    rig.env.sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE id = ?`).run(RETIRED_BYTE_CEILING, rig.tokenId);
    const older = olderServerAtQuota(rig.fetch);
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-ship-parked';
    const file = path.join(mycoHome, 'ship-parked.jsonl');
    fs.writeFileSync(file, '{"type":"user"}\n{"type":"assistant"}\n');
    const transcriptId = `tx_${'e'.repeat(32)}`;
    updateSessionState(spool.dir, sessionId, (s) => {
      s.transcript = { path: file, transcriptId, inode: fs.statSync(file).ino, nextOffset: 0, parsedSize: 0 };
    });
    const client = clientFor(rig, older.fetch);
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' };

    expect(await shipTranscriptSegments(ctx, spool, client, unboundedBudget())).toEqual({ shipped: 0, endedBy: 'parked' });
    expect(readSessionState(spool.dir, sessionId).transcript).toMatchObject({ nextOffset: 0 });
    expect(rig.rows('transcript_segments')).toBe(0);

    older.atQuota = false;
    expect(await shipTranscriptSegments(ctx, spool, client, unboundedBudget())).toMatchObject({ shipped: 1, endedBy: 'done' });
    expect(readSessionState(spool.dir, sessionId).transcript).toMatchObject({ nextOffset: fs.statSync(file).size });
    expect(rig.rows('transcript_segments')).toBe(1);
  });

  it('the transcript pointer moves only its own transcript: a value committed mid-flight does not regress', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-cas-1';
    const file = path.join(mycoHome, 'cas.jsonl');
    fs.writeFileSync(file, '{"type":"user"}\n{"type":"assistant"}\n');
    const transcriptId = `tx_${'c'.repeat(32)}`;
    updateSessionState(spool.dir, sessionId, (s) => {
      s.transcript = { path: file, transcriptId, inode: fs.statSync(file).ino, nextOffset: 0, parsedSize: 0 };
    });
    // Another hook's committer advances `parsedSize` while the segment is in
    // flight; the ship path holds a snapshot that still says 0.
    const parsed = fs.statSync(file).size;
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/events') {
        updateSessionState(spool.dir, sessionId, (s) => { if (s.transcript) s.transcript.parsedSize = parsed; });
      }
      return rig.fetch(request);
    });
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' };

    const result = await shipTranscriptSegments(ctx, spool, client, unboundedBudget());

    expect(result).toEqual({ shipped: 1, endedBy: 'done' });
    const stored = readSessionState(spool.dir, sessionId).transcript!;
    expect(stored.parsedSize).toBe(parsed);
    expect(stored.nextOffset).toBe(parsed);
    expect(stored.transcriptId).toBe(transcriptId);
  });

  it('the transcript pointer moves only its own transcript: a rotation committed mid-flight survives untouched', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-cas-2';
    const file = path.join(mycoHome, 'cas2.jsonl');
    fs.writeFileSync(file, '{"type":"user"}\n{"type":"assistant"}\n');
    const before = { path: file, transcriptId: `tx_${'d'.repeat(32)}`, inode: fs.statSync(file).ino, nextOffset: 0, parsedSize: 0 };
    const rotated = { path: file, transcriptId: `tx_${'e'.repeat(32)}`, inode: before.inode + 1, nextOffset: 0, parsedSize: 0 };
    updateSessionState(spool.dir, sessionId, (s) => { s.transcript = before; });
    // The transcript rotates while the segment is in flight: another hook
    // commits a pointer for the NEW file, under a new id.
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/events') {
        updateSessionState(spool.dir, sessionId, (s) => { s.transcript = rotated; });
      }
      return rig.fetch(request);
    });
    const ctx: EnvelopeContext = { agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' };

    const result = await shipTranscriptSegments(ctx, spool, client, unboundedBudget());

    expect(result.endedBy).toBe('done');
    // The rotated pointer is exactly as committed: this path's offset, which
    // belongs to the old transcript, never reaches it.
    expect(readSessionState(spool.dir, sessionId).transcript).toEqual(rotated);
  });

  it('the backlog walk stops at the first outcome that will answer the same way for every other session', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s/v9' }, { mycoHome });
    for (const sessionId of ['sess-a', 'sess-b', 'sess-c']) {
      spool.append(sessionId, promptEvent(ctxFor(spool, sessionId), { promptId: mintId(), text: 'x' }));
    }
    const seen: string[] = [];
    const client = new ServerClient({ serverUrl: 'https://s/v9', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      seen.push(new URL(new Request(input, init).url).pathname);
      return rig.fetch(input, init);
    });

    const report = await drainBacklog(spool, client, unboundedBudget(), { force: true, machineId: 'machine_1' });

    expect(report.sessions).toHaveLength(1);
    expect(report.endedBy).toBe('route_missing');
    expect(seen).toHaveLength(1);
    expect(spool.sessionIds()).toHaveLength(3);
  });

  it('a hook budget stops the pass before the deadline and leaves the rest spooled', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-budget');
    for (const e of prompts(ctx, 4)) spool.append('sess-budget', e);
    const start = 1_000_000;
    let t = start;
    const ticking: FetchLike = async (input, init) => { t += 1_500; return rig.fetch(input, init); };
    const budget = resolveHookBudget('claude-code', 'user-prompt-submit', { startedAt: start }); // 4 000 ms budget, connect 1 333
    const r = await spool.drainSession('sess-budget', clientFor(rig, ticking), budget, { now: () => t });
    expect(r.endedBy).toBe('budget');
    expect(r.acked + r.remaining).toBe(4);
    expect(r.remaining).toBeGreaterThan(0);
    expect(await spool.drainSession('sess-budget', clientFor(rig), unboundedBudget())).toMatchObject({ remaining: 0 });
    expect(rig.rows('events')).toBe(4);
  });
});
