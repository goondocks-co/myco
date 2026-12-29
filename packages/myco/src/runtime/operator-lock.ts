import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sleep } from '@myco/utils/sleep.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { resolveMycoHome } from '../paths/home.js';

export class OperatorBusy extends Error {}

const owners = new AsyncLocalStorage<{ path: string; active: boolean }>();

/** How long a person's command waits for another one on this machine, such as its own look for a release. */
export const PERSON_WAITS_MS = 15 * 60_000;

/** `withOperatorLock` for a command a person runs: it waits its turn, and says so. */
export async function awaitOperatorLock<T>(mycoHome: string | undefined, target: 'local' | 'cloudflare', operation: () => Promise<T>,
  { limitMs = PERSON_WAITS_MS, everyMs = 500, say = console.log }: { limitMs?: number; everyMs?: number; say?: (line: string) => void } = {}): Promise<T> {
  const until = performance.now() + limitMs;
  for (let said = false; ; said = true) {
    let began = false;
    try { return await withOperatorLock(mycoHome, target, () => { began = true; return operation(); }); }
    catch (error) {
      if (began || !(error instanceof OperatorBusy) || performance.now() >= until) throw error;
    }
    if (!said) say('Myco is already at work on this server from this machine, such as looking for a new release. This goes on when that ends.');
    await sleep(everyMs);
  }
}

export function withOperatorLock<T>(mycoHome: string | undefined, target: 'local' | 'cloudflare', operation: () => Promise<T>): Promise<T>;
export function withOperatorLock<T>(mycoHome: string | undefined, target: 'local' | 'cloudflare', operation: () => T): T;
export function withOperatorLock<T>(mycoHome: string | undefined, target: 'local' | 'cloudflare', operation: () => T | Promise<T>): T | Promise<T> {
  const parent = path.join(mycoHome ?? resolveMycoHome(), 'server');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const lockPath = path.join(fs.realpathSync(parent), target === 'local' ? 'local-operator.lock' : 'cloudflare.lock');
  const current = owners.getStore();
  if (current?.active && current.path === lockPath) return operation();
  const entry = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (entry !== undefined && !entry.isFile()) throw new Error(`${target} operator lock must be a regular file`);
  const held = LifecycleLock.acquire(lockPath, { command: `myco server ${target} operation` });
  if (!held.acquired) throw new OperatorBusy(`${target} Deployment is in use by another operator command`);
  const owner = { path: lockPath, active: true };
  const release = () => { owner.active = false; held.lock.release(); };
  try {
    const result = owners.run(owner, operation);
    if (result instanceof Promise) return result.finally(release);
    release();
    return result;
  } catch (error) { release(); throw error; }
}
