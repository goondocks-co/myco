import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProgram } from '@myco/utils/find-program.js';

const room = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-find-program-')), first = path.join(room, 'first'), second = path.join(room, 'second');
afterAll(() => fs.rmSync(room, { recursive: true, force: true }));
const put = (file: string, mode = 0o755): string => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '', { mode }); return file; };

it.skipIf(process.platform === 'win32')('answers the first program that can run, past a folder and a file that cannot', () => {
  put(path.join(first, 'agent'), 0o644);
  fs.mkdirSync(path.join(first, 'tool'));
  const find = (name: string) => findProgram(name, { PATH: `${first}:${path.join(room, 'missing')}:${second}` }, 'linux');
  expect([find('agent'), find('tool')]).toEqual([null, null]);
  expect([put(path.join(second, 'agent')), put(path.join(second, 'tool'))]).toEqual([find('agent')!, find('tool')!]);
});

it('finds a Windows program by the extensions it runs, before a file with the bare name', () => {
  const find = (name: string) => findProgram(name, { Path: `"${first}";${second}`, PATHEXT: '.exe;.cmd' }, 'win32');
  const bare = put(path.join(first, 'cli'));
  expect(find('cli')).toBe(bare);
  const command = put(path.join(first, 'cli.cmd'));
  expect([find('cli'), find('cli.cmd'), find('absent')]).toEqual([command, command, null]);
});
