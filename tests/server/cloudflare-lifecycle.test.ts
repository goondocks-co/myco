import { cloudflareWrappingKeyPath } from '@myco/server/cloudflare-wrapping-key.js';
import { readLocalSecrets } from '@myco/server/local.js';
/**
 * The Cloudflare lifecycle, asserted by the argv it produces and the record it
 * writes. A fake runner scripts wrangler's answers; nothing here provisions
 * real infrastructure.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { budgetD1Database, budgetD1Reply } from './helpers/budget-d1.js';
import { statSync, rmSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cloudflareDeploymentStatus,
  createCloudflareDeployment,
  planCloudflareDeployment,
  rollbackCloudflareDeployment,
  destroyCloudflareDeployment,
  updateCloudflareDeployment,
  cloudflareUpdateLines,
  DEPLOY_CONFIG_NAME,
} from '@myco/server/cloudflare-lifecycle.js';
import { stagingDir, stagingRoot } from '@myco/server/cloudflare-stage.js';
import { cloudflareResources } from '@myco/server/cloudflare-resources.js';
import { deployedWorkerSecretNames, ensureSecretsStore, findSecretsStore, readDeploymentRecord, workerSecretNames, writeDeploymentRecord, WranglerAbsent, WranglerNotSignedIn } from '@myco/server/cloudflare.js';
import { BUNDLED_WORKER_WRANGLER } from '@myco/worker-bundle.generated.js';
import { VECTOR_INDEX_DIMENSIONS, VECTOR_INDEX_NAME, VECTOR_METADATA_FIELDS } from '@myco/server/vector-config.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { REQUEST_SCHEMA } from '@goondocks/myco-shared/server-update';
import { MAINTENANCE_CLAIM_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import { operatorIdentity } from './helpers/wrangler.js';
import type { CommandRunner, CommandResult } from '@myco/server/runner.js';
import { systemRunner, CommandTimedOut } from '@myco/server/runner.js';
import { WORKER_UPDATE_RETRY_MS, WorkerUpdateStopped } from '@myco/server/cloudflare-worker-update.js';
import { getPluginVersion } from '@myco/version.js';

const ACCOUNT = 'a'.repeat(32);
const DB_ID = '11111111-2222-4333-8444-555555555555';
const STORE = 'f'.repeat(32);
const EARLIER_VERSION = '99999999-8888-4777-8666-555555555555';
const d1Rows = (value: unknown): string => JSON.stringify([{ success: true, results: value }]);
const deploymentAnswer = (version: string | undefined) => JSON.stringify({
  versions: version === undefined ? [] : [{ version_id: version, percentage: 100 }],
});
const versionAnswer = (id: string, schema: number) => JSON.stringify({
  id, annotations: { 'workers/message': `Myco Worker ${JSON.stringify({ schema, release: '2.0.0-alpha.30' })}` },
});

let calls: { args: string[]; input?: string; cwd?: string; cwdOnDisk: boolean | null }[] = [];
let budgetDb:ReturnType<typeof budgetD1Database>;

/** Answers each wrangler subcommand the way the real one does; the account's state accumulates across calls like the real one's. */
const buckets = new Set<string>();
const storeSecrets = new Set<string>();
const workerSecrets = new Set<string>();
/** One page of the store's secrets as wrangler prints it: a table, or its error for a page past the last. */
const storeSecretPage = (args: readonly string[]): CommandResult => {
  const page = Number(args[args.indexOf('--page') + 1] ?? 1);
  const perPage = Number(args[args.indexOf('--per-page') + 1] ?? 10);
  const rows = [...storeSecrets].sort().slice((page - 1) * perPage, page * perPage);
  if (rows.length === 0) return { code: 1, stdout: '', stderr: '✘ [ERROR] List request returned no secrets.' };
  const table = ['┌──┬──┐', '│ Name │ ID │ Comment │ Scopes │', '├──┼──┤', ...rows.map((name) => `│ ${name} │ ${'e'.repeat(32)} │  │ workers │`), '└──┴──┘'];
  return { code: 0, stdout: `🔐 Listing secrets... (page: ${page})\n${table.join('\n')}`, stderr: '' };
};
const runner = (over: Record<string, Partial<CommandResult>> = {}, initialSchema = SERVER_SCHEMA_VERSION - 1): CommandRunner => ({
  async run(_command, args, options) {
    if (_command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
    const opts = options as { input?: string; cwd?: string } | undefined;
    // Answered at spawn time, not afterwards: a directory a later step creates
    // is not a directory this command could run in.
    calls.push({ args: [...args], input: opts?.input, cwd: opts?.cwd, cwdOnDisk: opts?.cwd === undefined ? null : existsSync(opts.cwd) });
    const flat = args.join(' ');
    if(flat.includes('d1 execute')) {
      const sql = args[args.indexOf('--command')+1] ?? '';
      if (/server_operator|server_update_requests|recovery_export_start/.test(sql) || /^(INSERT INTO|DELETE FROM) schema_meta/.test(sql)) {
        return { code: 0, stdout: d1Rows(budgetDb.query(sql).all()), stderr: '' };
      }
      const answer=budgetD1Reply(budgetDb,sql);
      if(answer!==undefined)return answer;
    }
    if (flat.includes('d1 execute') && flat.includes('sqlite_master')) {
      const fresh = calls.some((call) => call.args.includes('d1') && call.args.includes('create'));
      return { code: 0, stdout: JSON.stringify([{ success: true, results: fresh ? [] : [{ name: 'schema_meta' }] }]), stderr: '' };
    }
    if (flat.includes('d1 execute') && flat.includes(MAINTENANCE_CLAIM_KEY)) {
      const answer = over['d1 execute'];
      if (answer?.code) return { code: answer.code, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
      const value = answer?.stdout === undefined
        ? String(calls.some(call => call.args[3] === 'migrations') ? SERVER_SCHEMA_VERSION : initialSchema)
        : JSON.parse(answer.stdout)[0].results[0]?.value;
      const claim = budgetDb.query('SELECT value FROM schema_meta WHERE key = ?').get(MAINTENANCE_CLAIM_KEY) as { value: string } | null;
      return { code: 0, stdout: d1Rows([{ value, claim: claim?.value ?? null, deploymentId: (budgetDb.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string }).value }]), stderr: '' };
    }
    if (flat.includes('r2 bucket create')) {
      const name = args[args.indexOf('create') + 1]!;
      if (buckets.has(name)) return { code: 1, stdout: '', stderr: `A bucket with the name ${name} already exists` };
      buckets.add(name);
      return { code: 0, stdout: `Created bucket ${name}`, stderr: '' };
    }
    if (flat.includes('secrets-store secret list') && !Object.keys(over).some((k) => flat.includes(k))) return storeSecretPage(args);
    if (flat.includes('secrets-store secret create')) storeSecrets.add(args[args.indexOf('--name') + 1]!);
    else if (/(^|\s)secret list --name/.test(flat) && !Object.keys(over).some((k) => flat.includes(k))) {
      return { code: 0, stdout: JSON.stringify([...workerSecrets].map((name) => ({ name, type: 'secret_text' }))), stderr: '' };
    } else if (/(^|\s)secret put /.test(flat)) workerSecrets.add(args[args.indexOf('put') + 1]!);
    const activation = calls.findLast(call => call.args[2] === 'deploy' || call.args[2] === 'rollback' || call.args[2] === 'versions' && call.args[3] === 'deploy');
    const active = activation?.args[2] === 'deploy' ? '16a2423e-af96-4310-b61b-4e2b5fd1310b'
      : activation?.args[2] === 'rollback' ? activation.args[3] : activation?.args[4]?.split('@')[0];
    const canned: Record<string, Partial<CommandResult>> = {
      'wrangler --version': { stdout: BUNDLED_WORKER_WRANGLER },
      'vectorize list --json': { stdout: '[{"name":"myco-server-memory"}]' },
      'vectorize get myco-server-memory --json': { stdout: '{"config":{"dimensions":1536,"metric":"cosine"}}' },
      'vectorize list-metadata-index': { stdout: '[{"propertyName":"type","indexType":"String"},{"propertyName":"status","indexType":"String"},{"propertyName":"session_id","indexType":"String"},{"propertyName":"created_at","indexType":"Number"},{"propertyName":"observation_type","indexType":"String"},{"propertyName":"release_state","indexType":"String"},{"propertyName":"release_confidence","indexType":"String"}]' },
      'd1 list --json': { stdout: '[]' },
      'd1 create myco-server': { stdout: `database_id = "${DB_ID}"` },
      'd1 execute': { stdout: JSON.stringify([{ results: [{ value: String(SERVER_SCHEMA_VERSION - 1) }], success: true }]) },
      'd1 time-travel info': { stdout: JSON.stringify({ bookmark: '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683' }) },
      'secrets-store store list': { stdout: '', code: 0 },
      'secrets-store store create': { stdout: `Created store myco (${STORE})` },
      'deploy -c wrangler.deploy.toml': { stdout: 'https://myco-server.example.workers.dev\nCurrent Version ID: 16a2423e-af96-4310-b61b-4e2b5fd1310b\n' },
      'versions upload': { stdout: 'Worker Version ID: 16a2423e-af96-4310-b61b-4e2b5fd1310b\n' },
      'versions view': { stdout: JSON.stringify({ id: args[4] }) },
      'deployments status': { stdout: deploymentAnswer(active) },
      ...over,
    };
    const match = Object.entries(canned).find(([k]) => flat.includes(k));
    return { code: 0, stdout: '', stderr: '', ...(match?.[1] ?? {}) };
  },
});
const activeDrives = new Map<Promise<unknown>, AbortController>();
const CLI_DRIVE_TIMEOUT_MS = 30_000;
beforeEach(() => { calls = []; buckets.clear(); storeSecrets.clear(); workerSecrets.clear(); budgetDb=budgetD1Database(); });
afterEach(async () => {
  for (const controller of activeDrives.values()) controller.abort();
  await Promise.allSettled([...activeDrives.keys()]);
  budgetDb.close();
});

const readRetry = { sleep: async (_ms: number) => {} };

const setup = () => {
  const home = mkdtempSync(join(tmpdir(), 'myco-cf-life-'));
  return { home, dir: stagingDir(home), options: { accountId: ACCOUNT, mycoHome: home, readRetry } };
};

it('refuses a different account before any command for an existing hosted Deployment', async () => {
  const { home, options } = setup();
  writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'fixture-worker', databaseName: 'fixture-db', bucketName: 'fixture-blobs', versionId: 'fixture-version', deployedAt: 'fixture' }, home);
  for (const operation of [updateCloudflareDeployment, cloudflareDeploymentStatus, rollbackCloudflareDeployment, destroyCloudflareDeployment, createCloudflareDeployment]) {
    calls = [];
    await expect(operation({ ...options, accountId: 'c'.repeat(32), runner: runner() })).rejects.toThrow('selected account does not match');
    expect(calls).toEqual([]);
    expect(readDeploymentRecord(home)?.versionId).toBe('fixture-version');
  }
  const admittedAccounts: string[] = [];
  const provider = runner();
  const selected = { ...options, runner: provider };
  selected.runner = { run: async (command, args, runOptions) => {
    selected.accountId = 'c'.repeat(32);
    if (args.includes('delete')) admittedAccounts.push(runOptions?.env?.CLOUDFLARE_ACCOUNT_ID ?? '');
    return provider.run(command, args, runOptions);
  } };
  await destroyCloudflareDeployment(selected);
  expect(admittedAccounts).toEqual([ACCOUNT]);
});

/** A home no command has touched: `stagingDir` is a path answer, so naming it writes nothing. */
const freshHome = (): string => mkdtempSync(join(tmpdir(), 'myco-cf-fresh-'));

/** Drives the CLI, capturing what it says and whether it exited. */
const drive = async (argv: string[], commandRunner: CommandRunner = runner()): Promise<{ exited: boolean; said: string; printed: string }> => {
  const said: string[] = [];
  const printed: string[] = [];
  const error = console.error;
  const log = console.log;
  const exit = process.exit;
  console.error = (line: unknown) => { said.push(String(line)); };
  console.log = (line: unknown) => { printed.push(String(line)); };
  process.exit = ((code?: number) => { throw new Error(`exit ${code ?? 0}`); }) as typeof process.exit;
  try {
    const { run } = await import('@myco/cli/server.js');
    await run(argv, { runner: commandRunner, readRetry });
    return { exited: false, said: said.join('\n'), printed: printed.join('\n') };
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('exit ')) throw err;
    return { exited: true, said: said.join('\n'), printed: printed.join('\n') };
  } finally {
    console.error = error;
    console.log = log;
    process.exit = exit;
  }
};

/** Every lifecycle verb, by name, driven against one home. */
const EVERY_VERB: ReadonlyArray<{ verb: string; run: (options: { accountId: string; mycoHome: string }, r: CommandRunner) => Promise<unknown> }> = [
  { verb: 'create', run: (o, runner) => createCloudflareDeployment({ ...o, runner }) },
  { verb: 'update', run: (o, runner) => updateCloudflareDeployment({ ...o, readRetry, runner }) },
  { verb: 'status', run: (o, runner) => cloudflareDeploymentStatus({ ...o, readRetry, runner }) },
  { verb: 'rollback', run: (o, runner) => rollbackCloudflareDeployment({ ...o, runner, versionId: EARLIER_VERSION }) },
  { verb: 'destroy', run: (o, runner) => destroyCloudflareDeployment({ ...o, runner }) },
];

/** The record the verbs that read one need, written into a home. */
const recordFor = (home: string): void => {
  writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: 'old-version', deployedAt: 'then', databaseId: DB_ID, storeId: STORE,
    workerVersions: { [EARLIER_VERSION]: { release: 'earlier-release', schema: SERVER_SCHEMA_VERSION - 1 } },
  }, home);
};

it('resumes create after a CPU refusal and carries the account fact through create, update and rollback', async () => {
  const { home, options } = setup();
  recordFor(home);
  writeDeploymentRecord({ ...readDeploymentRecord(home)!, versionId: null }, home);
  const said: string[] = [], limits: boolean[] = [];
  let paid = false;
  let fake = runner({ 'd1 execute': { stdout: JSON.stringify([{ results: [{ value: String(SERVER_SCHEMA_VERSION) }], success: true }]) } });
  const provider: CommandRunner = { async run(command, args, runOptions) {
    if (args[2] === 'deploy' || (args[2] === 'versions' && args[3] === 'upload')) {
      const hasLimit = 'limits' in Bun.TOML.parse(readFileSync(join(runOptions!.cwd!, DEPLOY_CONFIG_NAME), 'utf8'));
      limits.push(hasLimit);
      if (hasLimit && !paid) return { code: 1, stdout: 'Bindings table', stderr: '✘ [ERROR] Account refused [code: 100328]' };
    }
    return fake.run(command, args, runOptions);
  } };
  const selected = { ...options, runner: provider, report: (line: string) => said.push(line) };
  await createCloudflareDeployment(selected);
  await createCloudflareDeployment(selected);
  await updateCloudflareDeployment(selected);
  writeDeploymentRecord({ ...readDeploymentRecord(home)!, workerVersions: {
    ...readDeploymentRecord(home)!.workerVersions, [EARLIER_VERSION]: { release: 'earlier-release', schema: SERVER_SCHEMA_VERSION },
  } }, home);
  await rollbackCloudflareDeployment({ ...selected, versionId: EARLIER_VERSION });
  expect(readDeploymentRecord(home)?.cpuLimitRefusedRelease).toBe(getPluginVersion());
  writeDeploymentRecord({ ...readDeploymentRecord(home)!, cpuLimitRefusedRelease: 'earlier-release' }, home);
  await updateCloudflareDeployment(selected);
  expect(said.filter(line => line.includes('still refuses'))).toHaveLength(1);
  const previousHome = process.env.MYCO_HOME;
  process.env.MYCO_HOME = home;
  try {
    const retry = await drive(['create', '--target', 'cloudflare', '--cpu-limit'], provider);
    expect(retry.exited).toBe(false);
    expect(retry.printed).toContain('still refuses');
    paid = true;
    // First hand-run update on a database that still needs the request tables.
    calls = [];
    fake = runner({
      'whoami --json': { stdout: JSON.stringify(operatorIdentity(ACCOUNT)) },
      'd1 list --json': { stdout: JSON.stringify([{ name: 'myco-server', uuid: DB_ID }]) },
    }, REQUEST_SCHEMA - 1);
    const applied = await drive(['update', '--target', 'cloudflare', '--cpu-limit'], provider);
    expect(applied.exited, applied.printed).toBe(false);
  } finally {
    if (previousHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = previousHome;
  }
  expect(readDeploymentRecord(home)?.cpuLimitRefusedRelease).toBeUndefined();
  expect(limits).toEqual([true, false, false, false, false, true, false, true, false, true]);
  expect(said.filter(line => line.includes('10 ms'))).toEqual([expect.stringContaining('Workers Paid')]);
});

it('negotiates version uploads once by numeric code and keeps other deploy diagnostics first', async () => {
  const { home, options } = setup();
  recordFor(home);
  let attempts = 0;
  const fake = runner();
  const provider: CommandRunner = { async run(command, args, runOptions) {
    if (args[2] === 'versions' && args[3] === 'upload') {
      attempts++;
      if (attempts > 1) expect(Bun.TOML.parse(readFileSync(join(runOptions!.cwd!, DEPLOY_CONFIG_NAME), 'utf8'))).not.toHaveProperty('limits');
      return { code: 1, stdout: '{"errors":[{"code":100328,"message":"Refused"}]}', stderr: '' };
    }
    return fake.run(command, args, runOptions);
  } };
  await expect(updateCloudflareDeployment({ ...options, runner: provider })).rejects.toThrow('stopped: Worker refused');
  expect(attempts).toBe(2);
  expect(readDeploymentRecord(home)?.cpuLimitRefusedRelease).toBe(getPluginVersion());
  expect(calls.some(call => call.args[2] === 'd1' && call.args[3] === 'migrations')).toBe(false);
  writeDeploymentRecord({ ...readDeploymentRecord(home)!, cpuLimitRefusedRelease: 'earlier-release' }, home);
  const refusal = { code: 1, stdout: 'Bindings table\nProgress [code: 100328]', stderr: '✘ [ERROR] CPU limits are not supported [code: 10021]' };
  await expect(createCloudflareDeployment({ ...options, runner: runner({ 'deploy -c wrangler.deploy.toml': refusal }) }))
    .rejects.toThrow('exited 1: [ERROR] CPU limits are not supported [code: 10021]');
  expect(readDeploymentRecord(home)?.cpuLimitRefusedRelease).toBe('earlier-release');
});

describe('a new database and a bucket that already exists', () => {
  const heldBucket = (name = 'myco-server-blobs') => ({ 'r2 bucket list': { stdout: `name: ${name}\ncreation_date: 2026-01-01\n` } });

  it('refuses before creating anything, naming the bucket and the next command', async () => {
    const { home, options } = setup();
    const selected = runner(heldBucket());
    await expect(createCloudflareDeployment({ ...options, runner: selected })).rejects.toThrow(`R2 bucket myco-server-blobs already exists, but no D1 database myco-server does, so a new database would not know the objects in it. Nothing was created. If this Deployment should use that bucket, run: myco server create --target cloudflare --account-id ${ACCOUNT} --adopt-bucket.`);
    expect(calls.some((c) => c.args.join(' ').includes('d1 create'))).toBe(false);
    expect(readDeploymentRecord(home)).toBeNull();
  });

  it('adopts the bucket when the operator says so', async () => {
    const { home, options } = setup();
    const result = await createCloudflareDeployment({ ...options, adoptBucket: true, runner: runner(heldBucket()) });
    expect(result.record.bucketName).toBe('myco-server-blobs');
    expect(readDeploymentRecord(home)?.databaseId).toBe(DB_ID);
  });

  it('keeps working with no flag when the database already exists', async () => {
    const { home, options } = setup();
    const selected = runner({ ...heldBucket(), 'd1 list --json': { stdout: JSON.stringify([{ name: 'myco-server', uuid: DB_ID }]) } });
    const result = await createCloudflareDeployment({ ...options, runner: selected });
    expect(result.record.databaseId).toBe(DB_ID);
    expect(readDeploymentRecord(home)?.bucketName).toBe('myco-server-blobs');
  });

  it('re-runs a Deployment whose record names its database, with no flag', async () => {
    const { options } = setup();
    await createCloudflareDeployment({ ...options, runner: runner() });
    const result = await createCloudflareDeployment({ ...options, runner: runner(heldBucket()) });
    expect(result.record.bucketName).toBe('myco-server-blobs');
  });
});

describe('the bucket a Deployment resolves to', () => {
  it('stays what it was for the default Worker name, and what a record names', () => {
    expect(cloudflareResources().bucketName).toBe('myco-server-blobs');
    expect(cloudflareResources({ workerName: 'myco-server' }).bucketName).toBe('myco-server-blobs');
    expect(cloudflareResources({ workerName: 'other', bucketName: 'chosen' }).bucketName).toBe('chosen');
    expect(cloudflareResources({ workerName: 'other', databaseId: DB_ID }).bucketName).toBe('myco-server-blobs');
  });

  it('is derived from the Worker name for a new Deployment of another name', () => {
    expect(cloudflareResources({ workerName: 'other' }).bucketName).toBe('other-blobs');
  });
});

describe('account secrets store', () => {
  for (const output of ['stdout', 'stderr'] as const) {
    it(`plans and creates the store when the empty-account answer is on ${output}`, async () => {
      const { home, options } = setup();
      const selected = runner({ 'secrets-store store list': { code: 1, [output]: '✘ [ERROR] List request returned no stores.' } });
      const plan = await planCloudflareDeployment({ ...options, runner: selected });
      expect(plan.steps).toContainEqual({ kind: 'secrets store', name: 'account secrets store', displayName: 'account store', action: 'create' });
      expect(calls.some((c) => c.args.includes('create'))).toBe(false);
      const result = await createCloudflareDeployment({ ...options, runner: selected });
      expect(result.createdResources).toContain('secrets store');
      expect(readDeploymentRecord(home)?.storeId).toBe(STORE);
      expect(calls.filter((c) => c.args.join(' ').includes('secrets-store store create myco --remote'))).toHaveLength(1);
    });
  }

  it('plans reuse and reuses an existing store without creating one', async () => {
    const { home, options } = setup();
    const selected = runner({ 'secrets-store store list': { stdout: `│ another-store │ ${STORE} │` } });
    const plan = await planCloudflareDeployment({ ...options, runner: selected });
    expect(plan.steps).toContainEqual({ kind: 'secrets store', name: 'account secrets store', displayName: STORE, action: 'reuse' });
    const result = await createCloudflareDeployment({ ...options, runner: selected });
    expect(result.createdResources).not.toContain('secrets store');
    expect(readDeploymentRecord(home)?.storeId).toBe(STORE);
    expect(calls.some((c) => c.args.join(' ').includes('secrets-store store create'))).toBe(false);
  });

  for (const failure of ['Authentication error', 'Network request failed', 'Unexpected response']) {
    it(`throws without creating a store when the list reports ${failure}`, async () => {
      const { dir } = setup();
      const selected = runner({ 'secrets-store store list': { code: 1, stdout: STORE, stderr: failure } });
      const options = { accountId: ACCOUNT, configDir: dir, runner: selected };
      await expect(findSecretsStore(options)).rejects.toThrow(failure);
      await expect(ensureSecretsStore(options)).rejects.toThrow(failure);
      expect(calls.map((c) => c.args.join(' '))).toEqual([
        '--no-install wrangler secrets-store store list --remote',
        '--no-install wrangler secrets-store store list --remote',
      ]);
    });
  }
});

describe('create', () => {
  it('records the fresh database receipt before staging can fail, so create can resume', async () => {
    const { home, options } = setup();
    await expect(createCloudflareDeployment({ ...options, url: 'invalid-url', runner: runner() })).rejects.toThrow('not a URL');
    expect(readDeploymentRecord(home)?.databaseId).toBe(DB_ID);
    expect(calls.some((call) => call.args.includes('migrations'))).toBe(false);
    await createCloudflareDeployment({ ...options, url: 'https://myco.example.com', runner: runner() });
    expect(calls.filter((call) => call.args.includes('d1') && call.args.includes('create'))).toHaveLength(1);
    expect(readDeploymentRecord(home)?.schemaUpdates).toHaveLength(1);
  });
  it('preserves recorded recovery resources through create and update', async () => {
    const { home, dir, options } = setup();
    const resources = { workerName: 'recovery-worker', databaseName: 'recovery-database', bucketName: 'recovery-blobs',
      vectorIndexName: 'recovery-vectors', wrapKeySecretName: 'recovery-wrap-key', fleet: 3 };
    writeDeploymentRecord({ accountId: ACCOUNT, ...resources, databaseId: DB_ID, storeId: STORE, versionId: null, deployedAt: 'then' }, home);
    const selected = runner({
      'vectorize list --json': { stdout: '[{"name":"recovery-vectors"}]' },
      'vectorize get recovery-vectors --json': { stdout: '{"config":{"dimensions":1536,"metric":"cosine"}}' },
    });
    await createCloudflareDeployment({ ...options, runner: selected });
    await updateCloudflareDeployment({ ...options, runner: selected });
    expect(readDeploymentRecord(home)).toMatchObject(resources);
    const config = Bun.TOML.parse(readFileSync(join(dir, DEPLOY_CONFIG_NAME), 'utf8'));
    expect(config).toMatchObject({ name: resources.workerName, r2_buckets: [
      { binding: 'BUCKET', bucket_name: resources.bucketName },
      { binding: 'RECOVERY_BUCKET', bucket_name: `${resources.workerName}-recovery` },
    ] });
    expect(calls.filter((c) => c.args.includes('migrations')).every((c) => c.args.includes(resources.databaseName))).toBe(true);
    expect(calls.some((c) => c.args.includes('recovery-vectors'))).toBe(true);
    expect(calls.some((c) => c.args.some((arg) => ['myco-server', 'myco-server-blobs', 'myco-server-memory', 'myco-server-recovery'].includes(arg)))).toBe(false);
    // The staging store a recorded Deployment provisions is its own, on create and on update alike.
    expect(calls.filter((c) => c.args.includes('recovery-worker-recovery')).length).toBe(2);
  });

  it('activates its discovered workers.dev origin before create completes', async () => {
    const { options } = setup();
    const provider = runner();
    let active: { vars?: { MYCO_ORIGIN?: string } } | undefined;
    const result = await createCloudflareDeployment({ ...options, runner: { async run(command, args, runOptions) {
      if (args[2] === 'deploy') active = Bun.TOML.parse(readFileSync(join(runOptions!.cwd!, args[args.indexOf('-c') + 1]!), 'utf8'));
      return provider.run(command, args, runOptions);
    } } });
    expect(result.record.url).toBe('https://myco-server.example.workers.dev');
    expect(active?.vars?.MYCO_ORIGIN).toBe(result.record.url);
  });

  it('provisions the resources and records their ids and the serving version', async () => {
    const { home, options } = setup();
    const reports: string[] = [];
    const provider = runner();
    let uploadMatched = false;
    const result = await createCloudflareDeployment({ ...options, report: line => reports.push(line), runner: { async run(command, args, runOptions) {
      if (args.includes('secrets-store') && args.includes('create') && args.includes('secret')) {
        const file = cloudflareWrappingKeyPath(home);
        uploadMatched = readLocalSecrets({ secretsFile: file }).SECRET_WRAP_KEY === runOptions?.input?.trim();
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
      return provider.run(command, args, runOptions);
    } } });
    expect(uploadMatched).toBe(true);
    const held = readLocalSecrets({ secretsFile: cloudflareWrappingKeyPath(home) }).SECRET_WRAP_KEY!;
    expect(reports.join('\n')).toContain(cloudflareWrappingKeyPath(home));
    expect(reports.join('\n').includes(held)).toBe(false);
    expect(JSON.stringify(result).includes(held)).toBe(false);

    expect(result.createdResources).toEqual(['d1 myco-server', 'r2 myco-server-blobs', 'r2 myco-server-recovery', 'secrets store', 'store secret myco-secret-wrap-key', 'worker secret SESSION_SECRET']);
    const record = readDeploymentRecord(home)!;
    expect({ db: record.databaseId, store: record.storeId, version: record.versionId }).toEqual({ db: DB_ID, store: STORE, version: '16a2423e-af96-4310-b61b-4e2b5fd1310b' });
    const flat = calls.map((c) => c.args.join(' '));
    expect(record.workerVersions?.[record.versionId!]).toEqual({ schema: SERVER_SCHEMA_VERSION, release: getPluginVersion(), writeFence: true });
    expect(calls.filter(call => call.args[2] === 'deploy').map(call => call.args[call.args.indexOf('--message') + 1])).toEqual([
      expect.stringContaining(`"schema":${SERVER_SCHEMA_VERSION}`), expect.stringContaining(`"schema":${SERVER_SCHEMA_VERSION}`),
    ]);
    // The absence the issue asks for: nothing on this machine builds, and no
    // command reaches a container runtime or a checkout.
    for (const forbidden of ['containers build', 'run build:ui', 'run harness:bundle', 'docker']) {
      expect({ forbidden, ran: flat.some((a) => a.includes(forbidden)) }).toEqual({ forbidden, ran: false });
    }
  });

  it('GATE: a deploy failure leaves the record on disk naming what exists', async () => {
    const { home, options } = setup();
    const failing = runner({ 'deploy -c wrangler.deploy.toml': { code: 1, stderr: 'build failed' } });
    await expect(createCloudflareDeployment({ ...options, runner: failing })).rejects.toThrow();
    const record = readDeploymentRecord(home)!;
    expect({ db: record.databaseId, store: record.storeId }).toEqual({ db: DB_ID, store: STORE });
  });

  it('GATE: every verb runs every command in a directory this binary owns, never the one the operator stands in', async () => {
    // Wrangler walks UP from its working directory looking for a config, so a
    // command run from wherever the operator happens to be can pick up a
    // checkout's wrangler.toml — the second config source staging removes. Each
    // verb is driven, because a verb that skips `bareCommand` is exactly the
    // way this comes back.
    const { home, dir, options } = setup();
    const root = stagingRoot(home);

    /** Every command recorded since the last check ran where the binary put it. */
    const ranWhereOwned = (verb: string): void => {
      expect({ verb, ran: calls.length > 0 }).toEqual({ verb, ran: true });
      for (const call of calls) {
        const where = call.cwd ?? '';
        expect({ verb, args: call.args.join(' '), owned: where === dir || where === root, cwd: where === process.cwd() ? 'the operator\'s' : 'owned' })
          .toEqual({ verb, args: call.args.join(' '), owned: true, cwd: 'owned' });
      }
      // Every command reading a config reads the staged one.
      for (const call of calls.filter((c) => c.args.includes('-c'))) {
        expect({ verb, args: call.args.join(' '), cwd: call.cwd }).toEqual({ verb, args: call.args.join(' '), cwd: dir });
      }
      calls = [];
    };

    await createCloudflareDeployment({ ...options, runner: runner() });
    ranWhereOwned('create');

    await updateCloudflareDeployment({ ...options, runner: runner() });
    ranWhereOwned('update');

    await cloudflareDeploymentStatus({ ...options, runner: runner() });
    ranWhereOwned('status');

    await rollbackCloudflareDeployment({ ...options, runner: runner({
      'versions view': { stdout: versionAnswer(EARLIER_VERSION, SERVER_SCHEMA_VERSION - 1) },
    }), versionId: EARLIER_VERSION });
    ranWhereOwned('rollback');

    await destroyCloudflareDeployment({ ...options, runner: runner() });
    ranWhereOwned('destroy');
  });

  it('puts the Deployment on the domain the operator named, in the record and in the config it deploys', async () => {
    const { home, dir, options } = setup();
    await createCloudflareDeployment({ ...options, runner: runner(), url: 'https://myco.example.com' });
    expect(readDeploymentRecord(home)!.url).toBe('https://myco.example.com');
    const rendered = readFileSync(join(dir, DEPLOY_CONFIG_NAME), 'utf8');
    expect(rendered).toContain('routes = [ { pattern = "myco.example.com", custom_domain = true } ]');
    expect(rendered).toContain('MYCO_ORIGIN = "https://myco.example.com"');
  });

  it('GATE: secrets travel on stdin, never argv', async () => {
    const { options } = setup();
    await createCloudflareDeployment({ ...options, runner: runner() });
    const secretCalls = calls.filter((c) => c.args.join(' ').includes('secrets-store secret create') || c.args.join(' ').includes('secret put'));
    expect(secretCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of secretCalls) {
      expect(typeof call.input).toBe('string');
      expect(call.args.join(' ')).not.toContain(call.input!);
    }
  });

  it('puts SESSION_SECRET on a re-run whose Worker lacks it, a first create that stopped after its record included', async () => {
    const { home, options } = setup();
    recordFor(home);
    const again = await createCloudflareDeployment({ ...options, runner: runner() });
    expect(again.createdResources).toContain('worker secret SESSION_SECRET');
    expect(calls.filter((c) => c.args.join(' ').includes('secret put SESSION_SECRET'))).toHaveLength(1);
  });

  it('puts the wrapping key into a store the account already held without it, and never replaces one it holds', async () => {
    const { options } = setup();
    const held = runner({ 'secrets-store store list': { stdout: `│ myco │ ${STORE} │` } });
    const first = await createCloudflareDeployment({ ...options, runner: held });
    expect(first.createdResources).not.toContain('secrets store');
    expect(first.createdResources).toContain('store secret myco-secret-wrap-key');
    calls = [];
    const again = await createCloudflareDeployment({ ...options, runner: held });
    expect(again.createdResources).toEqual([]);
    expect(calls.some((c) => c.args.join(' ').includes('secrets-store secret create'))).toBe(false);
  });

  it('GATE: a Worker secret list that fails stops create before any put, so a live SESSION_SECRET is never replaced', async () => {
    const { options } = setup();
    await createCloudflareDeployment({ ...options, runner: runner() });
    expect(workerSecrets.has('SESSION_SECRET')).toBe(true);
    calls = [];
    const failing = runner({ 'secret list --name': { code: 1, stderr: '✘ [ERROR] A request to the Cloudflare API failed. [code: 10013]' } });
    await expect(createCloudflareDeployment({ ...options, runner: failing })).rejects.toThrow();
    expect(calls.some((c) => /(^|\s)secret put SESSION_SECRET/.test(c.args.join(' ')))).toBe(false);
  });

  it('GATE: a store secret list that fails stops create before it puts a wrapping key', async () => {
    const { options } = setup();
    const failing = runner({ 'secrets-store store list': { stdout: `│ myco │ ${STORE} │` }, 'secrets-store secret list': { code: 1, stderr: '✘ [ERROR] A request to the Cloudflare API failed.' } });
    await expect(createCloudflareDeployment({ ...options, runner: failing })).rejects.toThrow();
    expect(calls.some((c) => c.args.join(' ').includes('secrets-store secret create'))).toBe(false);
  });

  it('GATE: a store secret list it cannot read as a table stops create, rather than reading as a store without the key', async () => {
    const { options } = setup();
    const garbled = runner({ 'secrets-store store list': { stdout: `│ myco │ ${STORE} │` }, 'secrets-store secret list': { code: 0, stdout: 'something else entirely' } });
    await expect(createCloudflareDeployment({ ...options, runner: garbled })).rejects.toThrow('is unreadable');
    expect(calls.some((c) => c.args.join(' ').includes('secrets-store secret create'))).toBe(false);
  });

  it('reads every page of a store holding more secrets than one page, and finds the key on a later page', async () => {
    const { options } = setup();
    for (let i = 0; i < 150; i += 1) storeSecrets.add(`a-secret-${String(i).padStart(3, '0')}`);
    storeSecrets.add('myco-secret-wrap-key');
    const held = runner({ 'secrets-store store list': { stdout: `│ myco │ ${STORE} │` } });
    const created = await createCloudflareDeployment({ ...options, runner: held });
    expect(created.createdResources).not.toContain('store secret myco-secret-wrap-key');
    const pages = calls.filter((c) => c.args.join(' ').includes('secrets-store secret list')).map((c) => c.args[c.args.indexOf('--page') + 1]);
    expect(pages).toEqual(['1', '2']);
  });

  it('reads a Worker that does not exist as no Worker only in a plan; any other failure to list is thrown', async () => {
    const target = { accountId: ACCOUNT, configDir: freshHome(), workerName: 'myco-server' };
    const absent = runner({ 'secret list --name': { code: 1, stderr: '✘ [ERROR] Worker "myco-server" not found.' } });
    const failing = runner({ 'secret list --name': { code: 1, stderr: '✘ [ERROR] A request to the Cloudflare API failed. [code: 10013]' } });
    expect(await deployedWorkerSecretNames({ ...target, runner: absent })).toBeNull();
    await expect(deployedWorkerSecretNames({ ...target, runner: failing })).rejects.toThrow('10013');
    await expect(workerSecretNames({ ...target, runner: absent })).rejects.toThrow('not found');
  });

  it('is idempotent: an existing record keeps its ids, and a re-run creates no second SESSION_SECRET', async () => {
    const { home, options } = setup();
    await createCloudflareDeployment({ ...options, runner: runner() });
    calls = [];
    rmSync(cloudflareWrappingKeyPath(home));
    const reports: string[] = [];
    const again = await createCloudflareDeployment({ ...options, runner: runner(), report: line => reports.push(line) });
    expect(reports.join('\n')).toMatch(/Wrapping key file absent.*--new-credentials/);
    expect(again.createdResources).toEqual([]);
    expect(readDeploymentRecord(home)!.databaseId).toBe(DB_ID);
    expect(calls.some((c) => c.args.join(' ').includes('d1 create'))).toBe(false);
    expect(calls.some((c) => c.args.join(' ').includes('secret put SESSION_SECRET'))).toBe(false);

    const provider = runner();
    let deployed = false;
    await expect(createCloudflareDeployment({ ...options, runner: { async run(command, args, runOptions) {
      if (args[2] === 'deploy') deployed = true;
      if (deployed && args[2] === 'd1' && args.join(' ').includes('AS claim')) {
        return { code: 0, stdout: d1Rows([{ value: String(SERVER_SCHEMA_VERSION + 1), claim: null }]), stderr: '' };
      }
      return provider.run(command, args, runOptions);
    } } })).rejects.toThrow(`schema is ${SERVER_SCHEMA_VERSION + 1} while the activated Worker serves schema ${SERVER_SCHEMA_VERSION}`);
  });
});

it('reports the live version after propagation, or a pending observation while it remains unavailable', async () => {
  const { home, options } = setup();
  const version = '16a2423e-af96-4310-b61b-4e2b5fd1310b';
  writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: version, deployedAt: new Date().toISOString() }, home);
  for (const settles of [true, false]) {
    let reads = 0;
    const provider = runner();
    const result = await cloudflareDeploymentStatus({ ...options, runner: { async run(command, args, runOptions) {
      if (args[2] === 'deployments') return settles && ++reads > 1
        ? { code: 0, stdout: `Version ID: ${version}`, stderr: '' }
        : { code: 1, stdout: '', stderr: `The requested Worker version could not be found [code: 100146] /versions/${version}` };
      return provider.run(command, args, runOptions);
    } } });
    expect(result?.workerError).toBeNull();
    expect(result?.versionId).toBe(settles ? version : null);
    expect(result?.workerPropagation).toBe(settles ? null : 'The new version is still propagating; check again shortly with `myco server status --target cloudflare`.');
  }
});

it('keeps unproven or stale version failures as errors, reports unreadable reads, and skips absent Workers', async () => {
  const { home, options } = setup();
  const version = '16a2423e-af96-4310-b61b-4e2b5fd1310b';
  for (const example of [
    { output: 'provider refused [code: 12345]', expected: '12345' },
    { output: '[code: 100146] /versions/11111111-2222-4333-8444-555555555555', expected: '100146' },
    { output: '[code: 100146]', expected: '100146' },
    { output: `[code: 100146] /versions/${version}`, old: true, expected: '100146' },
    { timeout: true, expected: 'could not be read' },
    { output: '[code: 10007]', expected: null },
  ]) {
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: version,
      deployedAt: new Date(Date.now() - (example.old ? 11 * 60_000 : 0)).toISOString() }, home);
    const provider = runner();
    const status = await cloudflareDeploymentStatus({ ...options, runner: { async run(command, args, runOptions) {
      if (args[2] === 'deployments' || args[2] === 'secret') {
        if (example.timeout || args[2] === 'secret') throw new CommandTimedOut(command, args, runOptions!.timeoutMs!, 'ended');
        return { code: 1, stdout: '', stderr: example.output! };
      }
      return provider.run(command, args, runOptions);
    } } });
    if (example.expected === null) expect(status?.workerError).toBeNull();
    else expect(status?.workerError).toContain(example.expected);
    expect(status?.workerPropagation).toBeNull();
    expect(status?.backupCredentialCheck).toBe(example.expected === null ? null : 'The backup access key could not be read from Cloudflare. Try again later.');
  }
});

it('says the serving Worker\'s schema could not be read, apart from one the version does not record', async () => {
  const { home, options } = setup();
  recordFor(home);
  const version = '16a2423e-af96-4310-b61b-4e2b5fd1310b';
  const read = async (view: Partial<CommandResult>) => {
    const provider = runner({ 'versions view': view });
    return cloudflareDeploymentStatus({ ...options, runner: { async run(command, args, runOptions) {
      if (args[2] === 'deployments') return { code: 0, stdout: `Version ID: ${version}`, stderr: '' };
      return provider.run(command, args, runOptions);
    } } });
  };
  expect(await read({ stdout: versionAnswer(version, SERVER_SCHEMA_VERSION) })).toMatchObject({ workerSchema: SERVER_SCHEMA_VERSION, workerSchemaError: null });
  expect(await read({ stdout: JSON.stringify({ id: version }) })).toMatchObject({ workerSchema: null, workerSchemaError: null });
  const unread = await read({ code: 1, stderr: 'version view refused' });
  expect(unread).toMatchObject({ deployed: true, workerSchema: null });
  expect(unread?.workerSchemaError).toContain('version view refused');
});

it('allows slow first reads to finish before opening their propagation retry windows', async () => {
  const { home, options } = setup();
  recordFor(home);
  const provider = runner();
  const version = '16a2423e-af96-4310-b61b-4e2b5fd1310b';
  let time = Date.now();
  let secretReads = 0;
  const status = await cloudflareDeploymentStatus({ ...options, readRetry: { now: () => time, sleep: async ms => { time += ms; } },
    runner: { async run(command, args, runOptions) {
      if (args[2] === 'deployments' || args[2] === 'secret') {
        const elapsed = args[2] === 'deployments' || secretReads++ === 0 ? 25_000 : 0;
        time += elapsed;
        if (runOptions!.timeoutMs! < elapsed) throw new CommandTimedOut(command, args, runOptions!.timeoutMs!, 'ended');
        return { code: 0, stderr: '', stdout: args[2] === 'deployments' ? `Version ID: ${version}` : JSON.stringify(elapsed ? [] : [{ name: 'RECOVERY_EXPORT_TOKEN' }]) };
      }
      return provider.run(command, args, runOptions);
    } } });
  expect(status?.versionId).toBe(version);
  expect(status?.workerError).toBeNull();
  expect(status?.backupCredentialCheck).toBeNull();
});

describe('update', () => {
  it('reports an unconfirmed backup access check after a failed read followed by absent keys', async () => {
    const { home, options } = setup();
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: 'then', databaseId: DB_ID, storeId: STORE }, home);
    const lines: string[] = [];
    const provider = runner();
    let reads = 0;
    const result = await updateCloudflareDeployment({ ...options, runner: { async run(command, args, runOptions) {
      if (args[2] === 'secret' && args[3] === 'list' && ++reads === 1) return { code: 1, stdout: '', stderr: 'unavailable' };
      return provider.run(command, args, runOptions);
    } }, report: (line) => lines.push(line) });
    expect(result.summary.record).toBe('updated');
    expect(result.summary.worker).toBe('applied');
    expect(lines.join('\n')).toContain('backup access key check could not be confirmed yet');
    expect(lines.join('\n')).toContain('myco server status --target cloudflare');
    expect(lines.join('\n')).not.toContain('myco server backup-credential');
  });

  it('names the backup access command only when the deployed Worker lacks its key, without prompting', async () => {
    const { home, options } = setup();
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: 'then', databaseId: DB_ID, storeId: STORE }, home);
    for (const present of [false, true]) {
      if (present) workerSecrets.add('RECOVERY_EXPORT_TOKEN');
      const lines: string[] = [];
      await updateCloudflareDeployment({ ...options, runner: runner(), report: (line) => lines.push(line) });
      expect(lines.filter((line) => line.includes('myco server backup-credential --target cloudflare'))).toHaveLength(present ? 0 : 1);
      expect(calls.some((call) => call.input !== undefined)).toBe(false);
    }
  });

  it('accepts a backup key that becomes visible after deployment', async () => {
    const { home, options } = setup();
    recordFor(home);
    const provider = runner();
    let reads = 0;
    const lines: string[] = [];
    await updateCloudflareDeployment({ ...options, report: line => lines.push(line), runner: {
      async run(command, args, runOptions) {
        if (args[2] === 'secret' && args[3] === 'list' && ++reads > 1) workerSecrets.add('RECOVERY_EXPORT_TOKEN');
        return provider.run(command, args, runOptions);
      },
    } });
    expect(lines.join('\n')).not.toContain('backup access key');
  });

  const uploadFailure = { code: 1, stdout: '', stderr: 'binding MYCO_DB of type d1 failed to generate. Please try again later or contact support. [code: 10021]' };
  const version = '16a2423e-af96-4310-b61b-4e2b5fd1310b';
  const updateFixture = () => {
    const { home, options } = setup();
    recordFor(home);
    const remote = { schema: SERVER_SCHEMA_VERSION - 1, worker: 'old-version', uploaded: false };
    const failures: { upload: Array<CommandResult & { elapsedMs?: number }>; deploy: CommandResult[]; triggers: CommandResult[]; uploadSuccessMs?: number; stall?: boolean } = { upload: [], deploy: [], triggers: [] };
    const lines: string[] = [];
    const responses: number[] = [];
    let time = 0;
    const provider = runner();
    const selected: CommandRunner = { async run(command, args, runOptions) {
      if (args[2] === 'deployments' && args[3] === 'status') return { code: 0, stdout: deploymentAnswer(remote.worker), stderr: '' };
      if (args[2] === 'versions') {
        const phase = args[3] === 'upload' ? 'upload' : 'deploy';
        if (phase === 'deploy' && failures.stall) {
          time += runOptions!.timeoutMs!;
          throw new CommandTimedOut(command, args, runOptions!.timeoutMs!, 'ended');
        }
        if (phase === 'upload') time += failures.upload[0]?.elapsedMs ?? failures.uploadSuccessMs ?? 0;
        const failure = failures[phase].shift();
        if (failure) return failure;
        if (phase === 'upload') {
          remote.uploaded = true;
        } else {
          if (!remote.uploaded) throw new Error('version not found');
          remote.worker = args[4]!.split('@')[0]!;
          responses.push(remote.schema === SERVER_SCHEMA_VERSION ? 200 : 503);
        }
      }
      if (args[2] === 'triggers' && failures.triggers.length > 0) return failures.triggers.shift()!;
      if (args[2] === 'd1' && args[3] === 'migrations') remote.schema = SERVER_SCHEMA_VERSION;
      return provider.run(command, args, runOptions);
    } };
    return { home, remote, failures, lines, responses, get elapsed() { return time; }, update: () => updateCloudflareDeployment({ ...options, runner: selected,
      report: line => lines.push(line), workerRetry: { now: () => time, sleep: async ms => { time += ms; } } }) };
  };

  it('retries two transient upload refusals while the old schema serves, then activates and records the uploaded version', async () => {
    const f = updateFixture();
    f.failures.upload.push(uploadFailure, uploadFailure);
    const result = await f.update();
    expect(result.summary.worker).toBe('applied');
    expect(f.remote).toMatchObject({ schema: SERVER_SCHEMA_VERSION, worker: version });
    expect(f.responses).toEqual([200]);
    expect(readDeploymentRecord(f.home)).toMatchObject({ versionId: version, schemaUpdates: [{ appliedAt: expect.any(String), workerVersionBefore: 'old-version' }] });
    expect(f.lines.join('\n')).toContain('Worker upload: attempt 3 succeeded');
    expect(f.lines.join('\n')).toContain('Worker upload: attempt 2 failed transiently');
    expect(cloudflareUpdateLines(result.summary).join('\n')).toContain(`Worker version ${version} uploaded and activated.`);
  });

  it('retries a transient activation failure and ends applied', async () => {
    const f = updateFixture();
    f.failures.deploy.push({ code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' });
    expect((await f.update()).summary.worker).toBe('applied');
    expect(f.remote.worker).toBe(version);
    expect(f.lines.join('\n')).toContain('Worker deploy: attempt 2 succeeded');
  });

  it('gives activation a fresh budget after an upload consumes almost ten minutes', async () => {
    const f = updateFixture();
    f.failures.upload.push(...Array.from({ length: 4 }, () => ({ ...uploadFailure, elapsedMs: 90_000 })));
    f.failures.uploadSuccessMs = 73_000;
    f.failures.deploy.push({ code: 1, stdout: '', stderr: 'HTTP 503 Service Unavailable' });
    expect((await f.update()).summary.worker).toBe('applied');
    expect(f.elapsed).toBeGreaterThan(WORKER_UPDATE_RETRY_MS);
    expect(f.remote.worker).toBe(version);
    expect(f.lines.join('\n')).toContain('Worker deploy: attempt 2 succeeded');
  });

  it('stops by name on a permanent upload refusal and leaves the schema and serving Worker intact', async () => {
    const f = updateFixture();
    f.failures.upload.push({ code: 1, stdout: '', stderr: 'script validation failed [code: 10021]' });
    await expect(f.update()).rejects.toThrow('stopped: Worker refused during upload');
    expect(f.remote).toEqual({ schema: SERVER_SCHEMA_VERSION - 1, worker: 'old-version', uploaded: false });
    expect(readDeploymentRecord(f.home)!.schemaUpdates?.[0]?.appliedAt).toBeUndefined();
    expect(f.lines.join('\n')).toContain('Next: run: myco server update --target cloudflare');
  });

  it('stops by name when activation exhausts its time after migration, naming the refusal gap and retained recovery point', async () => {
    const f = updateFixture();
    f.failures.stall = true;
    const stopped = await f.update().catch(error => error);
    expect(stopped).toBeInstanceOf(WorkerUpdateStopped);
    expect(stopped.reason).toBe('out_of_time');
    expect(f.elapsed).toBe(WORKER_UPDATE_RETRY_MS);
    expect(f.remote).toMatchObject({ schema: SERVER_SCHEMA_VERSION, worker: 'old-version' });
    expect(readDeploymentRecord(f.home)).toMatchObject({ versionId: 'old-version', schemaUpdates: [{ appliedAt: expect.any(String) }] });
    const text = f.lines.join('\n');
    expect(text).toContain(`Worker upload: attempt 1 (${WORKER_UPDATE_RETRY_MS / 1000} s left`);
    expect(text).toContain('stopped: Worker update ran out of time during deploy');
    expect(text).toContain('Deployment refuses requests until the Worker lands');
    expect(text).toContain('members are spooling capture so nothing is lost');
    expect(text).toContain('Next: run: myco server update --target cloudflare');
    expect(text).toContain('may still have landed');
    expect(text).toContain('Finish the update before editing secrets');
  });

  it('reports a permanent activation refusal without an unconfirmed-activation warning', async () => {
    const f = updateFixture();
    f.failures.deploy.push({ code: 1, stdout: '', stderr: 'Authentication error [code: 10000]' });
    await expect(f.update()).rejects.toThrow('stopped: Worker refused during deploy');
    expect(f.lines.join('\n')).not.toContain('may still have landed');
  });

  it('names the routes permission on a trigger refusal and retains the activated Worker record', async () => {
    const f = updateFixture();
    writeDeploymentRecord({ ...readDeploymentRecord(f.home)!, url: 'https://myco.example.com' }, f.home);
    f.failures.triggers.push({ code: 1, stdout: '', stderr: 'Authentication error [code: 10000]' });
    await expect(f.update()).rejects.toThrow('Zone / Workers Routes Edit for configured routes or custom domains');
    expect(readDeploymentRecord(f.home)!.versionId).toBe(version);
    expect(f.lines.join('\n')).not.toContain('Finish the update before editing secrets');
  });
});

describe('destroy', () => {
  it('GATE: removes only the Worker and names everything it kept', async () => {
    const { home, options } = setup();
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: null, deployedAt: 'then', databaseId: DB_ID }, home);
    const destroyed = await destroyCloudflareDeployment({ ...options, runner: runner() });
    expect(destroyed.kept.join(' ')).toMatch(/d1 .* r2 .*secrets store.*record/);
    expect(destroyed.kept).toContain('vectorize myco-server-memory');
    const flat = calls.map((c) => c.args.join(' '));
    expect(flat.some((a) => a.includes('delete --name myco-server'))).toBe(true);
    expect(flat.some((a) => a.includes('d1 delete') || a.includes('bucket delete'))).toBe(false);
    expect(readDeploymentRecord(home)).not.toBeNull();
  });
});

describe('rollback', () => {
  const VERSION = EARLIER_VERSION;

  it('rolls the Worker back to the named version through wrangler and re-stamps the record', async () => {
    const { home, options } = setup();
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: 'old-version', deployedAt: 'then', databaseId: DB_ID }, home);
    const version = { 'versions view': { stdout: versionAnswer(VERSION, SERVER_SCHEMA_VERSION - 1) } };
    const split = JSON.stringify({ versions: [
      { version_id: VERSION, percentage: 80 }, { version_id: DB_ID, percentage: 20 },
    ] });
    await expect(rollbackCloudflareDeployment({ ...options, versionId: VERSION, runner: runner({
      ...version, 'deployments status': { stdout: split },
    }) })).rejects.toThrow('could not be confirmed at 100% of traffic');
    expect(readDeploymentRecord(home)?.versionId).toBe('old-version');

    const rolled = await rollbackCloudflareDeployment({ ...options, runner: runner(version), versionId: VERSION, message: 'smoke failed' });
    expect(rolled.versionId).toBe(VERSION);
    const flat = calls.map((c) => c.args.join(' '));
    expect(flat.some((a) => a.includes(`rollback ${VERSION} --name myco-server -y -m smoke failed`))).toBe(true);
    expect(readDeploymentRecord(home)!.versionId).toBe(VERSION);
    expect(readDeploymentRecord(home)?.workerVersions?.[VERSION]).toEqual({ release: '2.0.0-alpha.30', schema: SERVER_SCHEMA_VERSION - 1 });
  });

  it('refuses both unproved and incompatible Worker targets before requesting rollback', async () => {
    const { home, options } = setup();
    recordFor(home);
    const record = readDeploymentRecord(home)!;
    writeDeploymentRecord({ ...record, workerVersions: undefined }, home);
    for (const [answer, reason] of [
      [JSON.stringify({ id: VERSION }), 'an unproved schema'],
      [versionAnswer(VERSION, SERVER_SCHEMA_VERSION), `schema ${SERVER_SCHEMA_VERSION}`],
    ] as const) {
      await expect(rollbackCloudflareDeployment({ ...options, versionId: VERSION, runner: runner({
        'versions view': { stdout: answer },
      }) })).rejects.toThrow(`Worker ${VERSION} has ${reason} and D1 is at schema ${SERVER_SCHEMA_VERSION - 1}. Run myco server status --target cloudflare.`);
    }
    expect(calls.some(call => call.args[2] === 'rollback')).toBe(false);
    expect(readDeploymentRecord(home)?.versionId).toBe('old-version');
  });

  it('leaves a foreign claim intact and distinguishes it from an unreadable database in status', async () => {
    const { home, options } = setup();
    recordFor(home);
    const token = 'synthetic-private-owner';
    budgetDb.run('INSERT INTO schema_meta (key,value) VALUES (?,?)', [MAINTENANCE_CLAIM_KEY,
      JSON.stringify({ owner: token, operation: 'update', claimed_at: 1 })]);
    const selected = { ...options, runner: runner() };
    const found = 'held by another machine for update since 1970-01-01T00:00:00.001Z';
    const commands = [createCloudflareDeployment, updateCloudflareDeployment, rollbackCloudflareDeployment];
    for (const operation of commands) {
      await expect(operation(selected)).rejects.toThrow(new RegExp(`${found}.*myco server update --target cloudflare`));
    }
    expect(calls.filter(call => ['rollback', 'deploy', 'versions', 'r2', 'vectorize'].includes(call.args[2]!)
      || call.args[3] === 'migrations')).toEqual([]);
    const status = await cloudflareDeploymentStatus(selected);
    expect(status?.maintenance).toContain(found);
    expect(JSON.stringify(status)).not.toContain(token);
    const unavailable = await cloudflareDeploymentStatus({
      ...options, runner: runner({ 'd1 execute': { code: 1, stderr: 'D1 unavailable' } }),
    });
    expect(unavailable?.maintenance).toContain('the database could not be read');
  });

  it('refuses an unproved earlier version, then undoes a successful code-only update', async () => {
    const { home, options } = setup();
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: VERSION, deployedAt: 'then', databaseId: DB_ID, storeId: STORE }, home);
    await expect(rollbackCloudflareDeployment({ ...options, runner: runner() })).rejects.toThrow('myco server rollback --target cloudflare --version <id>');
    let active = VERSION;
    const fake = runner({
      'd1 execute': { stdout: d1Rows([{ value: String(SERVER_SCHEMA_VERSION) }]) },
      'versions view': { stdout: versionAnswer(VERSION, SERVER_SCHEMA_VERSION) },
    });
    const provider: CommandRunner = { async run(command, args, options) {
      if (args[2] === 'deployments' && args[3] === 'list') return { code: 0, stderr: '', stdout: `Created: old\nVersion(s): (50%) ${VERSION}\nCreated: current\nVersion(s): (100%) ${active}` };
      if (args[2] === 'deployments' && args[3] === 'status') return { code: 0, stdout: deploymentAnswer(active), stderr: '' };
      if (args[2] === 'versions' && args[3] === 'deploy') active = args[4]!.split('@')[0]!;
      if (args[2] === 'rollback') active = args[3]!;
      return fake.run(command, args, options);
    } };
    const updated = await updateCloudflareDeployment({ ...options, runner: provider });
    expect(updated.summary.schema).toBe('unchanged');
    expect(readDeploymentRecord(home)?.versionId).not.toBe(VERSION);
    expect(readDeploymentRecord(home)?.workerVersions?.[updated.versionId!]).toEqual({
      schema: SERVER_SCHEMA_VERSION, release: getPluginVersion(), writeFence: true,
    });
    const upload = calls.find(call => call.args[2] === 'versions' && call.args[3] === 'upload')!.args;
    expect(upload[upload.indexOf('--message') + 1]).toContain(`"schema":${SERVER_SCHEMA_VERSION}`);
    expect(upload[upload.indexOf('--message') + 1]).toContain('"writeFence":true');
    const rolled = await rollbackCloudflareDeployment({ ...options, runner: provider });
    expect(rolled.versionId).toBe(VERSION);
    expect(readDeploymentRecord(home)?.versionId).toBe(VERSION);
    await expect(rollbackCloudflareDeployment({ ...options, runner: provider })).rejects.toThrow('no earlier serving version can be proved');
    await updateCloudflareDeployment({ ...options, runner: provider });
    await createCloudflareDeployment({ ...options, runner: provider });
    await expect(rollbackCloudflareDeployment({ ...options, runner: provider })).rejects.toThrow('no earlier serving version can be proved');
  });
  it('rolls back an unacknowledged update to this attempt’s prior version and refuses when it is still serving', async () => {
    const { home, options } = setup();
    const prior = '88888888-7777-4666-8555-444444444444';
    writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs',
      versionId: prior, previousVersionId: VERSION, deployedAt: 'then', databaseId: DB_ID, storeId: STORE }, home);
    let active = prior, time = 0;
    let refuseUpload = false;
    const fake = runner({
      'd1 execute': { stdout: d1Rows([{ value: String(SERVER_SCHEMA_VERSION) }]) },
      'versions view': { stdout: versionAnswer(prior, SERVER_SCHEMA_VERSION) },
    });
    const provider: CommandRunner = { async run(command, args, runOptions) {
      if (args[2] === 'deployments' && args[3] === 'list') return { code: 0, stderr: '', stdout: `Version ID: ${active}` };
      if (args[2] === 'deployments' && args[3] === 'status') return { code: 0, stdout: deploymentAnswer(active), stderr: '' };
      if (refuseUpload && args[2] === 'versions' && args[3] === 'upload') return { code: 1, stdout: '', stderr: 'Invalid binding [code: 10021]' };
      if (args[2] === 'versions' && args[3] === 'deploy') {
        active = args[4]!.split('@')[0]!;
        time += WORKER_UPDATE_RETRY_MS;
        throw new CommandTimedOut(command, args, 1, 'ended');
      }
      if (args[2] === 'rollback') active = args[3]!;
      return fake.run(command, args, runOptions);
    } };
    await expect(updateCloudflareDeployment({ ...options, runner: provider, workerRetry: { now: () => time } })).rejects.toThrow('out of time');
    expect(readDeploymentRecord(home)?.previousVersionId).toBe(prior);
    expect((await rollbackCloudflareDeployment({ ...options, runner: provider })).versionId).toBe(prior);
    refuseUpload = true;
    await expect(updateCloudflareDeployment({ ...options, runner: provider })).rejects.toThrow('stopped: Worker refused');
    await expect(rollbackCloudflareDeployment({ ...options, runner: provider })).rejects.toThrow('nothing new is serving');
  });

});

/**
 * What the first Cloudflare command on a machine meets before it does anything.
 *
 * A fresh machine has no staging directory and may have no wrangler and no
 * Cloudflare login, and each of those has a way of arriving as something else:
 * a missing working directory as `ENOENT` against `npx`, a missing wrangler as
 * a version `npx` fetches, a missing login as wrangler's own message about an
 * environment variable. Every gate here drives ALL FIVE verbs, because a verb
 * that skips the preflight is exactly how this comes back.
 */
describe('the prerequisites every verb checks first', () => {
  it('GATE: every command spawns into a directory that is on disk', async () => {
    for (const { verb, run } of EVERY_VERB) {
      calls = [];
      const home = freshHome();
      // `create` starts from nothing at all; the verbs that read a record get
      // one, and writing it is itself the only thing that has touched the home.
      if (verb !== 'create') recordFor(home);
      await run({ accountId: ACCOUNT, mycoHome: home }, runner());
      expect({ verb, ran: calls.length > 0 }).toEqual({ verb, ran: true });
      for (const call of calls) {
        expect({ verb, args: call.args.join(' '), cwdOnDisk: call.cwdOnDisk })
          .toEqual({ verb, args: call.args.join(' '), cwdOnDisk: true });
      }
    }
  });

  it('GATE: every npx invocation leads with --no-install, so no verb can fetch a wrangler', async () => {
    for (const { verb, run } of EVERY_VERB) {
      calls = [];
      const home = freshHome();
      if (verb !== 'create') recordFor(home);
      await run({ accountId: ACCOUNT, mycoHome: home }, runner());
      expect({ verb, ran: calls.length > 0 }).toEqual({ verb, ran: true });
      for (const call of calls) {
        expect({ verb, args: call.args.join(' '), leads: call.args[0] })
          .toEqual({ verb, args: call.args.join(' '), leads: '--no-install' });
      }
    }
  });

  it('GATE: with no wrangler installed, every verb refuses by name and runs nothing else', async () => {
    const absent = () => runner({ 'wrangler --version': { code: 1, stderr: 'npx: command not found: wrangler' } });
    for (const { verb, run } of EVERY_VERB) {
      calls = [];
      const home = freshHome();
      if (verb !== 'create') recordFor(home);
      await expect(run({ accountId: ACCOUNT, mycoHome: home }, absent())).rejects.toThrow(WranglerAbsent);
      await expect(run({ accountId: ACCOUNT, mycoHome: home }, { run: async () => { throw Object.assign(new Error('spawn npx'), { code: 'ENOENT' }); } })).rejects.toThrow('Node.js is not installed');
      expect({ verb, calls: calls.map((c) => c.args.join(' ')) })
        .toEqual({ verb, calls: ['--no-install wrangler --version'] });
    }
  });

  it('GATE: with wrangler signed in to nothing, every verb refuses by name and runs nothing else', async () => {
    const held = process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_API_TOKEN;
    try {
      const anonymous = () => runner({ 'wrangler whoami': { code: 1, stdout: '{"loggedIn":false}', stderr: 'not authenticated' } });
      for (const { verb, run } of EVERY_VERB) {
        calls = [];
        const home = freshHome();
        if (verb !== 'create') recordFor(home);
        await expect(run({ accountId: ACCOUNT, mycoHome: home }, anonymous())).rejects.toThrow(WranglerNotSignedIn);
        expect({ verb, calls: calls.map((c) => c.args.join(' ')) })
          .toEqual({ verb, calls: ['--no-install wrangler --version', '--no-install wrangler whoami --json'] });
      }
    } finally {
      if (held === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = held;
    }
  });

  it('takes an API token in the environment as the identity, and asks whoami nothing', async () => {
    const held = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = 'a-token';
    try {
      const home = freshHome();
      recordFor(home);
      await cloudflareDeploymentStatus({ readRetry, accountId: ACCOUNT, mycoHome: home, runner: runner({ 'wrangler whoami': { code: 1 } }) });
      expect(calls.some((c) => c.args.includes('whoami'))).toBe(false);
    } finally {
      if (held === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = held;
    }
  });

  it('refuses an incompatible operator Wrangler and names the consented installer', async () => {
    const home = freshHome();
    recordFor(home);
    const said: string[] = [];
    await expect(cloudflareDeploymentStatus({
      readRetry,
      accountId: ACCOUNT,
      mycoHome: home,
      report: (line) => { said.push(line); },
      runner: runner({ 'wrangler --version': { stdout: ' ⛅️ wrangler 3.0.0\n' } }),
    })).rejects.toThrow('myco setup --create cloudflare');
  });
});

/**
 * The two flags that no longer apply to this target. A flag silently ignored is
 * a flag an operator believes did something; both are refused by name and the
 * verb is driven to prove it, rather than the help text being read back.
 */
describe('the flags this target refuses by name', () => {
  it('refuses --dir, naming what carries the deploy instead', async () => {
    const refused = await drive(['create', '--target', 'cloudflare', '--account-id', ACCOUNT, '--dir', '/some/checkout']);
    expect({ exited: refused.exited, names: /--dir is not a flag for this target/.test(refused.said) }).toEqual({ exited: true, names: true });
    expect(refused.said).toContain('travel in this binary');
  });

  it('refuses --no-drain and explains what a schema update does with running jobs', async () => {
    const refused = await drive(['update', '--target', 'cloudflare', '--account-id', ACCOUNT, '--no-drain']);
    expect({ exited: refused.exited, names: /--no-drain is not a flag for this target/.test(refused.said) }).toEqual({ exited: true, names: true });
    expect(refused.said).toContain('waits for nothing');
    expect(refused.said).toContain('A schema update stops the running jobs, and they start again by themselves after it.');
  });

  it('GATE: a flag this target refuses by name is answered before a flag that is merely absent', async () => {
    // An operator who passed a flag that does not apply here is told THAT,
    // rather than being sent to supply the account id a refused command would
    // never have used.
    const held = process.env.MYCO_HOME;
    process.env.MYCO_HOME = freshHome();
    try {
      const refused = await drive(['update', '--target', 'cloudflare', '--no-drain']);
      expect({ exited: refused.exited, names: /--no-drain is not a flag for this target/.test(refused.said) }).toEqual({ exited: true, names: true });
      expect(refused.said).not.toContain('--account-id');
    } finally {
      if (held === undefined) delete process.env.MYCO_HOME;
      else process.env.MYCO_HOME = held;
    }
  });
});

/**
 * The refusals as an operator meets them: one line on stderr and exit 1, from
 * the binary, with a `npx` on the PATH that answers the way a machine without
 * wrangler and a machine without a login answer.
 */
describe('what the CLI prints when this machine is not ready', () => {
  /** A directory holding an `npx` that answers as the script says. */
  const npxAnswering = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'myco-cf-npx-'));
    writeFileSync(join(dir, 'npx'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return dir;
  };

  const withEnvironment = async (npxDir: string, argv: string[], home = freshHome()): Promise<{ exited: boolean; said: string; printed: string }> => {
    const held = { home: process.env.MYCO_HOME, token: process.env.CLOUDFLARE_API_TOKEN, cwd: process.cwd() };
    process.env.MYCO_HOME = home;
    delete process.env.CLOUDFLARE_API_TOKEN;
    const controller = new AbortController();
    const subprocess = systemRunner();
    const pinned: CommandRunner = { run: (command, args, options) => command === 'node' ? Promise.resolve({ code: 0, stdout: 'v26.0.0', stderr: '' }) : subprocess.run(join(npxDir, 'npx'), args, { ...options, signal: controller.signal }) };
    process.chdir(home);
    const running = (async () => {
      try { return await drive(argv, pinned); }
      finally {
        controller.abort();
        process.chdir(held.cwd);
        if (held.home === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = held.home;
        if (held.token !== undefined) process.env.CLOUDFLARE_API_TOKEN = held.token;
      }
    })();
    activeDrives.set(running, controller);
    try { return await running; }
    finally { activeDrives.delete(running); }

  };

  it.skipIf(process.platform === 'win32')('GATE: with no wrangler, `server create --target cloudflare` prints the install refusal and exits 1', async () => {
    const refused = await withEnvironment(npxAnswering('echo "npm error canceled" >&2; exit 1'), ['create', '--target', 'cloudflare', '--account-id', ACCOUNT]);
    expect({ exited: refused.exited, lines: refused.said.split('\n').length }).toEqual({ exited: true, lines: 1 });
    expect(refused.said).toContain('pinned Wrangler');
    expect(refused.said).not.toContain('posix_spawn');
  });

  /**
   * A wrangler that answers every command a create runs, so the verb completes
   * without reaching Cloudflare. The metadata answer is rendered from the
   * constants the code reads, so a new filter does not leave this hanging on
   * the index it waits for.
   */
  const wranglerAnswers = (version: string, account: 'held' | 'empty' = 'held'): string => [
    'case "$*" in',
    ...(account === 'empty' ? ['  *"vectorize list --json"*) echo "[]";;', '  *"secrets-store store list"*) echo "✘ [ERROR] List request returned no stores." >&2; exit 1;;'] : []),
    `  *"vectorize list-metadata-index"*) echo '${JSON.stringify(VECTOR_METADATA_FIELDS.map((field) => ({ propertyName: field, indexType: field === 'created_at' ? 'Number' : 'String' })))}';;`,
    `  *"vectorize list --json"*) echo '[{"name":"${VECTOR_INDEX_NAME}"}]';;`,
    `  *"vectorize get"*) echo '{"config":{"dimensions":${VECTOR_INDEX_DIMENSIONS},"metric":"cosine"}}';;`,
    `  *"d1 execute"*) exec '${process.execPath.replaceAll("'","'\\''")}' '${fileURLToPath(new URL('./helpers/budget-d1.ts',import.meta.url)).replaceAll("'","'\\''")}' "$@";;`,
    '  *"d1 list --json"*) echo "[]";;',
    `  *"secret list --name"*) echo '[]';;`,
    `  *"secrets-store secret list"*) echo 'List request returned no secrets.' >&2; exit 1;;`,
    `  *"d1 create"*) echo 'database_id = "${DB_ID}"';;`,
    `  *"secrets-store store list"*) echo '${STORE}';;`,
    `  *"deployments status"*) echo '${deploymentAnswer('16a2423e-af96-4310-b61b-4e2b5fd1310b')}';;`,
    '  *" deploy "*) echo "https://myco-server.example.workers.dev"; echo "Current Version ID: 16a2423e-af96-4310-b61b-4e2b5fd1310b";;',
    '  *whoami*) echo "account";;',
    `  *--version*) echo " wrangler ${version}";;`,
    'esac',
  ].join('\n');

  it.skipIf(process.platform === 'win32')('GATE: a finished create names the record at the path THIS home holds it, not a literal home', async () => {
    const home = freshHome();
    const done = await withEnvironment(npxAnswering(wranglerAnswers(BUNDLED_WORKER_WRANGLER)), ['create', '--target', 'cloudflare', '--account-id', ACCOUNT], home);

    expect({ exited: done.exited, said: done.said }).toEqual({ exited: false, said: '' });
    // An operator with MYCO_HOME elsewhere is sent to the file that exists.
    expect(done.printed).toContain(join(home, 'server', 'cloudflare', 'record.json'));
    expect(done.printed).not.toContain('~/.myco');
    expect(existsSync(join(home, 'server', 'cloudflare', 'record.json'))).toBe(true);
  }, CLI_DRIVE_TIMEOUT_MS);

  it.skipIf(process.platform === 'win32')('a finished create names the two commands that follow it, in order', async () => {
    const done = await withEnvironment(npxAnswering(wranglerAnswers(BUNDLED_WORKER_WRANGLER)), ['create', '--target', 'cloudflare', '--account-id', ACCOUNT, '--url', 'https://myco.example.com']);
    expect(done.exited).toBe(false);
    const next = done.printed.slice(done.printed.indexOf('Next:'));
    expect(next).toBe([
      'Next:',
      '  1. myco server github-app --target cloudflare --url https://myco.example.com',
      '  2. myco server setup-owner --target cloudflare',
    ].join('\n'));
  }, CLI_DRIVE_TIMEOUT_MS);

  /** Every file under `dir`, with its bytes, so a test can say a command left a tree exactly as it found it. */
  const tree = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => { const file = join(entry.parentPath, entry.name); return [file.slice(dir.length), readFileSync(file, 'base64')]; }));
  const dirs = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name)).sort();

  for (const account of ['held', 'empty'] as const) {
    it.skipIf(process.platform === 'win32')(`GATE: --dry-run on ${account === 'held' ? 'an account holding a Deployment' : 'an empty account'} asks Cloudflare only what exists, leaves MYCO_HOME exactly as it was, and lists every step and binding`, async () => {
      const home = freshHome();
      if (account === 'held') {
        // A record in the single-directory layout: a verb that moved it would change the home.
        mkdirSync(join(home, 'server'), { recursive: true });
        writeFileSync(join(home, 'server', 'cloudflare.json'), JSON.stringify({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', bucketName: 'myco-server-blobs', versionId: 'v1', deployedAt: 'then', databaseId: DB_ID, storeId: STORE }));
      }
      const before = { files: tree(home), dirs: dirs(home) };
      const log = join(mkdtempSync(join(tmpdir(), 'myco-cf-plan-log-')), 'npx.log');
      const done = await withEnvironment(npxAnswering(`echo "$*" >> '${log}'\n${wranglerAnswers(BUNDLED_WORKER_WRANGLER, account)}`),
        ['create', '--target', 'cloudflare', '--account-id', ACCOUNT, '--dry-run'], home);
      expect({ exited: done.exited, said: done.said }).toEqual({ exited: false, said: '' });
      const ran = readFileSync(log, 'utf8').trim().split('\n').map((line) => line.replace('--no-install wrangler ', ''));
      const reads = /^(--version|whoami --json|d1 list --json|vectorize list --json|r2 bucket list|secrets-store store list --remote|secrets-store secret list \S+ --remote --page \d+ --per-page 100|secret list --name \S+)$/;
      expect(ran.filter((command) => !reads.test(command))).toEqual([]);
      expect({ files: tree(home), dirs: dirs(home) }).toEqual(before);
      expect(done.printed).toContain(`Cloudflare Deployment plan for account ${ACCOUNT}. Nothing was created or changed.`);
      const lines = account === 'held'
        ? ['reuse   d1 database myco-server', 'reuse   vectorize index myco-server-memory', `reuse   secrets store ${STORE}`]
        : ['create  d1 database myco-server', 'create  vectorize index myco-server-memory', 'create  secrets store account store'];
      for (const line of [...lines, 'create  r2 bucket myco-server-blobs', 'create  store secret myco-secret-wrap-key', 'apply   d1 migrations myco-server',
        'deploy  worker myco-server', 'create  worker secret SESSION_SECRET']) {
        expect(done.printed).toContain(line);
      }
      for (const binding of ['d1 MYCO_DB', 'r2 BUCKET', 'r2 RECOVERY_BUCKET', 'vectorize VECTORIZE', 'durable object CLOCK (DeploymentClock)', 'secrets store SECRET_WRAP_KEY']) {
        expect(done.printed).toContain(binding);
      }
      expect(done.printed).not.toContain('Next:');
    });
  }

  it.skipIf(process.platform === 'win32')('refuses an incompatible operator Wrangler with the setup command', async () => {
    const done = await withEnvironment(npxAnswering(wranglerAnswers('3.0.0')), ['create', '--target', 'cloudflare', '--account-id', ACCOUNT]);
    expect(done.exited).toBe(true);
    expect(done.said).toContain('myco setup --create cloudflare');
  }, CLI_DRIVE_TIMEOUT_MS);

  it('GATE: `server config` without a record names the file this home would hold it in', async () => {
    const held = process.env.MYCO_HOME;
    const home = freshHome();
    process.env.MYCO_HOME = home;
    try {
      const refused = await drive(['config']);
      expect(refused.exited).toBe(true);
      expect(refused.said).toContain(join(home, 'server', 'cloudflare', 'record.json'));
      expect(refused.said).not.toContain('~/.myco');
    } finally {
      if (held === undefined) delete process.env.MYCO_HOME;
      else process.env.MYCO_HOME = held;
    }
  });

  it.skipIf(process.platform === 'win32')('GATE: with no Cloudflare login, it names setup and CLOUDFLARE_API_TOKEN, and exits 1', async () => {
    const npxDir = npxAnswering(`case "$*" in *whoami*) echo '{"loggedIn":false}'; exit 1;; esac\necho " wrangler ${BUNDLED_WORKER_WRANGLER}"`);
    const refused = await withEnvironment(npxDir, ['create', '--target', 'cloudflare', '--account-id', ACCOUNT]);
    expect({ exited: refused.exited, lines: refused.said.split('\n').length }).toEqual({ exited: true, lines: 1 });
    expect(refused.said).toContain('myco setup --create cloudflare');
    expect(refused.said).toContain('CLOUDFLARE_API_TOKEN');
  });
});


it('names the explicit record file when a read-only plan rejects its URL', async () => {
  const home = freshHome();
  await expect(planCloudflareDeployment({ mycoHome: home, accountId: ACCOUNT, url: 'invalid-url', runner: runner() }))
    .rejects.toThrow(join(home, 'server', 'cloudflare', 'record.json'));
  expect(readdirSync(home)).toEqual([]);
});
