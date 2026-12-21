import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { resolveMycoHome } from '../paths/home.js';

export class OperatorBusy extends Error {}

const owners = new AsyncLocalStorage<{ path: string; active: boolean }>();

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
