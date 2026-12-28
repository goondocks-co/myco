import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountNotSelected,
  deployWorker,
  readDeploymentRecord,
  writeDeploymentRecord,
  ensureVectorIndex,
} from '@myco/server/cloudflare.js';
import { VECTOR_METADATA_FIELDS } from '@myco/server/vector-config.js';
import type { CommandRunner, CommandResult } from '@myco/server/runner.js';

let calls: { command: string; args: string[]; env?: NodeJS.ProcessEnv; cwd?: string }[] = [];
const runner = (result: Partial<CommandResult> = {}): CommandRunner => ({
  async run(command, args, options) {
    if (command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
    calls.push({ command, args: [...args], env: options?.env, cwd: options?.cwd });
    return args.includes('--version') ? { code: 0, stdout: '4.124.0', stderr: '' } : { code: 0, stdout: '', stderr: '', ...result };
  },
});
beforeEach(() => { calls = []; });

const ACCOUNT = 'b134c2135129c4800082e677fbffb286';
const base = () => ({ accountId: ACCOUNT, configDir: '/fixture/cfg' });

describe('memory vector provisioning', () => {
  const metadata = VECTOR_METADATA_FIELDS.map((propertyName) => ({ propertyName, indexType: propertyName === 'created_at' ? 'Number' : 'String' }));
  const vectorRunner = (options: { missing?: boolean; wrongDimension?: boolean } = {}): CommandRunner => {
    let metadataReads = 0;
    return { async run(command, args, opts) {
      calls.push({ command, args: [...args], env: opts?.env });
      const line = args.join(' ');
      let stdout = '';
      if (line.includes('list-metadata-index')) stdout = JSON.stringify(options.missing && metadataReads++ === 0 ? [] : metadata);
      else if (line.includes('vectorize list')) stdout = JSON.stringify(options.missing ? [] : [{ name: 'myco-server-memory' }]);
      else if (line.includes('vectorize get')) stdout = JSON.stringify({ config: { dimensions: options.wrongDimension ? 1024 : 1536, metric: 'cosine' } });
      else if (line.includes('create-metadata-index') && args.includes('type')) return { code: 1, stdout: '', stderr: 'metadata index already exists for this name [code: 40004]' };
      return { code: 0, stdout, stderr: '' };
    } };
  };
  it('refuses an incompatible index without changing it', async () => {
    await expect(ensureVectorIndex({ ...base(), runner: vectorRunner({ wrongDimension: true }) })).rejects.toThrow('incompatible dimensions');
    expect(calls.some((c) => c.args.some((arg) => arg.startsWith('create')))).toBe(false);
  });
  it('refuses an existing index when recovery requires a new resource', async () => {
    await expect(ensureVectorIndex({ ...base(), runner: vectorRunner(), requireNew: true })).rejects.toThrow('refusing to adopt');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toContain('list');
  });
});

describe('account selection', () => {
  it('GATE: refuses to run with no account named', async () => {
    // Wrangler picks nothing when several accounts are reachable; this refuses
    // before a command can create anything in the wrong one.
    await expect(deployWorker({ accountId: '', configDir: '/fixture/cfg', runner: runner() }))
      .rejects.toThrow(AccountNotSelected);
  });

  it('pins the account on every invocation rather than exporting it once', async () => {
    await deployWorker({ ...base(), runner: runner() });
    for (const call of calls) {
      expect(call.env?.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT);
    }
  });
});

describe('deployment record', () => {
  it('round-trips metadata that holds no credential', () => {
    const home = mkdtempSync(join(tmpdir(), 'myco-cf-home-'));
    const record = {
      accountId: ACCOUNT,
      workerName: 'myco-server',
      databaseName: 'myco-server',
      bucketName: 'myco-server-blobs',
      versionId: 'abc',
      deployedAt: '2026-08-27T00:00:00.000Z',
    };
    writeDeploymentRecord(record, home);

    expect(readDeploymentRecord(home)).toEqual(record);
    // Names and ids are not credentials; the token reaching them lives in the
    // operator's own wrangler login.
    expect(JSON.stringify(record)).not.toMatch(/token|secret|key/i);
  });
});
