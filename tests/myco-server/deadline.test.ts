import { expect, it } from 'bun:test';
import { join } from 'node:path';
import { answeredWithin, withDeadline } from '@myco-server-worker/core/deadline.js';

const outlasting = (signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });

it('ends work that outlasts its deadline', async () => {
  await expect(withDeadline(5, outlasting)).rejects.toMatchObject({ name: 'TimeoutError' });
  expect(await answeredWithin(new Promise(() => {}), 5, () => 'late')).toBe('late');
  expect(await answeredWithin(Promise.resolve('in time'), 60_000, () => 'late')).toBe('in time');
});

it('leaves no timer behind work that ended', async () => {
  const module = join(import.meta.dir, '../../packages/myco-server/src/core/deadline.ts');
  const child = Bun.spawn([process.execPath, '-e', `import { answeredWithin, withDeadline } from ${JSON.stringify(module)};
    await withDeadline(60_000, async () => {}); await withDeadline(60_000, () => Promise.reject(new Error())).catch(() => {});
    await answeredWithin(Promise.resolve(), 60_000, () => {});`], { timeout: 10_000 });
  expect(await child.exited).toBe(0);
});
