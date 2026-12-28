import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stopHomeDaemon } from '@myco/member/legacy-daemon-stop.js';
import { readDaemonState } from '@myco/member/legacy-daemon-state.js';
import { resolveServiceDaemonStatePath } from '@myco/paths/service.js';

describe('retained legacy daemon stop', () => {
  it('never requests shutdown without a readable home PID, even if a daemon answers its fallback port', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-legacy-stop-'));
    const statePath = resolveServiceDaemonStatePath(home);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    for (const state of [undefined, '{', JSON.stringify({ port: 45678 })]) {
      if (state === undefined) fs.rmSync(statePath, { force: true });
      else fs.writeFileSync(statePath, state);
      expect(readDaemonState(statePath)).toBeNull();
      const methods: string[] = [];
      const fetchFn = (async (_url, init) => {
        methods.push(init?.method ?? 'GET');
        return Response.json({ pid: 111 });
      }) as typeof fetch;
      expect(await stopHomeDaemon(home, fetchFn)).toBe('not-this-home');
      expect(methods).toEqual(['GET']);
    }
  });
});
