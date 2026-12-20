import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProgram, findProgramAsync } from '@myco/utils/find-program.js';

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
