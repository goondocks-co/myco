import { expect, it } from 'bun:test';
import { join } from 'node:path';
import { answeredWithin, withDeadline } from '@myco-server-worker/core/deadline.js';

const outlasting = (signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });

it('ends work that outlasts its deadline', async () => {
  await expect(withDeadline(5, outlasting)).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(await answeredWithin(new Promise(() => {}), 5, () => 'late')).toBe('late');
  expect(await answeredWithin(Promise.resolve('in time'), 60_000, () => 'late')).toBe('in time');
});

it('lets go of an answer whose body the work left unread', async () => {
  let left = false;
  using server = Bun.serve({ port: 0, fetch(request) {
    request.signal.addEventListener('abort', () => { left = true; });
    return new Response(new ReadableStream({ start(body) { body.enqueue(new Uint8Array(1)); } }), { status: 429 });
  } });
  expect(await withDeadline(60_000, async (signal) => (await fetch(server.url, { signal })).status)).toBe(429);
  for (let i = 0; i < 100 && !left; i++) await Bun.sleep(10);
  expect(left).toBe(true);
});

it('leaves no timer behind work that ended', async () => {
  const module = join(import.meta.dir, '../../packages/myco-server/src/core/deadline.ts');
  const child = Bun.spawn([process.execPath, '-e', `import { answeredWithin, withDeadline } from ${JSON.stringify(module)};
    await withDeadline(60_000, async () => {}); await withDeadline(60_000, () => Promise.reject(new Error())).catch(() => {});
    await answeredWithin(Promise.resolve(), 60_000, () => {});`], { timeout: 10_000 });
  expect(await child.exited).toBe(0);
});
