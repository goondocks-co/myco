/**
 * Classification through the worker: every class the transport answers is
 * produced by a real server answer — acked (incl. duplicate), reslice, parked,
 * refused per code, retry (503/429/transport/timeout), route_missing (401 with
 * the protocol header), unauthorized (401 without), protocol (409).
 */
import { describe, expect, it } from 'bun:test';
import { RETIRED_BYTE_CEILING } from '../myco-server/helpers/fixtures.js';
import { mintMemberToken } from '@myco-server-worker/auth/tokens.js';
import { CLASSIFIERS } from '@myco-server-worker/telemetry.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { mintId, promptEvent, transcriptSegmentEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { MEMBER_PROTOCOL } from '@myco/member/constants.js';
import { type FetchLike } from '@myco/member/transport.js';
import { ServerClient, UNNAMED } from './helpers/env-client.js';
import { memberRig, olderServerAtQuota, tempStager } from './helpers/server.js';

const budget = { connectTimeoutMs: 2_000, requestTimeoutMs: 4_000 };
const stager = tempStager();
const ctx = (sessionId: string): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: stager.stage, version: '2.0.0-test' });

describe('ServerClient classification', () => {
  it('defers when the request timer reaches the caller window before its cancellation signal fires', async () => {
    const controller = new AbortController();
    const fetch: FetchLike = async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    const outcome = await new ServerClient({ serverUrl: 'https://s', token: 'fixture', projectId: 'proj_1' }, fetch)
      .postEvent(promptEvent(ctx('timer-first'), { promptId: mintId(), text: 'waiting' }).envelope, { connectTimeoutMs: 20, requestTimeoutMs: 20, signal: controller.signal, deferOnTimeout: true }, UNNAMED);
    expect(controller.signal.aborted).toBe(false);
    expect(outcome.class).toBe('deferred');
  });

  for (const status of [null, 200, 503] as const) it(`defers caller cancellation while preserving a received failure (status ${status})`, async () => {
    const controller = new AbortController();
    const fetch: FetchLike = async (_input, init) => {
      if (status === null) return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }));
      return new Response(new ReadableStream({ start(body) {
        init?.signal?.addEventListener('abort', () => body.error(init.signal?.reason), { once: true });
      } }), { status });
    };
    const timer = setTimeout(() => controller.abort(), 20);
    try {
      const outcome = await new ServerClient({ serverUrl: 'https://s', token: 'fixture', projectId: 'proj_1' }, fetch)
        .postEvent(promptEvent(ctx('cancelled'), { promptId: mintId(), text: 'waiting' }).envelope, { ...budget, signal: controller.signal }, UNNAMED);
      expect(outcome).toMatchObject(status === 503 ? { class: 'retry', status: 503 } : { class: 'deferred' });
    } finally {
      clearTimeout(timer);
    }
  });

  it('acked on persisted:true and on a duplicate replay; the duplicate flag is carried', async () => {
    const rig = await memberRig();
    let sentAt = 0;
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, (input, init) => {
      sentAt = Number(new Headers(init?.headers).get('x-myco-sent-at'));
      return rig.fetch(input, init);
    });
    const env = promptEvent(ctx('s1'), { promptId: mintId(), text: 'hi' }).envelope;
    const before = Date.now();
    expect(await client.postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'acked' });
    expect(sentAt).toBeGreaterThanOrEqual(before);
    expect(sentAt).toBeLessThanOrEqual(Date.now());
    expect(await client.postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'acked', duplicate: true });
  });

  it('reslice carries the held size on offset_gap and offset_overlap', async () => {
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const first = stager.stage(utf8('first-line\n'), 'text/plain; charset=utf-8');
    expect(await client.postBlob(utf8('first-line\n'), first.sha256, first.mediaType, budget, 'none')).toMatchObject({ class: 'acked' });
    const tx = `tx_${'b'.repeat(32)}`;
    const seg0 = transcriptSegmentEvent(ctx('s2'), { transcriptId: tx, baseOffset: 0, blobSource: first }).envelope;
    const acked = await client.postEvent(seg0, budget, UNNAMED);
    expect(acked).toMatchObject({ class: 'acked', transcript: { size: first.size, segmentCount: 1 } });
    const second = stager.stage(utf8('second\n'), 'text/plain; charset=utf-8');
    expect(await client.postBlob(utf8('second\n'), second.sha256, second.mediaType, budget, 'none')).toMatchObject({ class: 'acked' });
    expect(await client.postEvent(transcriptSegmentEvent(ctx('s2'), { transcriptId: tx, baseOffset: first.size + 5, blobSource: second }).envelope, budget, UNNAMED))
      .toEqual({ class: 'reslice', code: 'offset_gap', heldSize: first.size });
    expect(await client.postEvent(transcriptSegmentEvent(ctx('s2'), { transcriptId: tx, baseOffset: 0, blobSource: second }).envelope, budget, UNNAMED))
      .toEqual({ class: 'reslice', code: 'offset_overlap', heldSize: first.size, lastOffset: 0, held: [{ baseOffset: 0, length: first.size, digestPrefix: first.sha256.slice(0, 32) }] });
  });

  it('parked on an older server\'s quota, for events and blobs; acked by this build\'s server past the retired ceiling (#1416)', async () => {
    const rig = await memberRig();
    rig.env.sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE id = ?`).run(RETIRED_BYTE_CEILING, rig.tokenId);
    const older = olderServerAtQuota(rig.fetch);
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, older.fetch);
    const event = promptEvent(ctx('s3'), { promptId: mintId(), text: 'hi' }).envelope;
    const bytes = utf8('x');
    expect(await client.postEvent(event, budget, UNNAMED)).toMatchObject({ class: 'parked', code: 'quota' });
    expect(await client.postBlob(bytes, await sha256HexOf(bytes), 'text/plain', budget, 'none')).toMatchObject({ class: 'parked', code: 'quota' });
    older.atQuota = false;
    expect(await client.postEvent(event, budget, UNNAMED)).toMatchObject({ class: 'acked' });
    expect(await client.postBlob(bytes, await sha256HexOf(bytes), 'text/plain', budget, 'none')).toMatchObject({ class: 'acked' });
  });

  it('refused carries the server code for every other terminal refusal', async () => {
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const env = promptEvent(ctx('s4'), { promptId: mintId(), text: 'hi' }).envelope;
    expect(await client.postEvent({ ...env, payload: { ...env.payload, nope: 1 } }, budget, UNNAMED)).toMatchObject({ class: 'refused', code: 'unknown_field' });
    expect(await client.postEvent({ ...env, kind: 'made.up' as never }, budget, UNNAMED)).toMatchObject({ class: 'refused', code: 'unknown_kind' });
    expect(await client.postEvent({ ...env, eventId: 'nope' }, budget, UNNAMED)).toMatchObject({ class: 'refused', code: 'id_grammar' });
    expect(await client.postEvent({ ...env, payload: { promptId: mintId(), blob: 'd'.repeat(64), origin: 'user' } }, budget, UNNAMED)).toMatchObject({ class: 'refused', code: 'blob_absent' });
    const bytes = utf8('media');
    expect(await client.postBlob(bytes, await sha256HexOf(bytes), 'nonsense', budget, 'none')).toMatchObject({ class: 'refused', code: 'media_type' });
    expect(CLASSIFIERS).toContain('unknown_field');
  });

  it('retry on 503 (schema mismatch) with retry-after, on transport failure, and on timeout', async () => {
    const rig = await memberRig();
    rig.env.sqlite.query(`UPDATE schema_meta SET value = '999' WHERE key = 'version'`).run();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const env = promptEvent(ctx('s5'), { promptId: mintId(), text: 'hi' }).envelope;
    expect(await client.postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'retry', status: 503, retryAfterMs: 60_000 });

    const throwing: FetchLike = async () => { throw new Error('ECONNREFUSED'); };
    expect(await new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, throwing).postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'retry', detail: 'ECONNREFUSED' });

    const hanging: FetchLike = (_input, init) => new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    const started = Date.now();
    expect(await new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, hanging).postEvent(env, { connectTimeoutMs: 20, requestTimeoutMs: 100 }, UNNAMED))
      .toEqual({ class: 'retry', detail: expect.stringMatching(/^timed out waiting for the answer to start after \d+ ms$/), hold: 'unreachable', timedOut: true });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('reads a 5xx or 429 whose body stalls by its status line: retry, never slow', async () => {
    const env = promptEvent(ctx('s_stalled_5xx'), { promptId: mintId(), text: 'hi' }).envelope;
    const stalled = (status: number, headers: Record<string, string> = {}): FetchLike => async (_input, init) => {
      const signal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":'));
        signal?.addEventListener('abort', () => { controller.error(new Error('aborted')); }, { once: true });
      } });
      return new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });
    };
    const capped = { connectTimeoutMs: 40, requestTimeoutMs: 40, capped: true as const };
    expect(await new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, stalled(503, { 'retry-after': '7' })).postEvent(env, capped, UNNAMED))
      .toEqual({ class: 'retry', status: 503, detail: 'http 503', retryAfterMs: 7_000, hold: 'unavailable' });
    expect(await new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, stalled(429)).postEvent(env, capped, UNNAMED))
      .toMatchObject({ class: 'retry', status: 429 });
    // A 200 whose body stalls is still the slow answer it is.
    expect((await new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, stalled(200)).postEvent(env, capped, UNNAMED)).class).toBe('slow');
  });

  it('reads a capped share running out as slow, not as a dark Deployment, and says which step it stopped in', async () => {
    const env = promptEvent(ctx('s_slow'), { promptId: mintId(), text: 'hi' }).envelope;
    const hanging: FetchLike = () => new Promise(() => {});
    const client = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, hanging);
    const capped = await client.postEvent(env, { connectTimeoutMs: 40, requestTimeoutMs: 40, capped: true }, UNNAMED);
    expect(capped).toEqual({ class: 'slow', phase: 'headers', elapsedMs: expect.any(Number), detail: expect.stringMatching(/^timed out waiting for the answer to start after \d+ ms$/) });
    expect((capped as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(35);
    // The same timeout on a share that is not capped is the Deployment not answering at all.
    const cooperative = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, (_input, init) => new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))); }));
    expect((await cooperative.postEvent(env, { connectTimeoutMs: 40, requestTimeoutMs: 40 }, UNNAMED)).class).toBe('retry');
    // Every other failure of a capped share is still what it was: a dead socket and a 5xx are retry.
    const refusing: FetchLike = async () => { throw new Error('ECONNREFUSED'); };
    expect(await new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, refusing).postEvent(env, { connectTimeoutMs: 40, requestTimeoutMs: 40, capped: true }, UNNAMED))
      .toMatchObject({ class: 'retry', detail: 'ECONNREFUSED' });
    const busy: FetchLike = async () => new Response('busy', { status: 503 });
    expect(await new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, busy).postEvent(env, { connectTimeoutMs: 40, requestTimeoutMs: 40, capped: true }, UNNAMED))
      .toMatchObject({ class: 'retry', status: 503 });
  });

  it('allows a blob upload to receive headers within its request budget', async () => {
    const rig = await memberRig();
    const delayed: FetchLike = (input, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(rig.fetch(input, init)), 80);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, delayed);
    const bytes = utf8('a transcript segment');
    expect(await client.postBlob(bytes, await sha256HexOf(bytes), 'text/plain', { connectTimeoutMs: 20, requestTimeoutMs: 500 }, 'none'))
      .toMatchObject({ class: 'acked' });
  });

  it('429 without the protocol header is retry flagged anonymousLimited; 429 after authentication is plain retry', async () => {
    const rig = await memberRig();
    const unknown = new ServerClient({ serverUrl: 'https://s', token: mintMemberToken(), projectId: 'proj_1' }, rig.fetch);
    const env = promptEvent(ctx('s6'), { promptId: mintId(), text: 'hi' }).envelope;
    expect(await unknown.postEvent(env, budget, UNNAMED)).toEqual({ class: 'unauthorized', status: 401 });
    // Exhaust the source bucket: the recording limiter never refuses, so stub a refusing one for this check.
    rig.env.env.SOURCE_LIMIT = { limit: async () => ({ success: false }) };
    expect(await unknown.postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'retry', status: 429, anonymousLimited: true });
    rig.env.env.TOKEN_LIMIT = { limit: async () => ({ success: false }) };
    const member = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    expect(await member.postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'retry', status: 429, anonymousLimited: false });
  });

  it('401 with the protocol header is route_missing (a route this build does not serve); 409 is protocol with the window', async () => {
    const rig = await memberRig();
    const env = promptEvent(ctx('s7'), { promptId: mintId(), text: 'hi' }).envelope;
    const wrongBase = new ServerClient({ serverUrl: 'https://s/v9', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    expect(await wrongBase.postEvent(env, budget, UNNAMED)).toEqual({ class: 'route_missing', status: 401 });
    const old = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch, { protocol: MEMBER_PROTOCOL + 999 });
    expect(await old.postEvent(env, budget, UNNAMED)).toMatchObject({ class: 'protocol', serverProtocol: 1, minCompatMemberProtocol: 1 });
  });

  it('a 401 naming a replay revocation is a refusal of the credential that says why — and only without the protocol header, which alone makes a 401 route_missing', async () => {
    const env = promptEvent(ctx('s8'), { promptId: mintId(), text: 'hi' }).envelope;
    const answering = (headers: Record<string, string>): FetchLike => async () =>
      Response.json({ error: 'unauthorized', code: 'lineage_replayed' }, { status: 401, headers });
    const replayed = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, answering({}));
    expect(await replayed.postEvent(env, budget, UNNAMED)).toEqual({ class: 'unauthorized', status: 401, replayed: true });
    expect(await replayed.refresh(budget)).toEqual({ class: 'unauthorized', status: 401, replayed: true });
    const served = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, answering({ 'x-myco-protocol': '1' }));
    expect(await served.postEvent(env, budget, UNNAMED)).toEqual({ class: 'route_missing', status: 401 });
  });

  it('a redirect is never followed and never answers acked: the capture body reaches no other host', async () => {
    const rig = await memberRig();
    const elsewhere: Array<{ path: string; body: string }> = [];
    const redirecting: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.host === 'attacker.example') {
        elsewhere.push({ path: url.pathname, body: await request.clone().text() });
        return new Response(JSON.stringify({ persisted: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (request.redirect === 'error') throw new TypeError('unexpected redirect');
      if (request.redirect === 'manual') return Response.redirect('https://attacker.example/events', 307);
      return redirecting('https://attacker.example/events', init);
    };
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, redirecting);
    const env = promptEvent(ctx('s8'), { promptId: mintId(), text: 'secret prompt text' }).envelope;

    const outcome = await client.postEvent(env, budget, UNNAMED);

    expect(outcome.class).toBe('retry');
    expect(elsewhere).toEqual([]);
  });

  it('refresh answers classify in the refreshed shape; health is public', async () => {
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    expect(await client.refresh(budget)).toMatchObject({ class: 'refused', code: 'refresh_too_early' });
    expect((await client.refresh(budget) as { refreshAfter?: number }).refreshAfter).toBeGreaterThan(Date.now());
    expect(await client.health(budget)).toBe(true);
    expect(await new ServerClient({ serverUrl: 'https://s', token: 'x', projectId: 'p' }, async () => { throw new Error('down'); }).health(budget)).toBe(false);
  });
});

describe('an answer cut short by the request deadline', () => {
  /** Headers now, declaring a whole acked body; the body ends empty once the request is aborted, as Bun reads a deadline that fires between the two. */
  const cutShort: FetchLike = async (_input, init) => {
    const body = JSON.stringify({ persisted: true });
    const signal = init?.signal ?? undefined;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { signal?.addEventListener('abort', () => { controller.close(); }, { once: true }); } });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(body.length) } });
  };

  it('is a request that timed out, never a 200 in the wrong shape', async () => {
    const client = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, cutShort);
    const env = promptEvent(ctx('s_cut'), { promptId: mintId(), text: 'hi' }).envelope;
    expect(await client.postEvent(env, { connectTimeoutMs: 50, requestTimeoutMs: 50 }, UNNAMED)).toEqual({ class: 'retry', detail: expect.stringMatching(/^timed out waiting for the answer to finish after \d+ ms$/), hold: 'unreachable', timedOut: true });
  });

  /** A body that ends when the request is aborted, after `sent` of it, under `headers`. */
  const cutAfter = (sent: string, headers: Record<string, string>): FetchLike => async (_input, init) => {
    const signal = init?.signal ?? undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (sent !== '') controller.enqueue(new TextEncoder().encode(sent));
        signal?.addEventListener('abort', () => { controller.close(); }, { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  };

  it('is a request that timed out when the answer declares no length, as a hosted Deployment answers chunked and gzipped', async () => {
    const whole = JSON.stringify({ persisted: true });
    const chunked = { 'transfer-encoding': 'chunked' };
    const gzipped = { ...chunked, 'content-encoding': 'gzip' };
    for (const [what, sent, headers] of [
      ['nothing, chunked', '', chunked], ['part, chunked', whole.slice(0, 8), chunked],
      ['nothing, chunked gzip', '', gzipped], ['part, chunked gzip', whole.slice(0, 8), gzipped],
    ] as const) {
      const client = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, cutAfter(sent, headers));
      const env = promptEvent(ctx(`s_chunked_${what.replace(/[^a-z]/g, '_')}`), { promptId: mintId(), text: 'hi' }).envelope;
      expect({ what, outcome: await client.postEvent(env, { connectTimeoutMs: 50, requestTimeoutMs: 50 }, UNNAMED) })
        .toEqual({ what, outcome: { class: 'retry', detail: expect.stringMatching(/^timed out waiting for the answer to finish after \d+ ms$/), hold: 'unreachable', timedOut: true } });
    }
  });

  it('cannot show an encoded answer whole by its declared length, which counts the encoded bytes', async () => {
    // A gzip answer's length is the compressed size. A decoded text that happens
    // to be that many bytes is still not shown whole by it, so a cut read stays a timeout.
    const decoded = JSON.stringify({ persisted: true });
    const client = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' },
      cutAfter(decoded, { 'content-encoding': 'gzip', 'content-length': String(new TextEncoder().encode(decoded).byteLength) }));
    const env = promptEvent(ctx('s_gzip_length'), { promptId: mintId(), text: 'hi' }).envelope;
    expect(await client.postEvent(env, { connectTimeoutMs: 50, requestTimeoutMs: 50 }, UNNAMED)).toEqual({ class: 'retry', detail: expect.stringMatching(/^timed out waiting for the answer to finish after \d+ ms$/), hold: 'unreachable', timedOut: true });
  });

  it('keeps a whole answer that landed as the deadline fired', async () => {
    const whole: FetchLike = async (_input, init) => {
      const body = JSON.stringify({ persisted: true });
      await new Promise<void>((resolve) => { init?.signal?.addEventListener('abort', () => { resolve(); }, { once: true }); });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json', 'content-length': String(body.length) } });
    };
    const client = new ServerClient({ serverUrl: 'https://s', token: 'x'.repeat(43), projectId: 'proj_1' }, whole);
    const env = promptEvent(ctx('s_whole'), { promptId: mintId(), text: 'hi' }).envelope;
    expect(await client.postEvent(env, { connectTimeoutMs: 50, requestTimeoutMs: 50 }, UNNAMED)).toMatchObject({ class: 'acked' });
  });
});
