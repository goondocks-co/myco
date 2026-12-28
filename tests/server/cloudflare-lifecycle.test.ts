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
  rollbackCloudflareDeployment,
  destroyCloudflareDeployment,
  updateCloudflareDeployment,
  DEPLOY_CONFIG_NAME,
} from '@myco/server/cloudflare-lifecycle.js';
import { stagingDir, stagingRoot } from '@myco/server/cloudflare-stage.js';
import { readDeploymentRecord, writeDeploymentRecord, WranglerAbsent } from '@myco/server/cloudflare.js';
import { BUNDLED_WORKER_WRANGLER } from '@myco/worker-bundle.generated.js';
import { VECTOR_INDEX_DIMENSIONS, VECTOR_INDEX_NAME, VECTOR_METADATA_FIELDS } from '@myco/server/vector-config.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { MAINTENANCE_CLAIM_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import type { CommandRunner, CommandResult } from '@myco/server/runner.js';
import { systemRunner, CommandTimedOut } from '@myco/server/runner.js';
import { WORKER_UPDATE_RETRY_MS } from '@myco/server/cloudflare-worker-update.js';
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

describe('a new database and a bucket that already exists', () => {
  const heldBucket = (name = 'myco-server-blobs') => ({ 'r2 bucket list': { stdout: `name: ${name}\ncreation_date: 2026-01-01\n` } });

  it('refuses before creating anything, naming the bucket and the next command', async () => {
    const { home, options } = setup();
    const selected = runner(heldBucket());
    await expect(createCloudflareDeployment({ ...options, runner: selected })).rejects.toThrow(`R2 bucket myco-server-blobs already exists, but no D1 database myco-server does, so a new database would not know the objects in it. Nothing was created. If this Deployment should use that bucket, run: myco server create --target cloudflare --account-id ${ACCOUNT} --adopt-bucket.`);
    expect(calls.some((c) => c.args.join(' ').includes('d1 create'))).toBe(false);
    expect(readDeploymentRecord(home)).toBeNull();
  });
});

describe('create', () => {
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
});
