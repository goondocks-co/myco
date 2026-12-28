import { R2_FIXTURE_KEY, signedFixtureR2 } from './helpers/r2.js';
import { signS3Request } from '@myco/server/s3-signing.js';
import { withWranglerPrerequisites } from './helpers/wrangler.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { cloudflareBlobReader as createBlobReader, cloudflareObjectStore as createObjectStore, type CloudflareFetch, OPERATOR_NETWORK_RETRY_BUDGET_MS } from '@myco/server/cloudflare.js';
const cloudflareBlobReader = (options: Parameters<typeof createBlobReader>[0]) => createBlobReader({ ...options, ...(options.runner ? { runner: withWranglerPrerequisites(options.runner) } : {}) });
const cloudflareObjectStore = (options: Parameters<typeof createObjectStore>[0]) => createObjectStore({ ...options, ...(options.runner ? { runner: withWranglerPrerequisites(options.runner) } : {}) });
import { transientReadFailure } from '@myco/server/object-read.js';
import { type CommandRunner } from '@myco/server/runner.js';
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
  const settled = async (read: Promise<unknown>) => read.then(() => null, (error: unknown) => error);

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
});
