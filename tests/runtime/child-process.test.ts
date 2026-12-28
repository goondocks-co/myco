import { expect, it } from 'bun:test';
import { spawn as plainSpawn } from 'node:child_process';
import path from 'node:path';

const me = process.execPath;

it.skipIf(process.platform !== 'win32')('opens no console window for a program started by a process that has no console', async () => {
  const look = `console.log(require('bun:ffi').dlopen('kernel32.dll', { GetConsoleWindow: { returns: 'u64' } }).symbols.GetConsoleWindow() !== 0n)`;
  const module = path.resolve(import.meta.dir, '../../packages/myco-shared/src/child-process.ts');
  const script = `const c = require(${JSON.stringify(module)}), look = ${JSON.stringify(['-e', look])};
    const ours = c.spawnSync(process.execPath, look).stdout + c.execFileSync(process.execPath, look);
    console.log(ours + require('node:child_process').spawnSync(process.execPath, look).stdout);`;
  // Windows gives a detached child no console; the last line shows that a plain start from it does open a window.
  const child = plainSpawn(me, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  expect((await new Response(child.stdout as never).text()).trim().split(/\s+/)).toEqual(['false', 'false', 'true']);
}, 30_000);
