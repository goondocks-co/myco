/**
 * Cloudflare Deployment operations, asserted by the argv they produce.
 *
 * The account hazard is not hypothetical. Running the #908 prototype against a
 * login that reaches two accounts, `wrangler containers list` refused outright
 * in non-interactive mode — and the vault records an earlier occasion where a
 * multi-account wrangler PARTIALLY provisioned before failing, leaving some
 * resources created and no record of which. A refused command is recoverable;
 * a half-provisioned account is not.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AccountNotSelected,
  cloudflareStatus,
  deployWorker,
  deploymentRecordPath,
  listAccounts,
  readDeploymentRecord,
  writeDeploymentRecord,
  ensureVectorIndex,
  ensureVectorIndexFilters,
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
  it('accepts the live API capitalization and leaves compatible resources unchanged', async () => {
    expect(await ensureVectorIndex({ ...base(), runner: vectorRunner() })).toEqual({ created: false });
    expect(calls.some((c) => c.args.some((arg) => arg.startsWith('create')))).toBe(false);
    expect(calls.every((c) => c.env?.CLOUDFLARE_ACCOUNT_ID === ACCOUNT)).toBe(true);
  });
  it('waits for acknowledged metadata filters to become visible before accepting a new index', async () => {
    expect(await ensureVectorIndex({ ...base(), runner: vectorRunner({ missing: true }) })).toEqual({ created: true });
    expect(calls.find((c) => c.args.includes('create'))?.args).toContain('--update-config=false');
    expect(calls.filter((c) => c.args.includes('create-metadata-index'))).toHaveLength(VECTOR_METADATA_FIELDS.length);
    expect(calls.filter((c) => c.args.includes('list-metadata-index'))).toHaveLength(2);
  });
  it('waits past the first minutes for filters, reporting, and stops at its bound with nothing lost', async () => {
    for (const readyAt of [20 * 60_000, Infinity]) {
      let now = 0;
      const reports: string[] = [];
      const runner: CommandRunner = { async run(_command, args) {
        const line = args.join(' ');
        if (line.includes('list-metadata-index')) return { code: 0, stdout: JSON.stringify(now >= readyAt ? metadata : []), stderr: '' };
        if (line.includes('vectorize get')) return { code: 0, stdout: JSON.stringify({ config: { dimensions: 1536, metric: 'cosine' } }), stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      } };
      const waited = ensureVectorIndexFilters({ ...base(), runner, report: (line) => reports.push(line), filterWait: { now: () => now, sleep: async (ms) => { now += ms; } } });
      if (readyAt === Infinity) {
        await expect(waited).rejects.toThrow('still preparing the memory search filters after 30 minutes. Nothing was lost: run the same command again to continue.');
      } else {
        await waited;
        expect(now).toBeLessThan(readyAt + 30_001);
      }
      expect(reports[0]).toContain('up to 30 minutes');
      expect(reports.some((line) => line.startsWith('Cloudflare is still preparing'))).toBe(true);
    }
  });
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

  it('lists the accounts a login can reach, so a caller can choose', async () => {
    const whoami = [
      '┌───────────────────────────┬──────────────────────────────────┐',
      '│ Chris Kirby               │ b134c2135129c4800082e677fbffb286 │',
      '│ Collagen Advocacy Network │ 1f776044f26a8bbc73dc418bfafd4e0f │',
      '└───────────────────────────┴──────────────────────────────────┘',
    ].join('\n');

    const home = mkdtempSync(join(tmpdir(), 'myco-cf-accounts-'));
    expect(await listAccounts(runner({ stdout: whoami }), home)).toEqual([
      { name: 'Chris Kirby', id: 'b134c2135129c4800082e677fbffb286' },
      { name: 'Collagen Advocacy Network', id: '1f776044f26a8bbc73dc418bfafd4e0f' },
    ]);
    // GATE: this one runs before any record exists, and it runs where every
    // other command here does — the binary's own directory, holding no wrangler
    // configuration for wrangler to walk up into.
    expect(calls.every(c => c.cwd === dirname(deploymentRecordPath(home)))).toBe(true);
  });
});

describe('deploy', () => {
  it('reports the version and URL wrangler printed', async () => {
    const out = 'Deployed myco-server triggers\n  https://myco-server.example.workers.dev\nCurrent Version ID: 16a2423e-af96-4310-b61b-4e2b5fd1310b\n';
    const result = await deployWorker({ ...base(), runner: runner({ stdout: out }) });

    expect(result.versionId).toBe('16a2423e-af96-4310-b61b-4e2b5fd1310b');
    expect(result.url).toBe('https://myco-server.example.workers.dev');
  });

  it('supports a dry run that creates nothing', async () => {
    await deployWorker({ ...base(), runner: runner(), dryRun: true });
    expect(calls[0]!.args).toContain('--dry-run');
  });

  it('names no container rollout: a deploy replaces nothing that holds a run', async () => {
    await deployWorker({ ...base(), runner: runner() });
    expect(calls[0]!.args.filter((arg) => arg.includes('containers'))).toEqual([]);
  });


});

describe('status', () => {
  it('reports not-deployed when wrangler finds nothing', async () => {
    const status = await cloudflareStatus({ ...base(), runner: runner({ code: 1, stderr: 'Worker not found [code: 10007]' }), workerName: 'myco-server' });
    expect(status.deployed).toBe(false);
  });

  it('answers the NEWEST version from a list wrangler prints oldest-first, in either version-line shape', async () => {
    const out = [
      'Created: 2026-08-29T21:26:44Z',
      'Version(s):  (100%) 09a60d39-9de2-4dd0-a202-a1bd5766ec6b',
      'Created: 2026-08-31T18:00:00Z',
      'Version(s):  (100%) 53a749a3-5798-4392-9d4a-c06965686038',
    ].join('\n');
    const status = await cloudflareStatus({ ...base(), runner: runner({ stdout: out }), workerName: 'myco-server' });
    expect(status.versionId).toBe('53a749a3-5798-4392-9d4a-c06965686038');

    const legacy = await cloudflareStatus({ ...base(), runner: runner({ stdout: 'Version ID: 16a2423e-af96-4310-b61b-4e2b5fd1310b' }), workerName: 'myco-server' });
    expect(legacy.versionId).toBe('16a2423e-af96-4310-b61b-4e2b5fd1310b');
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

  it('reports nothing when no Deployment has been recorded', () => {
    expect(readDeploymentRecord(mkdtempSync(join(tmpdir(), 'myco-cf-empty-')))).toBeNull();
  });
});
