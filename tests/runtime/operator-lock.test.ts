import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import { awaitOperatorLock, OperatorBusy, withOperatorLock } from '@myco/runtime/operator-lock.js';
import { allocateOwnedFixture } from '../support/owned-fixtures.js';

const home = allocateOwnedFixture('operator-lock-');
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

it('a person’s command waits for this machine’s own work on the server, says so once, and gives up in the end', async () => {
  const own = Promise.withResolvers<string>();
  const first = withOperatorLock(home, 'cloudflare', () => own.promise);
  const said: string[] = [];
  const say = (line: string) => { said.push(line); };
  await expect(awaitOperatorLock(home, 'cloudflare', async () => 'ran', { limitMs: 20, everyMs: 5, say })).rejects.toBeInstanceOf(OperatorBusy);
  expect(said).toHaveLength(1);
  const waiting = awaitOperatorLock(home, 'cloudflare', async () => 'ran', { everyMs: 5, say });
  own.resolve('done');
  expect(await first).toBe('done');
  expect(await waiting).toBe('ran');
  // What the command itself refuses is passed on, never tried again.
  let tries = 0;
  await expect(awaitOperatorLock(home, 'cloudflare', async () => { tries += 1; throw new OperatorBusy('inside'); }, { say })).rejects.toThrow('inside');
  expect(tries).toBe(1);
});
