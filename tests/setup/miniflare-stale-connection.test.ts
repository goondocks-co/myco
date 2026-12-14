import { expect, test } from 'bun:test';
import http from 'node:http';
import { installLocalProxyConnections } from './miniflare-stale-connection.js';

const POOL_LIFETIME_MS = 10;
type Send = (body: string, op?: 'GET' | 'CALL') => Promise<string>;

/** Retires a connection after its response, injecting workerd's idle close on its next request. */
async function withProxy(run: (send: Send) => Promise<void>, options: { lifetimeMs?: number; dropWrite?: boolean } = {}) {
  const retired = new WeakSet<object>(), ports = new Set<number>();
  let value = 0;
  const server = http.createServer((request, response) => {
    ports.add(request.socket.remotePort!);
    if (retired.has(request.socket)) { request.socket.destroy(); return; }
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (body === 'write') value++;
      if (options.dropWrite && body === 'write') { request.socket.destroy(); return; }
      response.end(String(value), () => { if (body === 'park') retired.add(request.socket); });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/cdn-cgi/local/platform-proxy`;
  const restore = installLocalProxyConnections(options.lifetimeMs);
  try {
    await run(async (body, op = 'CALL') => (await require('undici').fetch(new Request(url, { method: 'POST', headers: { 'MF-Op': op }, body }))).text());
  } finally { restore(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  return { value, connections: ports.size };
}

test('async proxy reads and writes survive an idle connection close', () =>
  withProxy(async send => {
    await send('park');
    await Bun.sleep(POOL_LIFETIME_MS * 2);
    expect(await send('read')).toBe('0');
    await send('write');
    expect(await send('read')).toBe('1');
  }, { lifetimeMs: POOL_LIFETIME_MS }));

test('direct calls share a connection, pending results use a fresh one and lost writes are never replayed', async () => {
  const result = await withProxy(async send => {
    await send('read');
    await send('read', 'GET');
    await expect(send('write')).rejects.toThrow('The socket connection was closed unexpectedly');
  }, { dropWrite: true });
  expect(result).toEqual({ value: 1, connections: 2 });
});
