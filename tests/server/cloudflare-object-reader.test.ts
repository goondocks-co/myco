import { R2_FIXTURE_KEY, signedFixtureR2 } from './helpers/r2.js';
import { signS3Request } from '@myco/server/s3-signing.js';
import { withWranglerPrerequisites } from './helpers/wrangler.js';
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { BACKUP_GET_SPACING_MS, BACKUP_RATE_LIMIT_MAX_PAUSES, BACKUP_RATE_LIMIT_PAUSE_MS, CloudflareObjectMissing, cloudflareBlobReader as createBlobReader, cloudflareObjectStore as createObjectStore, type CloudflareFetch, OPERATOR_NETWORK_RETRY_BUDGET_MS } from '@myco/server/cloudflare.js';
const cloudflareBlobReader = (options: Parameters<typeof createBlobReader>[0]) => createBlobReader({ ...options, ...(options.runner ? { runner: withWranglerPrerequisites(options.runner) } : {}) });
const cloudflareObjectStore = (options: Parameters<typeof createObjectStore>[0]) => createObjectStore({ ...options, ...(options.runner ? { runner: withWranglerPrerequisites(options.runner) } : {}) });
import { cloudflareErrorCodes, refusedAccountCode, transientReadFailure } from '@myco/server/object-read.js';
import { CommandFailed, CommandTimedOut, type CommandRunner } from '@myco/server/runner.js';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync, constants } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportD1, D1_EXPORT_DOWNLOAD_ATTEMPTS } from '@myco/server/cloudflare-d1-export.js';
import { createHash } from 'node:crypto';

const options = { accountId: 'fixture-account', bucketName: 'fixture-bucket', configDir: '/operator' };

it('signs the upload bytes and returns an ambiguous direct write to the object retry', async () => {
  const body = new Blob(['test payload']);
  const sha256 = createHash('sha256').update('test payload').digest('hex');
  let loseReply = true;
  const stored = new Map<string, Blob>();
  const store = createObjectStore({ ...options, fetch: signedFixtureR2(async (url, init) => {
    expect(new URL(url).hostname).toBe('fixture-account.r2.cloudflarestorage.com');
    if (init.method === 'GET') return new Response(stored.get(url));
    stored.set(url, init.body as Blob);
    if (loseReply) throw new Error('Unable to connect');
    return new Response();
  }) }, { storageKey: { ...options, ...R2_FIXTURE_KEY } });
  const upload = { sha256, scope: {} };
  await expect(store.put('project/bad', () => new Blob(['different']), upload)).rejects.toThrow('HTTP 400');
  expect(stored.size).toBe(0);
  const dropped = await store.put('project/key', () => body, upload).catch((error: unknown) => error);
  expect(transientReadFailure(dropped)).toBe(true);
  expect(await new Response(await store.get('project/key')).text()).toBe('test payload');
  loseReply = false;
  await store.put('project/other', () => body, upload);
});

it('distinguishes a missing object from a missing recovery source bucket', async () => {
  let code = 10007;
  const read = createBlobReader({ ...options, login: {
    current: async () => new Headers(), headers: async () => new Headers(), refused: () => {},
  }, fetch: async () => Response.json({ errors: [{ code }] }, { status: 404 }) });
  await expect(read('fixture/object')).rejects.toBeInstanceOf(CloudflareObjectMissing);
  code = 10006;
  const error = await read('fixture/object').catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(CloudflareObjectMissing);
});

it('signs the published AWS GET Object example', () => {
  // AWS GET Object test vector: https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html#example-signature-calculations
  const headers = signS3Request({
    credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), date: new Date('2013-05-24T00:00:00Z'),
    region: 'us-east-1', headers: new Headers({ range: 'bytes=0-9' }),
  });
  expect(headers.get('authorization')).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

describe('Cloudflare storage read key route', () => {
  const key = { ...options, ...R2_FIXTURE_KEY };
  const trickyKey = "project/n !'()*%+#é";
  const reader = (answer: CloudflareFetch, credentials = key) => createBlobReader({
    ...options, fetch: signedFixtureR2(answer), timeouts: { responseMs: 100, stallMs: 15 },
    networkRetry: { sleep: async () => {} },
    runner: { run: async () => { throw new Error('Unexpected Wrangler login'); } },
  }, credentials);

  it('signs the encoded object path and returns the stored bytes', async () => {
    const read = reader(async url => {
      expect(url).toBe('https://fixture-account.r2.cloudflarestorage.com/fixture-bucket/project/n%20%21%27%28%29%2A%25%2B%23%C3%A9');
      return new Response(Uint8Array.of(0, 255));
    });
    expect(new Uint8Array(await new Response(await read(trickyKey)).arrayBuffer())).toEqual(Uint8Array.of(0, 255));
  });

  it('only confirms NoSuchKey and classifies throttles and outages as transient', async () => {
    const cases = [[404, 'NoSuchKey', false], [404, 'NoSuchBucket', false], [404, 'NotFound', false], [404, 'ConflictingCodes', false],
      [429, 'SlowDown', true], [503, 'ServiceUnavailable', true]] as const;
    for (const [status, code, transient] of cases) {
      const codes = code === 'ConflictingCodes' ? '<Code>NoSuchKey</Code><Code>NoSuchBucket</Code>' : `<Code>${code}</Code>`;
      const read = reader(async () => new Response(`<?xml version="1.0"?><Error><Message>Fixture error</Message>${codes}</Error>`, { status }));
      const error = await read('project/object').catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof CloudflareObjectMissing).toBe(code === 'NoSuchKey');
      expect(transientReadFailure(error)).toBe(transient);
    }
  });

  it('reports a refused signature once without fetching a Wrangler login', async () => {
    let requests = 0;
    const verify = signedFixtureR2(async () => { throw new Error('Unexpected valid signature'); });
    const read = createBlobReader({ ...options, fetch: (url, init) => {
      requests += 1;
      return verify(url, init);
    } }, { ...key, secretAccessKey: 'incorrect-fixture-key' });
    await expect(read('project/object')).rejects.toThrow('myco server storage-key --target cloudflare');
    expect(requests).toBe(1);
  });

  it('reports clock skew on a refused read without asking to replace the key', async () => {
    const read = reader(async () => new Response('<Error><Code>RequestTimeTooSkewed</Code></Error>', { status: 403 }));
    const failure = await read('project/object').catch((error: unknown) => error);
    expect(String(failure)).toContain('Check this machine’s clock');
    expect(String(failure)).not.toContain('replace it');
    expect(transientReadFailure(failure)).toBe(false);
  });

  it('retries a dropped connection and aborts a stalled response body', async () => {
    let requests = 0;
    let signal: AbortSignal | undefined;
    const read = reader(async (_url, init) => {
      if (++requests === 1) throw Object.assign(new Error('Dropped connection'), { code: 'ECONNRESET' });
      signal = init.signal!;
      return new Response(new ReadableStream());
    });
    const start = performance.now();
    await expect(new Response(await read('project/stalled')).text()).rejects.toThrow('stalled');
    expect(performance.now() - start).toBeLessThan(1000);
    expect(signal?.aborted).toBe(true);
    expect(requests).toBe(2);
  });
});

describe('object reads on loopback', () => {
  let server: ReturnType<typeof Bun.serve>;
  let redirected = false;
  beforeAll(() => {
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      if (new URL(request.url).pathname === '/destination') redirected = true;
      return new Response(null, { status: 302, headers: { location: '/destination' } });
    } });
  });
  afterAll(() => server.stop(true));
  const fetchLocal: CloudflareFetch = (url, init) => fetch(new URL(new URL(url).pathname, server.url), init);

  it('refuses a redirect without visiting its destination', async () => {
    const read = createBlobReader({ ...options, fetch: signedFixtureR2(fetchLocal) }, { ...options, ...R2_FIXTURE_KEY });
    await expect(read('project/redirect')).rejects.toThrow(/redirect/i);
    expect(redirected).toBe(false);
  });
});

it('shares one operator login across object streams, pins the API origin and disables credential logging', async () => {
  let authentications = 0;
  const runner: CommandRunner = { async run(command, args, runOptions) {
    authentications += 1;
    expect(command).toBe('npx');
    expect(args).toEqual(['--no-install', 'wrangler', 'auth', 'token', '--json']);
    expect(runOptions?.cwd).toBe('/operator');
    expect(runOptions?.env).toMatchObject({ CLOUDFLARE_ACCOUNT_ID: options.accountId, WRANGLER_WRITE_LOGS: 'false', WRANGLER_LOG: 'log', WRANGLER_LOG_SANITIZE: 'true' });
    return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture-token' }), stderr: '' };
  } };
  const urls: string[] = [];
  let time = 0;
  const starts: number[] = [];
  const networkRetry = { now: () => time, sleep: async (ms: number) => { time += ms; } };
  const read = cloudflareBlobReader({ ...options, runner, networkRetry, fetch: async (input, init) => {
    starts.push(time);
    urls.push(String(input));
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // R2 honours this and sends the stored bytes, so no decode stands between the connection and the digest check.
    expect(new Headers(init?.headers).get('accept-encoding')).toBe('identity');
    return new Response(new Uint8Array([0, 127, 255]));
  } });
  const bodies = await Promise.all(['project/a', 'project/b', 'project/key?#'].map(async (key) => new Uint8Array(await new Response(await read(key)).arrayBuffer())));
  expect(authentications).toBe(1);
  expect(starts).toEqual([0, BACKUP_GET_SPACING_MS, 2 * BACKUP_GET_SPACING_MS]);
  expect(bodies).toEqual(Array.from({ length: 3 }, () => new Uint8Array([0, 127, 255])));
  expect(urls.at(-1)).toBe('https://api.cloudflare.com/client/v4/accounts/fixture-account/r2/buckets/fixture-bucket/objects/project/key%3F%23');
});

it('refreshes a rejected login once and keeps an authentication failure explicit without echoing secrets', async () => {
  let authentications = 0;
  let requests = 0;
  const read = cloudflareBlobReader({ ...options, runner: { async run() {
    authentications += 1;
    return { code: 0, stdout: JSON.stringify({ type: 'api_token', token: `fixture-private-${authentications}` }), stderr: '' };
  } }, fetch: async () => {
    requests += 1;
    return new Response('fixture-private-response', { status: 403 });
  } });
  let message = '';
  try { await read('project/key'); } catch (error) { message = String(error); }
  expect(message).toContain('HTTP 403');
  expect(message).not.toContain('fixture-private');
  expect({ authentications, requests }).toEqual({ authentications: 2, requests: 2 });
});

it('ends a retry whose paced turn falls past its connection deadline', async () => {
  let time = 0;
  const starts: string[] = [];
  const read = createBlobReader({ ...options, login: {
    current: async () => new Headers(), headers: async () => new Headers(), refused: () => {},
  }, networkRetry: { now: () => time, sleep: async ms => {
    if (ms <= BACKUP_GET_SPACING_MS) { time += ms; return; }
    time = OPERATOR_NETWORK_RETRY_BUDGET_MS - BACKUP_GET_SPACING_MS / 2;
    await (await read('fixture/healthy')).cancel();
  } }, fetch: async url => {
    const key = url.split('/').at(-1)!;
    starts.push(key);
    if (key === 'broken') throw Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' });
    return new Response('healthy');
  } });
  await expect(read('fixture/broken')).rejects.toThrow(/^Cloudflare network unreachable after \d+ minutes for object fixture\/broken; no response headers: fixture reset$/);
  expect(starts).toEqual(['broken', 'healthy']);
});

describe('hosted backup rate limits', () => {
  const login = { current: async () => new Headers(), headers: async () => new Headers(), refused: () => {} };
  const textOf = async (body: Promise<ReadableStream>) => new Response(await body).text();

  it('coalesces overlapping 429s even with Retry-After zero and resumes waiting reads in order', async () => {
    let time = 0;
    const starts: [string, number][] = [];
    const reports: string[] = [];
    const firstPairStarted = Promise.withResolvers<void>();
    const firstPairReplies = Promise.withResolvers<void>();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = createBlobReader({ ...options, login, report: line => reports.push(line),
      networkRetry: { now: () => time, sleep: async ms => {
        if (starts.length === 2) { paused.resolve(); await resume.promise; }
        time += ms;
      } }, fetch: async url => {
        const key = url.split('/').at(-1)!;
        starts.push([key, time]);
        if (starts.length > 2) return new Response(key);
        if (starts.length === 2) firstPairStarted.resolve();
        await firstPairReplies.promise;
        return new Response(null, { status: 429, headers: { 'retry-after': '0' } });
      },
    });
    const first = [textOf(read('fixture/a')), textOf(read('fixture/b'))];
    await firstPairStarted.promise;
    firstPairReplies.resolve();
    await paused.promise;
    const waiting = [textOf(read('fixture/c')), textOf(read('fixture/d'))];
    expect(starts).toEqual([['a', 0], ['b', BACKUP_GET_SPACING_MS]]);
    resume.resolve();
    expect(await Promise.all([...first, ...waiting])).toEqual(['a', 'b', 'c', 'd']);
    const until = 2 * BACKUP_GET_SPACING_MS;
    expect(starts.slice(2)).toEqual(['a', 'b', 'c', 'd'].map((key, index) => [key, until + index * BACKUP_GET_SPACING_MS]));
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(new Date(until).toISOString());
  });

  it('honors Retry-After and the five-minute fallback, resets on success, and bounds pauses', async () => {
    const retrySeconds = 17;
    let time = 0;
    let requests = 0;
    const reports: string[] = [];
    const read = createBlobReader({ ...options, login, report: line => reports.push(line),
      networkRetry: { now: () => time, sleep: async ms => { time += ms; } },
      fetch: async () => {
        if (++requests === BACKUP_RATE_LIMIT_MAX_PAUSES + 1) return new Response('read completed');
        const headers = requests === 1 ? { 'retry-after': String(retrySeconds) } : undefined;
        return new Response(null, { status: 429, headers });
      },
    });
    expect(await textOf(read('fixture/healthy'))).toBe('read completed');
    expect(time).toBe(retrySeconds * 1_000 + (BACKUP_RATE_LIMIT_MAX_PAUSES - 1) * BACKUP_RATE_LIMIT_PAUSE_MS);
    expect(reports[1]).toContain(new Date(retrySeconds * 1_000 + BACKUP_RATE_LIMIT_PAUSE_MS).toISOString());
    await expect(read('fixture/limited')).rejects.toThrow(/Cloudflare's rate limit persisted.*Resume the backup by running the same command/);
    expect(reports).toHaveLength(2 * BACKUP_RATE_LIMIT_MAX_PAUSES);
  });
});

it('uses a refreshed OAuth token for the resumed object request', async () => {
  let authentications = 0;
  const read = cloudflareBlobReader({ ...options, runner: { async run() {
    return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: `fixture-${++authentications}` }), stderr: '' };
  } }, fetch: async (_input, init) => new Headers(init?.headers).get('authorization') === 'Bearer fixture-1'
    ? new Response(null, { status: 401 }) : new Response('recovered') });
  expect(await new Response(await read('project/key')).text()).toBe('recovered');
  expect(authentications).toBe(2);
});

it('supports the operator API-key login without turning it into a bearer token', async () => {
  const read = cloudflareBlobReader({ ...options, runner: { async run() {
    return { code: 0, stdout: JSON.stringify({ type: 'api_key', key: 'fixture-key', email: 'fixture@example.invalid' }), stderr: '' };
  } }, fetch: async (_input, init) => {
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-auth-key')).toBe('fixture-key');
    expect(headers.get('x-auth-email')).toBe('fixture@example.invalid');
    return new Response('body');
  } });
  expect(await new Response(await read('project/key')).text()).toBe('body');
});

it('refuses malformed or failed credential responses before any object request without exposing their output', async () => {
  for (const result of [
    { code: 1, stdout: 'fixture-private-stdout', stderr: 'fixture-private-stderr' },
    { code: 0, stdout: JSON.stringify({ type: 'api_token', token: 'fixture-private\r\nvalue' }), stderr: '' },
  ]) {
    const read = cloudflareBlobReader({ ...options, runner: { run: async () => result }, fetch: async () => { throw new Error('unexpected fetch'); } });
    let message = '';
    try { await read('project/key'); } catch (error) { message = String(error); }
    expect(message).toContain('Wrangler');
    expect(message).not.toContain('fixture-private');
    expect(message).not.toContain('unexpected fetch');
  }
});

it('refuses path traversal before obtaining any credential', async () => {
  const read = cloudflareBlobReader({ ...options, runner: { async run() { throw new Error('unexpected credential read'); } } });
  await expect(read('../other-account')).rejects.toThrow('invalid segment');
  await expect(read('project/../key')).rejects.toThrow('invalid segment');
});

it('reopens the upload body after authentication refresh and shares the login with readback', async () => {
  let logins = 0;
  let opened = 0;
  let uploaded = '';
  const store = cloudflareObjectStore({ ...options, runner: { async run() {
    return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: `fixture-${++logins}` }), stderr: '' };
  } }, fetch: async (_url, init) => {
    expect(init.redirect).toBe('error');
    const headers = new Headers(init.headers);
    if (init.method === 'PUT') {
      expect(headers.get('content-length')).toBe('7');
      expect(headers.get('content-type')).toBe('application/octet-stream');
      uploaded = await new Response(init.body).text();
      if (headers.get('authorization') === 'Bearer fixture-1') return new Response(null, { status: 401 });
      return Response.json({ success: true });
    }
    return new Response(uploaded);
  } });
  await store.put('project/key', () => { opened++; return new Blob(['a\0value']); });
  expect(await new Response(await store.get('project/key')).text()).toBe('a\0value');
  expect({ logins, opened }).toEqual({ logins: 2, opened: 2 });
});

it('distinguishes an absent restore object from refusal and rejects unconfirmed writes', async () => {
  let status = 404;
  const store = cloudflareObjectStore({ ...options, runner: { async run() {
    return { code: 0, stdout: JSON.stringify({ type: 'api_token', token: 'fixture-only' }), stderr: '' };
  } }, fetch: async () => status === 200 ? Response.json({ success: false }) : new Response(null, { status }) });
  expect(await store.get('project/key')).toBeNull();
  status = 403;
  await expect(store.get('project/key')).rejects.toThrow('HTTP 403');
  await expect(store.put('project/key', () => new Blob())).rejects.toThrow('HTTP 403');
  status = 200;
  await expect(store.put('project/key', () => new Blob())).rejects.toThrow('did not confirm');
});

it('refuses oversized uploads and malformed acknowledgements without exposing response bodies', async () => {
  let requests = 0;
  const store = cloudflareObjectStore({ ...options, runner: { async run() {
    return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture' }), stderr: '' };
  } }, fetch: async () => { requests++; return new Response('synthetic-private-response'); } });
  const oversized = new Blob();
  Object.defineProperty(oversized, 'size', { value: 300_000_001 });
  await expect(store.put('project/key', () => oversized)).rejects.toThrow('300 MB');
  expect(requests).toBe(0);
  await expect(store.put('project/key', () => new Blob())).rejects.toThrow('did not confirm object write');
});

describe('the windows an object read waits in', () => {
  const login: CommandRunner = { async run() { return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture' }), stderr: '' }; } };
  const timeouts = { responseMs: 150, stallMs: 150 };
  const reader = (fetch: CloudflareFetch) => {
    let clock = 0;
    return cloudflareBlobReader({ ...options, runner: login, fetch, timeouts, report: () => {},
      networkRetry: { now: () => clock, sleep: async () => { clock += OPERATOR_NETWORK_RETRY_BUDGET_MS; } } });
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** A request that answers only by honouring its signal, as a connection that never responds does. */
  const unanswered: CloudflareFetch = (_url, init) => new Promise((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
  });
  const settled = async (read: Promise<unknown>) => read.then(() => null, (error: unknown) => error);

  /**
   * A body that sends one byte every `gapMs`, as a connection does: it errors with the request's abort reason the
   * moment the request is aborted, so a window that closes over a live transfer ends it here as it would on the wire.
   */
  const trickle = (chunks: number, gapMs: number): { fetch: CloudflareFetch; signal: () => AbortSignal | undefined } => {
    let signal: AbortSignal | undefined;
    return {
      signal: () => signal,
      fetch: async (_url, init) => {
        signal = init.signal ?? undefined;
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let index = 0; index < chunks; index += 1) {
              await sleep(gapMs);
              if (signal?.aborted) { controller.error(signal.reason); return; }
              controller.enqueue(new Uint8Array([index]));
            }
            controller.close();
          },
        }));
      },
    };
  };

  it('keeps a slow body going for as long as bytes keep arriving', async () => {
    const chunks = 8;
    const source = trickle(chunks, 70);
    const started = Date.now();
    const body = await reader(source.fetch)('project/slow');
    expect(new Uint8Array(await new Response(body).arrayBuffer())).toEqual(Uint8Array.from({ length: chunks }, (_, index) => index));
    // The whole transfer outlasted both windows several times over, and neither closed over it.
    expect(Date.now() - started).toBeGreaterThan(Math.max(timeouts.responseMs, timeouts.stallMs) * 3);
    expect(source.signal()?.aborted).toBe(false);
  });

  it('leaves no window running once a read has finished', async () => {
    // Windows are told apart from every other timer by their lengths, which nothing else in this read uses.
    const windows = { responseMs: 173, stallMs: 157 };
    const running = new Set<unknown>();
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    globalThis.setTimeout = ((handler: () => void, ms?: number, ...rest: unknown[]) => {
      const timer = set(() => { running.delete(timer); handler(); }, ms, ...rest);
      if (ms === windows.responseMs || ms === windows.stallMs) running.add(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => { running.delete(timer); clear(timer); }) as typeof clearTimeout;
    try {
      const source = trickle(4, 20);
      const body = await cloudflareBlobReader({ ...options, runner: login, fetch: source.fetch, timeouts: windows })('project/finished');
      expect(new Uint8Array(await new Response(body).arrayBuffer())).toEqual(new Uint8Array([0, 1, 2, 3]));
      expect(running.size).toBe(0);
    } finally {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
    }
  });

  it('does not count the time its reader spends away from the body', async () => {
    const body = (await reader(async () => new Response(new Uint8Array([1, 2, 3])))('project/idle')).getReader();
    await sleep(timeouts.stallMs * 2);
    expect((await body.read()).value).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('ends a body that stops sending, within one window, as a failure worth retrying', async () => {
    let signal: AbortSignal | undefined;
    const body = await reader(async (_url, init) => {
      signal = init.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array([1])); } }));
    })('project/stalled');
    const started = Date.now();
    const failure = await settled(new Response(body).arrayBuffer());
    expect(String(failure)).toContain('stalled: no bytes arrived for 0.15 s');
    expect(transientReadFailure(failure)).toBe(true);
    expect(Date.now() - started).toBeLessThan(timeouts.stallMs * 10);
    // The request itself is ended, so its connection is not held open.
    expect(signal?.aborted).toBe(true);
  }, 5_000);

  it('ends a request whose response never begins after its connection budget is exhausted', async () => {
    const started = Date.now();
    const failure = await settled(reader(unanswered)('project/silent'));
    expect(String(failure)).toContain('network unreachable after 15 minutes');
    expect(transientReadFailure(failure)).toBe(false);
    expect(Date.now() - started).toBeLessThan(timeouts.responseMs * 10);
  }, 5_000);

  it('classifies a server error as worth retrying, and an absent object or refused credential as final', async () => {
    const answering = (status: number) => settled(reader(async () => new Response(null, { status }))('project/key'));
    for (const status of [500, 502, 503]) expect(transientReadFailure(await answering(status))).toBe(true);
    for (const status of [404, 403, 400]) expect(transientReadFailure(await answering(status))).toBe(false);
  });
});

describe('the failures a read may try again', () => {
  const settled = async (read: Promise<unknown>) => read.then(() => null, (error: unknown) => error);

  it('tries again after a refused connection and an unresolvable name, as the runtime reports them', async () => {
    const refused = await settled(fetch('http://127.0.0.1:1/'));
    expect(refused).not.toBeNull();
    expect(transientReadFailure(refused)).toBe(true);
    const unresolved = await settled(fetch('http://myco-recovery-fixture.invalid/'));
    expect(unresolved).not.toBeNull();
    expect(transientReadFailure(unresolved)).toBe(true);
    // Exhausting the object reader's connection budget is terminal to the backup.
    const login: CommandRunner = { async run() { return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture' }), stderr: '' }; } };
    let clock = 0;
    const read = cloudflareBlobReader({ ...options, runner: login, fetch: (_url, init) => fetch('http://127.0.0.1:1/', init),
      networkRetry: { now: () => clock, sleep: async () => { clock += OPERATOR_NETWORK_RETRY_BUDGET_MS; } } });
    expect(transientReadFailure(await settled(read('project/key')))).toBe(false);
  });

  let state = 1837;
  const payload = new Uint8Array(64 * 1024).map(() => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state & 255;
  });
  const encodedBodies = [
    ['gzip', gzipSync(payload, { level: 0 })],
    ['deflate', deflateSync(payload, { level: 0 })],
    ['br', brotliCompressSync(payload, { params: { [constants.BROTLI_PARAM_QUALITY]: 0 } })],
    ['zstd', zstdCompressSync(payload)],
  ] as const;
  for (const [encoding, compressed] of encodedBodies) {
    it(`rejects a ${encoding} body cut inside its first data block even when the HTTP read completes`, async () => {
      const cut = compressed.subarray(0, 1024);
      const server = Bun.serve({ port: 0, fetch: () => new Response(cut,
        { headers: { 'content-encoding': encoding, 'content-length': String(cut.length) } }) });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-encoded-reader-'));
      const output = path.join(dir, 'd1.sql');
      const login = { current: async () => new Headers(), headers: async () => new Headers(), refused() {} };
      let reads = 0;
      try {
        const failure = await settled(exportD1({ accountId: 'fixture', databaseId: 'fixture', recordDir: dir,
          output, schema: 'fixture', tables: ['sessions'], login, pollMs: 0, sleep: async () => {},
          fetch: async (url, init) => {
            if (url.startsWith('https://api.cloudflare.com/')) return Response.json({ success: true,
              result: { status: 'complete', result: { signed_url: String(server.url) } } });
            reads++;
            return fetch(url, init);
          },
        }));
        expect(transientReadFailure(failure)).toBe(true);
        expect(String(failure)).toContain('could not be decoded whole');
        expect(reads).toBe(D1_EXPORT_DOWNLOAD_ATTEMPTS);
        expect(fs.existsSync(output)).toBe(false);
        expect(fs.existsSync(`${output}.part`)).toBe(false);
        expect(fs.existsSync(`${output}.part.decoded`)).toBe(false);
      } finally { await server.stop(true); fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }

  it('tries again after decoder failures carried by the runtime', () => {
    const zlib = (code: string) => new TypeError('terminated', { cause: Object.assign(new Error('unexpected end of file'), { code }) });
    expect(transientReadFailure(zlib('Z_BUF_ERROR'))).toBe(true);
    expect(transientReadFailure(zlib('Z_DATA_ERROR'))).toBe(true);
  });

  it('judges a failure by the cause it carries, as Node reports a lost socket', () => {
    const socket = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code }) });
    expect(transientReadFailure(socket('UND_ERR_SOCKET'))).toBe(true);
    expect(transientReadFailure(socket('ECONNRESET'))).toBe(true);
    expect(transientReadFailure(socket('ENOSPC'))).toBe(false);
    expect(transientReadFailure(new TypeError('fetch failed'))).toBe(false);
  });
});

describe('the provider command failures a read may try again', () => {
  const failed = (stdout: string, stderr = '') => new CommandFailed('npx', ['--no-install', 'wrangler', 'd1'], { code: 1, stdout, stderr });
  /** What `wrangler d1 execute --json` prints when the API refuses a request with `code`. */
  const apiError = (note: string) => failed(JSON.stringify({ error: { text: 'A request to the Cloudflare API (/accounts/a/d1/database/d/query) failed.', notes: [{ text: note }] } }));

  it('tries again after the failures Wrangler prints for a lost connection, a timeout, a server error or a transient API code', () => {
    for (const failure of [
      failed('Downloading SQL to /tmp/d1.sql\n', '✘ [ERROR] fetch failed\n'),
      failed('', '✘ [ERROR] getaddrinfo ENOTFOUND api.cloudflare.com\n'),
      failed('', '✘ [ERROR] There was an error while downloading from the presigned URL with status code: 503\n'),
      failed('', '✘ [ERROR] Received a malformed response from the API\n\n  GET /accounts/a/d1/database -> 502 Bad Gateway\n'),
      apiError('The given account is not valid or is not authorized to access this service [code: 7403]'),
      apiError('Internal error [code: 10001]'),
      apiError('D1_ERROR: Network connection lost.'),
      apiError('The API returned a "Retry-After" header'),
      new CommandTimedOut('npx', ['wrangler'], 60_000, 'ended'),
    ]) expect(transientReadFailure(failure)).toBe(true);
  });

  it('fails at once on an authentication error, a bad statement, or output that names no transient failure', () => {
    for (const failure of [
      apiError('Authentication error [code: 10000]'),
      apiError('near "SELEC": syntax error at offset 0 [code: 7500]'),
      failed('', '✘ [ERROR] Couldn\'t find a D1 DB with the name or binding \'myco-server\'\n'),
      // Only Wrangler's own failure line and its notes are judged, not the progress it printed before them.
      failed('Downloading SQL to /backups/after fetch failed [code: 10001]/d1.sql\n', '✘ [ERROR] ENOSPC: no space left on device, write\n'),
      failed('Uploading... {"code":10001}', 'Something broke'),
    ]) expect(transientReadFailure(failure)).toBe(false);
  });

  it('names the code a refusal of the account carries, whether it is retried or not', () => {
    expect(cloudflareErrorCodes(failed('Progress [code: 100328]', 'Something broke'))).toEqual([]);
    expect(refusedAccountCode(apiError('The given account is not valid or is not authorized to access this service [code: 7403]'))).toBe('7403');
    expect(refusedAccountCode(new Error('wrapped', { cause: apiError('Authentication error [code: 10000]') }))).toBe('10000');
    expect(refusedAccountCode(apiError('Internal error [code: 10001]'))).toBeNull();
    expect(refusedAccountCode(new CommandTimedOut('npx', ['wrangler'], 60_000, 'ended'))).toBeNull();
  });
});

describe('shared pre-header connection retries', () => {
  it('retries explicit network failures for GET and PUT and response timeouts for GET with fresh upload bodies', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      for (const error of [
        Object.assign(new Error('DNS failed'), { code: 'ENOTFOUND' }),
        Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
        new Error('Unable to connect'),
        ...(method === 'GET' ? [new DOMException('Cloudflare did not begin answering within 60 s', 'TimeoutError')] : []),
      ]) {
        let clock = 0;
        let requests = 0;
        let bodies = 0;
        const store = cloudflareObjectStore({ ...options,
          runner: { async run() { return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture' }), stderr: '' }; } },
          networkRetry: { now: () => clock, sleep: async (ms) => { clock += ms; }, random: () => 0.5 }, report: () => {},
          fetch: async (_url, init) => {
            requests++;
            if (clock < 10 * 60_000) throw error;
            if (method === 'PUT') expect(await new Response(init.body).text()).toBe('payload');
            return method === 'GET' ? new Response('payload') : Response.json({ success: true });
          },
        });
        if (method === 'GET') expect(await new Response(await store.get('project/key')).text()).toBe('payload');
        else {
          await store.put('project/key', () => { bodies++; return new Blob(['payload']); });
          expect(bodies).toBe(requests);
        }
        expect(requests).toBeGreaterThan(6);
        expect(clock).toBeGreaterThanOrEqual(10 * 60_000);
        expect(clock).toBeLessThan(OPERATOR_NETWORK_RETRY_BUDGET_MS);
      }
    }
  });

  it('does not extend an error body or a timeout after response headers', async () => {
    let pauses = 0;
    let requests = 0;
    const store = cloudflareObjectStore({ ...options,
      runner: { async run() { return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture' }), stderr: '' }; } },
      networkRetry: { sleep: async () => { pauses++; } },
      fetch: async (_url, init) => {
        requests++;
        return init.method === 'PUT' ? Response.json({ success: false, errors: ['Unable to connect'] })
          : new Response(new ReadableStream({ start(controller) { controller.error(new DOMException('body timed out', 'TimeoutError')); } }));
      },
    });
    await expect(new Response(await store.get('project/key')).text()).rejects.toThrow('body timed out');
    await expect(store.put('project/key', () => new Blob())).rejects.toThrow('did not confirm');
    expect(requests).toBe(2);
    expect(pauses).toBe(0);
  });
});


describe('object retry review contracts', () => {
  const runner: CommandRunner = { async run() {
    return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture' }), stderr: '' };
  } };
  function clock() {
    let at = 0;
    const pauses: number[] = [];
    return { retry: { now: () => at, sleep: async (ms: number) => { pauses.push(ms); at += ms; }, random: () => 0.5 },
      advance: (ms: number) => { at += ms; }, get at() { return at; }, pauses };
  }

  it('fails a slowly consumed PUT at its upload window after one attempt without network retries', async () => {
    const time = clock();
    const uploadWindow = 124_000;
    let requests = 0;
    let fireWindow: (() => void) | undefined;
    const set = globalThis.setTimeout;
    const timer = set(() => {}, 0);
    clearTimeout(timer);
    const schedule = Object.assign((handler: Parameters<typeof set>[0], ms?: number, ...args: unknown[]) => {
      if (ms !== uploadWindow || typeof handler !== 'function') return set(handler, ms, ...args);
      fireWindow = () => handler(...args);
      return timer;
    }, set);
    const window = spyOn(globalThis, 'setTimeout').mockImplementation(schedule);
    try {
      const store = cloudflareObjectStore({ ...options, runner, networkRetry: time.retry, report: () => {},
        fetch: async (_url, init) => {
          requests++;
          if (!(init.body instanceof Blob)) throw new Error('expected an upload Blob');
          const body = init.body.stream().getReader();
          expect((await body.read()).value!.byteLength).toBeGreaterThan(0);
          time.advance(60_000);
          expect((await body.read()).value!.byteLength).toBeGreaterThan(0);
          time.advance(uploadWindow - 60_000 + 1);
          fireWindow!();
          await body.cancel();
          expect(init.signal!.aborted).toBe(true);
          throw init.signal!.reason;
        },
      });
      const failure = await store.put('project/slow-upload', () => new Blob([new Uint8Array(256 * 1024)]))
        .then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(DOMException);
      expect(String(failure)).toContain('within 124 s');
      expect(String(failure)).not.toContain('network unreachable');
      expect(requests).toBe(1);
      expect(time.pauses).toEqual([]);
    } finally { window.mockRestore(); }
  });

  it('gives direct uploads a window for their size and sixteen-way contention', async () => {
    const time = clock();
    const delays: number[] = [];
    const set = globalThis.setTimeout;
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign(
      (handler: Parameters<typeof set>[0], ms?: number, ...args: unknown[]) => {
        delays.push(ms!);
        return set(handler, ms, ...args);
      }, set,
    ));
    const largeBytes = 64 * 1024 * 1024;
    const store = createObjectStore({ ...options, networkRetry: time.retry, fetch: async (_url, init) => {
      if (new Headers(init.headers).get('content-length') === String(largeBytes)) time.advance(121_000);
      expect(init.signal?.aborted).toBe(false);
      return new Response();
    } }, { storageKey: { ...options, ...R2_FIXTURE_KEY } });
    try {
      for (const bytes of [1, largeBytes]) {
        const body = Object.defineProperty(new Blob(), 'size', { value: bytes });
        await store.put(`project/object-${bytes}`, () => body, { sha256: 'a'.repeat(64), scope: {} });
      }
      expect(delays).toEqual([120_001, 120_001, 4_216_000, 4_095_000]);
    } finally { timer.mockRestore(); }
  });

  it('rejects TLS and redirect errors immediately for GET and PUT without sleeping', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      for (const error of [
        new TypeError('fetch failed', { cause: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) }),
        new TypeError('unexpected redirect'),
      ]) {
        const time = clock();
        let requests = 0;
        const store = cloudflareObjectStore({ ...options, runner, networkRetry: time.retry, report: () => {},
          fetch: async () => { requests++; throw error; },
        });
        const call = method === 'GET' ? store.get('project/tls') : store.put('project/tls', () => new Blob());
        expect(await call.then(() => null, (failure: unknown) => failure)).toBe(error);
        expect(requests).toBe(1);
        expect(time.pauses).toEqual([]);
      }
    }
  });

  it('keeps the object deadline through a credential refresh after recovery at fourteen minutes', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      const time = clock();
      let refreshed = false;
      let logins = 0;
      const store = cloudflareObjectStore({ ...options,
        runner: { async run(...args) { logins++; return runner.run(...args); } },
        networkRetry: time.retry, report: () => {}, fetch: async () => {
          if (time.at >= 14 * 60_000 && !refreshed) { refreshed = true; return new Response(null, { status: 401 }); }
          throw Object.assign(new Error('DNS still unavailable after refresh'), { code: 'EAI_AGAIN' });
        },
      });
      const call = method === 'GET' ? store.get('project/refresh') : store.put('project/refresh', () => new Blob());
      await expect(call).rejects.toThrow('network unreachable after 15 minutes');
      expect(refreshed).toBe(true);
      expect(logins).toBe(2);
      expect(time.at).toBe(OPERATOR_NETWORK_RETRY_BUDGET_MS);
    }
  });

  it('names the object key and the nested connection cause when its budget expires', async () => {
    const time = clock();
    const store = cloudflareObjectStore({ ...options, runner, networkRetry: time.retry, report: () => {}, fetch: async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('DNS fixture unavailable'), { code: 'ENOTFOUND' }) });
    } });
    const failure = await store.get('project/diagnostic-object').then(() => '', (error: unknown) => String(error));
    expect(failure).toContain('network unreachable after 15 minutes');
    expect(failure).toContain('project/diagnostic-object');
    expect(failure).toContain('fetch failed');
    expect(failure).toContain('DNS fixture unavailable');
  });
});
