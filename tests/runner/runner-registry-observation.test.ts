import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishRunnerRecord, recordRunnerContact, withRunnerLock, RUNNER_RECORD_VERSION } from '@myco/runner/runner-registry.js';

const SERVER = 'https://runner.example';
const IDENTITY = { runnerId: 'runner-one', deploymentId: 'deployment-one' };
const OFFER = { offered: ['claude-code', 'codex'], withheld: ['opencode'] };
let home: string;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-runner-observation-'));
  await withRunnerLock(SERVER, lock => publishRunnerRecord(lock, {
    version: RUNNER_RECORD_VERSION, serverUrl: SERVER, deploymentId: IDENTITY.deploymentId,
    runnerId: IDENTITY.runnerId, name: 'mini', token: `mycorun_${'r'.repeat(43)}`,
  }), home);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it('rejects contact from another runner even when the offer is unchanged', async () => {
  await recordRunnerContact(SERVER, IDENTITY, 1_000, home, OFFER);
  await expect(recordRunnerContact(SERVER, { ...IDENTITY, runnerId: 'another-runner' }, 2_000, home, OFFER)).rejects.toThrow('contact names another runner');
});
