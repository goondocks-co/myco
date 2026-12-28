import { expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishTaskProof, readTaskProof, waitForTaskProof, type TaskSnapshot } from '../helpers/task-proof.js';
import { renameBusySync } from '../helpers/rename-busy.js';

const state = (state: string, lastRunTime = 'old', lastTaskResult = 0): TaskSnapshot => ({ state, lastRunTime, lastTaskResult });

it('bounds synchronous rename retries and retains the original lock error', () => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const original = Object.assign(new Error('proof held'), { code });
    let now = 0;
    let attempts = 0;
    expect(() => renameBusySync('a', 'b', {
      rename: () => { throw ++attempts === 1 ? original : Object.assign(new Error('still held'), { code }); },
      now: () => now, pause: () => { now += 5_000; },
    })).toThrow(original);
    expect(now).toBe(5_000);
    expect(attempts).toBe(2);
  }
  const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
  expect(() => renameBusySync('a', 'b', { rename: () => { throw missing; } })).toThrow(missing);
});

it('publishes a complete proof by rename and waits through an incomplete document', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-task-proof-'));
  const file = path.join(root, 'task-proof.json');
  const write = fs.writeFileSync;
  const spy = spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
    expect(target).not.toBe(file);
    write(target, '{', options);
    expect(fs.existsSync(file)).toBe(false);
    write(target, data, options);
  });
  try {
    publishTaskProof(file, { pid: 42 });
    expect(readTaskProof<{ pid: number }>(file)).toEqual({ pid: 42 });
    spy.mockRestore();
    fs.writeFileSync(file, '{');
    let polls = 0;
    expect(await waitForTaskProof(async () => state('Running', 'new', 267009), () => readTaskProof<{ pid: number }>(file), 'old', {
      pause: async () => { polls++; publishTaskProof(file, { pid: 43 }); },
    })).toEqual({ pid: 43 });
    expect(polls).toBe(1);
    expect(readTaskProof(path.join(root, 'absent'))).toBeUndefined();
  } finally { spy.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});
