import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageCloudflareDeploy, WORKER_ENTRY } from '@myco/server/cloudflare-stage.js';
import type { DeploymentRecord } from '@myco/server/cloudflare.js';

const record = (over: Partial<DeploymentRecord> = {}): DeploymentRecord => ({
  accountId: 'a'.repeat(32),
  workerName: 'myco-server',
  databaseName: 'myco-server',
  bucketName: 'myco-server-blobs',
  versionId: null,
  deployedAt: '2026-09-08T00:00:00Z',
  databaseId: '11111111-2222-4333-8444-555555555555',
  ...over,
});

const home = (): string => mkdtempSync(join(tmpdir(), 'myco-cf-stage-'));

describe('the staged deploy directory', () => {

  it('GATE: a re-stage carries nothing over from the version before it', () => {
    const root = home();
    const first = stageCloudflareDeploy(record(), root);
    const stale = join(first.dir, 'ui', 'dist', 'assets', 'from-the-last-version.js');
    mkdirSync(join(first.dir, 'ui', 'dist', 'assets'), { recursive: true });
    writeFileSync(stale, 'export const old = 1;');
    expect(existsSync(stale)).toBe(true);

    expect(() => stageCloudflareDeploy(record({ databaseId: undefined }), root)).toThrow(/databaseId/);
    expect(existsSync(stale)).toBe(true);

    // A stale asset is served exactly as confidently as a current one.
    stageCloudflareDeploy(record(), root);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(first.dir, WORKER_ENTRY))).toBe(true);
  });
});
