import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnOwnedGroup } from '@myco/runner/process-group.js';

const room = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-find-program-'));
afterAll(() => fs.rmSync(room, { recursive: true, force: true }));

const npmFile = (name: string, script: string): string => {
  const file = path.join(room, name);
  fs.writeFileSync(file, `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\${script}" %*\r\n`);
  return file;
};

it.skipIf(process.platform !== 'win32')('stops the program an npm command file started, not only its script', async () => {
  const pid = path.join(room, 'pid');
  fs.writeFileSync(path.join(room, 'outer.js'), `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(child.pid)); setInterval(() => {}, 1000);`);
  const owned = spawnOwnedGroup(npmFile('outer.cmd', 'outer.js'), [], { stdio: 'ignore', env: process.env }, new AbortController().signal);
  while (!fs.existsSync(pid) || fs.readFileSync(pid, 'utf8') === '') await Bun.sleep(50);
  const inner = Number(fs.readFileSync(pid, 'utf8'));
  await owned.dispose();
  expect(() => process.kill(inner, 0)).toThrow();
});
