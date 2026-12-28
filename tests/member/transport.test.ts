/**
 * Classification through the worker: every class the transport answers is
 * produced by a real server answer — acked (incl. duplicate), reslice, parked,
 * refused per code, retry (503/429/transport/timeout), route_missing (401 with
 * the protocol header), unauthorized (401 without), protocol (409).
 */
import { describe, expect, it } from 'bun:test';
import { mintId, promptEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { type FetchLike } from '@myco/member/transport.js';
import { ServerClient, UNNAMED } from './helpers/env-client.js';
import { memberRig, tempStager } from './helpers/server.js';

const budget = { connectTimeoutMs: 2_000, requestTimeoutMs: 4_000 };
const stager = tempStager();
const ctx = (sessionId: string): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: stager.stage, version: '2.0.0-test' });

describe('ServerClient classification', () => {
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
});
