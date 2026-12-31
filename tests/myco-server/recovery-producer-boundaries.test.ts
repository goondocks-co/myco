/**
 * Where the producer meets the outside: the one origin an account credential may reach, what a report may carry, and
 * how a wake keeps a Deployment alive while its own database is unreadable.
 */
import { expect, it } from 'bun:test';

import { CLOUDFLARE_API_ORIGIN, cloudflareProducerPorts, exportApiOrigin } from '@myco-server-worker/platform/cloudflare/recovery-export.js';

import { TransientProducerFailure } from '@myco-server-worker/core/recovery-producer.js';

const TOKEN = 'account-token-value-not-a-real-credential';

const target = (apiOrigin?: string) => ({
  accountId: 'account-1', databaseId: 'database-1', tables: ['sessions'], token: TOKEN, ...(apiOrigin === undefined ? {} : { apiOrigin }),
});

/** The Deployment's own object store, which a recovery only ever reads. */
const source = () => ({ async get() { return null; } });

const bucket = () => ({
  async put() { return { size: 0 }; },
  async get() { return null; },
  async head() { return null; },
  async delete() {},
  async createMultipartUpload() { return { uploadId: 'u1' }; },
  resumeMultipartUpload() {
    return {
      async uploadPart(_part: number, body: ReadableStream<Uint8Array> | Uint8Array) {
        if (body instanceof ReadableStream) await new Response(body).arrayBuffer();
        return { etag: 'e1' };
      },
      async complete() { return { size: 0 }; },
      async abort() {},
    };
  },
});

it('aborts an upload allocated after its caller stopped waiting', async () => {
  let land!: (upload: { uploadId: string }) => void;
  let aborted = 0;
  const store = bucket();
  store.createMultipartUpload = () => new Promise(resolve => { land = resolve; });
  const base = store.resumeMultipartUpload;
  store.resumeMultipartUpload = () => ({ ...base(), abort: async () => { aborted += 1; } });
  const controller = new AbortController();
  const creating = cloudflareProducerPorts(target(), store, source()).beginUpload('staging/1', controller.signal);
  controller.abort();
  land({ uploadId: 'late-upload' });
  await expect(creating).rejects.toBeDefined();
  expect(aborted).toBe(1);
});

it('refuses and cancels a short range that is not the export tail', async () => {
  const original = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
    cancel() { cancelled = true; },
  }), { status: 206, headers: { 'content-range': 'bytes 0-2/8' } })) as unknown as typeof fetch;
  try {
    const answer = await cloudflareProducerPorts(target(), bucket(), source()).readRange('https://signed.example/one', 0, 4, new AbortController().signal);
    expect(answer).toEqual({ status: 'error', failure: { cause: 'protocol', status: 206, transient: false } });
    expect(cancelled).toBe(true);
  } finally { globalThis.fetch = original; }
});

it('sends the account credential to the provider API and to nothing else', async () => {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    if (String(input).startsWith(CLOUDFLARE_API_ORIGIN)) {
      return Response.json({ success: true, result: { status: 'complete', at_bookmark: 'b1', result: { signed_url: 'https://signed.example/one' } } });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 206, headers: { 'content-range': 'bytes 0-3/4', etag: 'w/"one"' },
    });
  }) as typeof fetch;
  try {
    const ports = cloudflareProducerPorts(target(), bucket(), source());
    const answer = await ports.pollExport(null);
    expect(answer.status).toBe('complete');
    await ports.readRange('https://signed.example/one', 0, 4, new AbortController().signal);
  } finally { globalThis.fetch = original; }

  expect(seen).toHaveLength(2);
  expect(seen[0]!.url.startsWith(`${CLOUDFLARE_API_ORIGIN}/client/v4/accounts/account-1/d1/database/database-1/export`)).toBe(true);
  expect(seen[0]!.authorization).toBe(`Bearer ${TOKEN}`);
  // The signed download is a capability of its own: it is fetched with no credential attached.
  expect(seen[1]!.url).toBe('https://signed.example/one');
  expect(seen[1]!.authorization).toBeNull();
});

it('refuses any export origin but the provider, unless a test runtime declares a loopback one', () => {
  expect(exportApiOrigin(target(), false)).toBe(CLOUDFLARE_API_ORIGIN);
  expect(exportApiOrigin(target('http://127.0.0.1:8123'), true)).toBe('http://127.0.0.1:8123');
  // A deployed Worker has no test routes, so even a loopback origin is refused there.
  expect(() => exportApiOrigin(target('http://127.0.0.1:8123'), false)).toThrow('other than the provider API is refused');
  for (const elsewhere of ['https://example.invalid', 'http://169.254.169.254', 'https://api.cloudflare.com.evil.test']) {
    expect(() => exportApiOrigin(target(elsewhere), true)).toThrow('other than the provider API is refused');
  }
});

it('carries no credential in what a provider failure reports', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 })) as typeof fetch;
  try {
    const answer = await cloudflareProducerPorts(target(), bucket(), source()).pollExport(null);
    // A refusal answers classified facts: a cause, a status, and whether another attempt is worth spending.
    expect(answer).toEqual({ status: 'refused', failure: { cause: 'http', status: 403, transient: false } });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  } finally { globalThis.fetch = original; }
});

it('rejects encoded ranges and provider refusals, and retries interrupted transfers', async () => {
  const original = globalThis.fetch;
  const cut = () => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.error(new Error('the connection dropped')); },
  });
  try {
    // A ranged read whose headers arrived and whose body did not leaves the range unread, to be read again.
    globalThis.fetch = (async () => new Response(cut(), {
      status: 206, headers: { 'content-range': 'bytes 0-3/4', etag: 'w/"one"' },
    })) as unknown as typeof fetch;
    const range = await cloudflareProducerPorts(target(), bucket(), source()).readRange('https://signed.example/one', 0, 4, new AbortController().signal);
    expect(range.status).toBe('part');
    if (range.status !== 'part') throw new Error('expected a streamed part');
    await expect(cloudflareProducerPorts(target(), bucket(), source()).writePart('staging/1', 'u1', 1, range.bytes, range.length, new AbortController().signal))
      .rejects.toBeInstanceOf(TransientProducerFailure);

    globalThis.fetch = (async () => new Response('data', {
      status: 206, headers: { 'content-range': 'bytes 0-3/4', 'content-encoding': 'gzip' },
    })) as unknown as typeof fetch;
    const encoded = await cloudflareProducerPorts(target(), bucket(), source()).readRange('https://signed.example/one', 0, 4, new AbortController().signal);
    expect(encoded).toMatchObject({ status: 'error', failure: { cause: 'encoding' } });

    // A dropped export response is retryable.
    globalThis.fetch = (async () => new Response(cut(), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const poll = await cloudflareProducerPorts(target(), bucket(), source()).pollExport(null);
    expect(poll).toEqual({ status: 'error', bookmark: null, failure: { cause: 'transport', status: null, transient: true } });

    // A body that arrived whole and is not the provider's protocol is the provider's answer, and ends the attempt.
    globalThis.fetch = (async () => new Response('<html>not json</html>', { status: 200 })) as unknown as typeof fetch;
    const malformed = await cloudflareProducerPorts(target(), bucket(), source()).pollExport(null);
    expect(malformed).toEqual({ status: 'error', bookmark: null, failure: { cause: 'provider', status: 200, transient: false } });

    globalThis.fetch = (async () => Response.json({ success: true, result: { success: false, error: 'private detail' } })) as unknown as typeof fetch;
    const refused = await cloudflareProducerPorts(target(), bucket(), source()).pollExport('b1');
    expect(refused.status).toBe('error');
    expect(JSON.stringify(refused)).not.toContain('private detail');

    // A request that never landed at all.
    globalThis.fetch = (async () => { throw new TypeError('network error'); }) as unknown as typeof fetch;
    expect(await cloudflareProducerPorts(target(), bucket(), source()).pollExport('b1'))
      .toEqual({ status: 'error', bookmark: 'b1', failure: { cause: 'transport', status: null, transient: true } });
  } finally { globalThis.fetch = original; }
});

/** A source body delivered in chunks, which records whether anyone cancelled it. */
function chunkedBody(total: number, chunk: number, fill = 7) {
  const held = { cancelled: false, delivered: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (held.delivered >= total) { controller.close(); return; }
      const size = Math.min(chunk, total - held.delivered);
      held.delivered += size;
      controller.enqueue(new Uint8Array(size).fill(fill));
    },
    cancel() { held.cancelled = true; },
  }, { highWaterMark: 0 });
  return { body, held };
}

/** A staging store whose write reads the stream it is given, the way a store write consumes a body. */
function consumingBucket(options: { refuse?: Error; readNothing?: boolean } = {}) {
  const writes: Array<{ key: string; bytes: number; sha256?: string; stream: boolean }> = [];
  return {
    writes,
    bucket: {
      ...bucket(),
      async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, putOptions?: { sha256?: string }) {
        const stream = body instanceof ReadableStream;
        if (options.readNothing === true) return { size: 0 };
        let bytes = 0;
        if (stream) {
          const reader = (body as ReadableStream<Uint8Array>).getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (options.refuse !== undefined && bytes > 0) throw options.refuse;
          }
        }
        writes.push({ key, bytes, sha256: putOptions?.sha256, stream });
        return { size: bytes };
      },
    },
  };
}

it('refuses a source that is not the size its row records before writing, and releases its body', async () => {
  const { body, held } = chunkedBody(10, 4);
  const store = consumingBucket();
  const ports = cloudflareProducerPorts(target(), store.bucket, { async get() { return { body, size: 10 }; } });
  const answer = await ports.copyObject('staging/1', { key: 'backups/one.jsonl', source: 'backups/one.jsonl' }, { bytes: 9, sha256: null }, new AbortController().signal);
  expect(answer).toEqual({ status: 'error', failure: { cause: 'provider', status: null, transient: false } });
  expect([store.writes.length, held.cancelled, held.delivered]).toEqual([0, true, 0]);
});

it('refuses a body that carries more bytes than it declared, as the bytes arrive', async () => {
  // The store answers a size the body then outruns: the meter stops it past the declared length.
  const { body, held } = chunkedBody(64, 16);
  const store = consumingBucket();
  const ports = cloudflareProducerPorts(target(), store.bucket, { async get() { return { body, size: 32 }; } });
  const answer = await ports.copyObject('staging/1', { key: 'backups/one.jsonl', source: 'backups/one.jsonl' }, { bytes: 32, sha256: null }, new AbortController().signal);
  expect(answer).toEqual({ status: 'error', failure: { cause: 'provider', status: null, transient: false } });
  expect(held.delivered).toBeLessThanOrEqual(48);
  expect(held.cancelled).toBe(true);
});

it('stops streaming and releases the source when the caller stops waiting', async () => {
  const { body, held } = chunkedBody(64 * 1024 * 1024, 64 * 1024);
  const controller = new AbortController();
  const store = consumingBucket();
  const slowGet = { async get() { return { body, size: 64 * 1024 * 1024 }; } };
  const ports = cloudflareProducerPorts(target(), store.bucket, slowGet);
  const copying = ports.copyObject('staging/1', { key: 'backups/big.jsonl', source: 'backups/big.jsonl' }, { bytes: 64 * 1024 * 1024, sha256: null }, controller.signal);
  controller.abort(new DOMException('the caller stopped waiting', 'AbortError'));
  await copying.catch(() => undefined);
  expect(held.cancelled).toBe(true);
  expect(held.delivered).toBeLessThan(64 * 1024 * 1024);
  expect(store.writes).toEqual([]);
});
