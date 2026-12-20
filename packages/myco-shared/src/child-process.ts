/**
 * Starting another program. Everything Myco runs starts its programs through these, never through
 * `node:child_process` itself (the linter refuses that import), because on Windows a console program started by a
 * process that has no console gets a new one, in a window the person sees. A process that has no console, or cannot
 * tell, asks for none; one that has a console shares it, which saves starting a console host for every program.
 *
 * A program handed this process's own streams (`stdio: 'inherit'`) is the one case Windows does not hide.
 */
import * as child from 'node:child_process';
import { createRequire } from 'node:module';

export type { ChildProcess, SpawnOptions, SpawnSyncReturns } from 'node:child_process';

let hide: boolean | undefined;

/** Whether a start from this process must ask for no window. A process keeps the console it began with, or none. */
function hideWindow(): boolean {
  if (hide !== undefined) return hide;
  if (process.platform !== 'win32') return hide = false;
  try {
    const { dlopen, ptr } = createRequire(import.meta.url)('bun:ffi');
    const { symbols } = dlopen('kernel32.dll', { GetConsoleProcessList: { args: ['ptr', 'u32'], returns: 'u32' } });
    // Held in a local across the call: Windows writes into it.
    const processes = new Uint32Array(1);
    return hide = symbols.GetConsoleProcessList(ptr(processes), 1) === 0;
  } catch {
    return hide = true;
  }
}

/** The same call with the window decided: the options follow the program and its optional list of arguments. */
function windowless<N extends 'spawn' | 'spawnSync' | 'execFile' | 'execFileSync'>(name: N): typeof child[N] {
  return ((program: string, ...rest: unknown[]) => {
    const at = Array.isArray(rest[0]) || (rest[0] == null && rest.length > 1) ? 1 : 0;
    const given = typeof rest[at] === 'function' ? undefined : rest[at] as child.SpawnOptions | null | undefined;
    rest.splice(at, typeof rest[at] === 'function' ? 0 : 1, { ...given, windowsHide: given?.windowsHide || hideWindow() });
    return (child[name] as unknown as (...args: unknown[]) => unknown)(program, ...rest);
  }) as unknown as typeof child[N];
}

export const spawn = windowless('spawn');
export const spawnSync = windowless('spawnSync');
export const execFile = windowless('execFile');
export const execFileSync = windowless('execFileSync');
