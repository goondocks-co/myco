import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnOwnedGroup } from '@myco/runner/process-group.js';
import { findProgram, findProgramAsync } from '@myco/utils/find-program.js';
import { startable } from '@myco/utils/startable.js';

const room = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-find-program-')), first = path.join(room, 'first'), second = path.join(room, 'second');
afterAll(() => fs.rmSync(room, { recursive: true, force: true }));
const put = (file: string, mode = 0o755): string => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '', { mode }); return file; };
const both = async (name: string, env: Record<string, string>) => {
  const found = findProgram(name, env);
  expect(await findProgramAsync(name, env, new AbortController().signal)).toBe(found);
  expect(await findProgramAsync(name, env, AbortSignal.abort())).toBeNull();
  return found;
};

it.skipIf(process.platform === 'win32')('answers the first program that can run, following a link before the folder above it', async () => {
  put(path.join(first, 'agent'), 0o644);
  fs.mkdirSync(path.join(first, 'tool'));
  const PATH = `${first}:${path.join(room, 'missing')}:${second}`;
  expect([await both('agent', { PATH }), await both('tool', { PATH })]).toEqual([null, null]);
  expect([put(path.join(second, 'agent')), put(path.join(second, 'tool'))]).toEqual([(await both('agent', { PATH }))!, (await both('tool', { PATH }))!]);
  put(path.join(room, 'far/bin/linked'));
  fs.symlinkSync(path.join(room, 'far/child'), path.join(room, 'jump'));
  fs.mkdirSync(path.join(room, 'far/child'));
  expect(await both('linked', { PATH: `${room}/jump/../bin` })).toBe(`${room}/jump/../bin/linked`);
});

it.skipIf(process.platform !== 'win32')('finds a Windows program by the extensions it runs, before a file with the bare name', async () => {
  const env = { Path: `"${first}";${second}`, PATHEXT: '.EXE;.CMD' };
  const bare = put(path.join(first, 'cli'));
  expect(await both('cli', env)).toBe(bare);
  const command = put(path.join(first, 'cli.cmd'));
  expect([(await both('cli', env))?.toLowerCase(), await both('cli.cmd', env), await both('absent', env)]).toEqual([command.toLowerCase(), command, null]);
});

const npmFile = (name: string, script: string): string => {
  const file = path.join(room, name);
  fs.writeFileSync(file, `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\${script}" %*\r\n`);
  return file;
};

it('starts the script or the program a command file names, and refuses one it cannot read', () => {
  const script = put(path.join(room, 'pkg/bin/agent')), program = put(path.join(room, 'pkg/bin/agent.exe'));
  const start = (file: string) => startable(file, ['a b', '%PATH%'], { PATH: '' }, true);
  expect(start(npmFile('script.cmd', 'pkg\\bin\\agent'))).toEqual({ command: 'node.exe', args: [script, 'a b', '%PATH%'] });
  expect(start(npmFile('program.CMD', 'pkg\\bin\\agent.exe'))).toEqual({ command: program, args: ['a b', '%PATH%'] });
  expect(start(program).command).toBe(program);
  expect(() => start(npmFile('gone.cmd', 'pkg\\bin\\absent.js'))).toThrow("Myco can't tell which program");
});

it.skipIf(process.platform !== 'win32')('stops the program an npm command file started, not only its script', async () => {
  const pid = path.join(room, 'pid');
  fs.writeFileSync(path.join(room, 'outer.js'), `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(child.pid)); setInterval(() => {}, 1000);`);
  const owned = spawnOwnedGroup(npmFile('outer.cmd', 'outer.js'), [], { stdio: 'ignore', env: process.env }, new AbortController().signal);
  while (!fs.existsSync(pid) || fs.readFileSync(pid, 'utf8') === '') await Bun.sleep(50);
  const inner = Number(fs.readFileSync(pid, 'utf8'));
  await owned.dispose();
  expect(() => process.kill(inner, 0)).toThrow();
});
