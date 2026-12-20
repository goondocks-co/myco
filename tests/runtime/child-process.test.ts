/** The one way Myco starts a program: every call shape reaches Node's, and on Windows a process without a console opens no window. */
import { expect, it } from 'bun:test';
import { spawn as plainSpawn } from 'node:child_process';
import path from 'node:path';
import { execFile, execFileSync, spawn, spawnSync } from '@goondocks/myco-shared/child-process';

const me = process.execPath, text = { encoding: 'utf8' as const };

it('passes the program, its arguments, options and callback on in every shape they are given', async () => {
  const say = ['-e', 'console.log(process.env.SAID ?? "none")'], env = { ...process.env, SAID: 'given' };
  expect(spawnSync(me, say).stdout.toString().trim()).toBe('none');
  expect(spawnSync(me, say, { ...text, env }).stdout.trim()).toBe('given');
  expect(execFileSync(me, say, { ...text, env }).trim()).toBe('given');
  expect(spawnSync(me, { ...text, input: '' }).status).toBe(0);
  expect(typeof spawnSync(me, undefined, text).stdout).toBe('string');
  expect(await new Promise(done => execFile(me, say, (_error, stdout) => done(stdout.trim())))).toBe('none');
  expect(await new Promise(done => execFile(me, say, null, (_error, stdout) => done(String(stdout).trim())))).toBe('none');
  expect(await new Promise(done => execFile(me, say, { env }, (_error, stdout) => done(String(stdout).trim())))).toBe('given');
  expect(await new Promise(done => spawn(me, ['-e', 'process.exit(7)']).on('close', done))).toBe(7);
});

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
