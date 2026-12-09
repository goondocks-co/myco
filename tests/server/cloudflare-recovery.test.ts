import { readLocalSecrets } from '@myco/server/local.js';
import { cloudflareWrappingKeyPath } from '@myco/server/cloudflare-wrapping-key.js';
import { expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Database } from 'bun:sqlite';
import { legacyBlob, seededSqlite } from '../myco-server/helpers/d1.js';
import { createRecoveryBundle, RECOVERY_RETRY } from '@myco/server/recovery-bundle.js';
import { assertRecoveryTenantChoice } from '@myco-server-worker/core/recovered-tenant.js';
import { restoreCloudflareDeployment } from '@myco/server/cloudflare-recovery.js';
import { BACKUP_GET_SPACING_MS, readDeploymentRecord } from '@myco/server/cloudflare.js';
import { VECTOR_INDEX_DIMENSIONS, VECTOR_METADATA_FIELDS } from '@myco/server/vector-config.js';
import type { CommandRunner } from '@myco/server/runner.js';
import type { CloudflareFetch } from '@myco/server/cloudflare.js';
import { createHash } from 'node:crypto';
import { SCHEMA_STEPS } from '../../packages/myco-server/src/db/schema.js';
import { migrationFileName } from '../../packages/myco-server/src/db/migrate.js';
import { SERVER_SCHEMA_VERSION } from '../../packages/myco-server/src/constants.js';
import { sqliteRelationalStore } from '../../packages/myco-server/src/platform/bun/sqlite.js';
import { catchUpProjections } from '../../packages/myco-server/src/db/projections/catchup.js';
import { deploymentSecretStore } from '../../packages/myco-server/src/core/secrets.js';
import { wrappingKeyFromText } from '../../packages/myco-server/src/platform/wrapping-key.js';
import { RECOVERED_SWITCH } from '../../packages/myco-server/src/core/embedding/switch-store.js';
import { asSchema41 } from './legacy-recovery-fixture.js';
import { seedRecoveryAuthority, recoveryAuthoritySnapshot, assertRecoveredAuthority } from './recovery-authority-fixture.js';
import { cloudflareResources, recoveryConfigurationOf } from '@myco/server/cloudflare-resources.js';
import { getPluginVersion } from '@myco/version.js';
import { run as runServer } from '@myco/cli/server.js';
import { R2_FIXTURE_KEY, signedFixtureR2 } from './helpers/r2.js';
import { runStatements } from './helpers/sql-statements.js';
import { restoreStorageKey, storageReadKeyStatus } from '@myco/server/storage-read-key.js';

const objects = { count: 1, bytes: 1 };

type RestoreOptions = Pick<Parameters<typeof restoreCloudflareDeployment>[0], 'fetch' | 'storageKeyPrompt' | 'storageKeyFile' | 'acceptSlowObjectCopy' | 'objectRetry' | 'networkRetry'>;

async function fixture(failVectorRead = false, { legacy = false, authority = false, extraBodies = 0 } = {}) {
  const reports: string[] = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-hosted-recovery-'));
  const source = path.join(root, 'artifact');
  const mycoHome = path.join(root, 'home');
  const secretsFile = path.join(root, 'independent.env');
  const legacyText = 'legacy hosted body';
  // The source held one blob from before generations existed, seeded before step 42 as its database held it.
  const data = seededSqlite({ beforeStep42: (db) => legacyBlob(db, { projectId: 'proj_1', key: createHash('sha256').update(legacyText).digest('hex'), size: Buffer.byteLength(legacyText) }) });
  if (authority) seedRecoveryAuthority(data);
  const sourceRecord = { ...cloudflareResources(), accountId: 'fixture-account', databaseId: 'source-database', storeId: 'f'.repeat(32), fleet: 2 };
  const wrapKey = Buffer.alloc(32, 7).toString('base64');
  const key = wrappingKeyFromText(async () => wrapKey, 'fixture');
  await deploymentSecretStore(sqliteRelationalStore(data), key).put('fixture', 'sealed-fixture-value', 'fixture', 1);
  data.exec("INSERT INTO schema_meta(key,value) VALUES('fixture_note','keep this finding')");
  // A switch building to a paid model, and a source embedding passes over, as the source Deployment held them.
  data.run(`INSERT INTO embedding_switches (slot, id, provider, model, endpoint, model_key, from_model_key, estimated_tokens, estimated_sources, progressed_at, state, reason, retry_at, failures, started_at, started_by, updated_at)
    VALUES ('deployment', 'recovered-switch', 'workers-ai', '@cf/baai/bge-base-en-v1.5', NULL, 'k2', 'k1', 10, 1, 1, 'building', NULL, NULL, 0, 1, 'mem_machine_1', 1)`);
  data.run(`INSERT INTO embedding_source_failures (project_id, type, record_id, model_key, revision, reason, recorded_at)
    VALUES ('proj_1', 'plan', 'gone', '', 'r1', 'its stored text is missing', 1)`);
  // One blob registered before generations and one under its own generation, each held under its own name at the source.
  const bodies = new Map<string, string>();
  const sourceObjects = new Map<string, string>();
  const generated = ['generation hosted body', ...Array.from({ length: extraBodies }, (_, i) => `extra hosted body ${i}`)];
  for (const [text, generation] of [[legacyText, null] as const, ...generated.map(text => [text, crypto.randomUUID()] as const)]) {
    const key = createHash('sha256').update(text).digest('hex');
    if (generation !== null) data.run(`INSERT INTO blobs (project_id, key, size, media_type, token_id, received_at, generation) VALUES ('proj_1', ?, ?, 'text/plain', 't', 1, ?)`, [key, Buffer.byteLength(text), generation]);
    bodies.set(key, text);
    sourceObjects.set(generation === null ? `proj_1/${key}` : `proj_1/${key}~${generation}`, text);
  }
  await createRecoveryBundle(source, {
    source: { target: 'cloudflare', locator: 'original' },
    snapshot: async (file) => {
      data.query('VACUUM INTO ?').run(file);
      if (legacy) {
        asSchema41(file);
        const snapshot = new Database(file);
        try {
          snapshot.run(`INSERT INTO cortex_instructions(project_id,id,agent_id,content,input_hash,generated_at)
            VALUES('proj_1','retired_instructions','user','old instructions','hash',1)`);
        } finally { snapshot.close(); }
      }
      return { configuration: recoveryConfigurationOf(sourceRecord), credentialsRequired: [] };
    },
    blob: async (object) => {
      const held = legacy ? [...sourceObjects].find(([name]) => name.startsWith(object.key))?.[1] : sourceObjects.get(object.source);
      if (held === undefined) throw new Error('unexpected blob');
      return new Response(held).body!;
    },
  });
  data.close();
  fs.writeFileSync(secretsFile, `SECRET_WRAP_KEY=${Buffer.alloc(32, 7).toString('base64')}\nSESSION_SECRET=fixture-session\nGITHUB_CLIENT_ID=fixture-client\nGITHUB_CLIENT_SECRET=fixture-client-secret\n`, { mode: 0o600 });
  const destination = new Database(':memory:');
  let loseImport = true;
  let creates = 0;
  const provisioned: Record<string, string[]> = { databaseName: [], bucketName: [], vectorIndexName: [], wrapKeySecretName: [] };
  const deployments: string[] = [];
  const secretCommands: string[] = [];
  let freshKeyInstalled = false;
  const runner: CommandRunner = { async run(_command, args, options) {
    if (_command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
    const flat = args.slice(2).join(' ');
    const answer = (stdout = '', code = 0) => ({ code, stdout, stderr: '' });
    if (flat === '--version') return answer('4.126.0');
    if (flat === 'whoami --json') return answer('fixture');
    expect(options?.env?.CLOUDFLARE_ACCOUNT_ID).toBe('fixture-account');
    if (flat === 'd1 list --json' || flat === 'vectorize list --json') return answer('[]');
    if (flat.startsWith('d1 create')) { provisioned.databaseName.push(args[4]!); creates++; return answer('11111111-2222-4333-8444-555555555555'); }
    if (flat.startsWith('r2 bucket create') || flat.startsWith('vectorize create ')) { provisioned[flat.startsWith('r2') ? 'bucketName' : 'vectorIndexName'].push(args[flat.startsWith('r2') ? 5 : 4]!); creates++; return answer(); }
    if (flat.startsWith('vectorize get ')) {
      if (failVectorRead) { failVectorRead = false; return answer('filter preparation unavailable', 1); }
      return answer(JSON.stringify({ config: { dimensions: VECTOR_INDEX_DIMENSIONS, metric: 'cosine' } }));
    }
    if (flat.startsWith('vectorize list-metadata-index ')) return answer(JSON.stringify(VECTOR_METADATA_FIELDS.map(propertyName => ({ propertyName, indexType: propertyName === 'created_at' ? 'Number' : 'String' }))));
    if (flat.startsWith('secrets-store store list')) return answer('f'.repeat(32));
    if (flat.startsWith('secrets-store secret create') || flat.startsWith('secret ')) {
      if (flat.startsWith('secrets-store secret create')) {
        const held = readLocalSecrets({ secretsFile: cloudflareWrappingKeyPath(mycoHome) }).SECRET_WRAP_KEY;
        freshKeyInstalled = held !== undefined && held !== wrapKey && options?.input === held;
        provisioned.wrapKeySecretName.push(args[args.indexOf('--name') + 1]!);
      }
      secretCommands.push(flat);
      return answer();
    }
    if (flat.startsWith('deployments list')) return answer('Worker not found [code: 10007]', 1);
    if (flat.startsWith('auth token')) return answer(JSON.stringify({ type: 'oauth', token: 'fixture-operator-token' }));
    if (args.includes('--command')) return answer(JSON.stringify([{ success: true, results: destination.query(args[args.indexOf('--command') + 1]!).all() }]));
    if (args.includes('--file')) {
      const file = args[args.indexOf('--file') + 1]!;
      destination.transaction(() => runStatements(destination, fs.readFileSync(file, 'utf8')))();
      if (loseImport && file.endsWith('/snapshot-0001.sql')) { loseImport = false; throw new Error('lost reply'); }
      return answer();
    }
    if (flat.startsWith('d1 migrations apply')) return answer();
    if (flat.startsWith('deploy ')) {
      expect(readDeploymentRecord(mycoHome)).toBeNull();
      const config = fs.readFileSync(path.join(options!.cwd!, args[args.indexOf('-c') + 1]!), 'utf8');
      deployments.push(config);
      if (config.includes('[limits]')) return answer('✘ [ERROR] CPU allowance refused [code: 100328]', 1);
      expect(destination.query("SELECT value FROM schema_meta WHERE key='fixture_note'").get()).toEqual({ value: 'keep this finding' });
      return answer('Current Version ID: 11111111-2222-4333-8444-555555555555\nhttps://fixture.account.workers.dev');
    }
    throw new Error(`unexpected ${flat}`);
  } };
  const stored = new Map<string, string>();
  const fetchObject: CloudflareFetch = async (url, init) => {
    const key = decodeURIComponent(url.slice(url.indexOf('/objects/') + '/objects/'.length));
    if (init.method === 'PUT') {
      stored.set(key, await new Response(init.body as Blob).text());
      return Response.json({ success: true });
    }
    return stored.has(key) ? new Response(stored.get(key)!) : new Response('absent', { status: 404 });
  };
  return { sourceRecord, provisioned, source, secretsFile, mycoHome, destination, deployments, secretCommands, key, wrapKey, creates: () => creates, bodies, stored, runner, fetchObject,
    reports, freshKeyInstalled: () => freshKeyInstalled,
    restore: (newSignIn = false, tenantMode: 'replacement' | 'fork' = 'replacement', newCredentials = false, options: RestoreOptions = {}) => restoreCloudflareDeployment({
      sourceRetired: true, tenantMode, source, secretsFile: newCredentials && newSignIn ? undefined : secretsFile, mycoHome, accountId: 'fixture-account', runner,
      newSignIn, newCredentials, fetch: fetchObject, acceptSlowObjectCopy: true, storageKeyPrompt: { isTTY: false, confirm: async () => { throw new Error('unexpected storage key prompt'); } },
      report: (line: string) => { reports.push(line); }, ...options,
    }),
    cleanup: () => { destination.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

it('stages a direct key after bucket creation, then accepts a replacement file and reuses verified objects', async () => {
  const f = await fixture(false, { extraBodies: 16 });
  const readOnly = { accessKeyId: 'fixtureReadOnly', secretAccessKey: 'fixture-wrong-permission' };
  const priorHome = process.env.MYCO_HOME;
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  const logs = spyOn(console, 'log').mockImplementation(line => f.reports.push(String(line)));
  const root = path.join(f.mycoHome, 'server', 'cloudflare');
  const staged = path.join(root, 'recovery-storage-key', 'key.json');
  const keyInput = path.join(path.dirname(staged), 'operator-input');
  let requested = 0;
  let active = 0;
  let peak = 0;
  const uploads: string[] = [];
  const answer = (canWrite: boolean): CloudflareFetch => async (url, init) => {
    const { hostname, pathname, searchParams } = new URL(url);
    expect(hostname).toBe('fixture-account.r2.cloudflarestorage.com');
    const [, bucket, ...segments] = pathname.split('/');
    expect(bucket).toBe(f.provisioned.bucketName[0]);
    if (searchParams.has('list-type')) return new Response('<ListBucketResult/>');
    requested++;
    expect(fs.statSync(staged).mode & 0o777).toBe(0o600);
    const key = segments.map(decodeURIComponent).join('/');
    peak = Math.max(peak, ++active);
    try {
      await Bun.sleep(5);
      if (init.method === 'GET') {
        return f.stored.has(key) ? new Response(f.stored.get(key)!)
          : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      }
      if (!canWrite && uploads.length > 0) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
      uploads.push(key);
      f.stored.set(key, await new Response(init.body).text());
      return new Response();
    } finally { active--; }
  };
  const restore = () => f.restore(false, 'replacement', false, {
    fetch: signedFixtureR2(answer(false), readOnly), acceptSlowObjectCopy: false,
    storageKeyPrompt: { isTTY: true, confirm: async () => {
      expect(f.provisioned.bucketName[0]).toMatch(/^myco-recovery-/);
      expect(requested).toBe(0);
      expect(f.reports.join('\n')).toContain(`Object Read & Write and apply it only to the ${f.provisioned.bucketName[0]} bucket`);
      return true;
    }, readKey: async () => readOnly },
  });
  try {
    await expect(restore()).rejects.toThrow('Cloudflare recovery import did not finish');
    expect(f.reports.filter(line => line.includes('still staged'))).toEqual([expect.stringContaining(staged)]);
    await expect(restore()).rejects.toThrow(/Object Read & Write.*--storage-key-from <file>.*delete the staged key file/);
    expect(peak).toBe(16);
    expect(active).toBe(0);
    await expect(restore()).rejects.toThrow('Object Read & Write');
    process.env.MYCO_HOME = f.mycoHome;
    fs.writeFileSync(keyInput, Object.values(R2_FIXTURE_KEY).join('\r\n') + '\r\n', { mode: 0o600 });
    const fetchR2 = signedFixtureR2(answer(true));
    await runServer(['restore', '--target', 'cloudflare', '--from', f.source, '--secrets-from', f.secretsFile,
      '--storage-key-from', keyInput, '--account-id', 'fixture-account', '--source-retired', '--yes'], {
      runner: f.runner, fetchImpl: Object.assign((url: RequestInfo | URL, init?: RequestInit) => fetchR2(String(url), init!), { preconnect: () => {} }),
    });
    assertRestoredObjects(f);
    expect(uploads).toHaveLength(f.stored.size);
    expect(fs.existsSync(staged)).toBe(false);
    expect(fs.existsSync(keyInput)).toBe(true);
    expect(storageReadKeyStatus(readDeploymentRecord(f.mycoHome)!, f.mycoHome)).toContain('absent on this machine');
    expect(f.reports.join('\n')).toContain('Myco removed its staged copy of the restore storage key');
    expect(f.reports.join('\n')).toContain('Any file supplied with --storage-key-from was left in place and still holds the write key.');
    for (const value of [...Object.values(readOnly), ...Object.values(R2_FIXTURE_KEY)]) expect(f.reports.join('\n')).not.toContain(value);
  } finally {
    if (priorHome === undefined) delete process.env.MYCO_HOME;
    else process.env.MYCO_HOME = priorHome;
    if (tty === undefined) Reflect.deleteProperty(process.stdin, 'isTTY');
    else Object.defineProperty(process.stdin, 'isTTY', tty);
    logs.mockRestore();
    f.cleanup();
  }
});

it('states both copy estimates and stops before importing or copying when --yes alone meets a restore without a storage key', async () => {
  const f = await fixture(false, { extraBodies: 2 });
  const priorHome = process.env.MYCO_HOME;
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
  const logs = spyOn(console, 'log').mockImplementation(line => f.reports.push(String(line)));
  const failures: string[] = [];
  const errors = spyOn(console, 'error').mockImplementation(line => failures.push(String(line)));
  const exit = spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit:${code}`); });
  try {
    process.env.MYCO_HOME = f.mycoHome;
    const restore = (...flags: string[]) => runServer(['restore', '--target', 'cloudflare', '--from', f.source, '--secrets-from', f.secretsFile,
      '--account-id', 'fixture-account', '--source-retired', '--yes', ...flags], { runner: f.runner, fetchImpl: Object.assign((url: RequestInfo | URL, init?: RequestInit) => f.fetchObject(String(url), init!), { preconnect: () => {} }) });
    await expect(restore()).rejects.toThrow('exit:1');
    const stopped = failures.join('\n');
    for (const said of ['stopped before copying stored objects', '4 stored objects would take under a minute (estimate)',
      '--storage-key-from <file>: a file holding an R2 API token’s Access Key ID on its first line and its Secret Access Key on its second',
      `Object Read & Write, and apply it only to the ${f.provisioned.bucketName[0]} bucket`, '--slow-object-copy: accept the rate-limited route']) expect(stopped).toContain(said);
    expect(f.reports).toContainEqual(expect.stringMatching(/^Stored objects to copy: 4 \(\d+ bytes\)\. Estimated copy time: under a minute with a storage key, under a minute over Cloudflare’s rate-limited route\.$/));
    expect(f.destination.query('SELECT count(*) AS n FROM sqlite_master').get()).toEqual({ n: 0 });
    expect(f.stored.size).toBe(0);
    await expect(restore('--slow-object-copy')).rejects.toThrow('exit:1');
    expect(failures.at(-1)).toContain('Cloudflare recovery import did not finish');
    await restore('--slow-object-copy');
    assertRestoredObjects(f);
  } finally {
    if (priorHome === undefined) delete process.env.MYCO_HOME;
    else process.env.MYCO_HOME = priorHome;
    if (tty === undefined) Reflect.deleteProperty(process.stdin, 'isTTY');
    else Object.defineProperty(process.stdin, 'isTTY', tty);
    logs.mockRestore();
    errors.mockRestore();
    exit.mockRestore();
    f.cleanup();
  }
});

it('refuses missing and malformed storage key inputs before staging or using a key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-restore-key-'));
  const storageKeyFile = path.join(root, 'input');
  const target = { accountId: 'fixture-account', bucketName: 'new-bucket' };
  const fetch: CloudflareFetch = async () => { throw new Error('unexpected key validation'); };
  try {
    await expect(restoreStorageKey(target, root, { objects, storageKeyFile, fetch })).rejects.toThrow('could not be read. No key was saved');
    for (const value of ['a'.repeat(10_000), 'id\nsecret\nthird']) {
      fs.writeFileSync(storageKeyFile, value);
      await expect(restoreStorageKey(target, root, { objects, storageKeyFile, fetch })).rejects.toThrow('No storage key was saved');
    }
    expect(fs.readdirSync(root)).toEqual(['input']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('reports the same cancellation from either restore storage key prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-restore-key-'));
  const target = { accountId: 'fixture-account', bucketName: 'new-bucket' };
  const cancel = async (): Promise<never> => { throw Object.assign(new Error('fixture cancellation'), { name: 'ExitPromptError' }); };
  const message = 'Cancelled. No storage key was saved. The restore stopped before copying stored objects. Run the same command again to be asked for a storage key.';
  try {
    for (const confirm of [cancel, async () => true]) {
      await expect(restoreStorageKey(target, root, { objects, report: () => {}, storageKeyPrompt: { isTTY: true, confirm, readKey: cancel } })).rejects.toThrow(message);
    }
    expect(fs.readdirSync(root)).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('refuses a storage key staged for another restore bucket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-restore-key-'));
  const target = { accountId: 'fixture-account', bucketName: 'old-bucket' };
  try {
    const options = { objects, report: () => {}, fetch: signedFixtureR2(async () => new Response()),
      storageKeyPrompt: { isTTY: true, confirm: async () => true, readKey: async () => R2_FIXTURE_KEY } };
    await restoreStorageKey(target, root, options);
    await expect(restoreStorageKey({ ...target, bucketName: 'new-bucket' }, root, options)).rejects.toThrow(/different Cloudflare account or bucket.*delete the staged key file/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('paces the management route after declining a key and retries transient reads and uploads', async () => {
  const f = await fixture(false, { extraBodies: 4 });
  let now = 0;
  let active = 0;
  let peak = 0;
  let throttleAt = 0;
  let resumedAt = 0;
  let firstKey: string | undefined;
  const starts: number[] = [];
  const faults = [
    { method: 'GET', status: 503 }, { method: 'PUT', status: 429 },
    { method: 'PUT', status: 503 }, { method: 'GET', status: 503, persisted: true },
  ];
  const fetch: CloudflareFetch = async (url, init) => {
    const target = new URL(url);
    expect(target.hostname).toBe('api.cloudflare.com');
    firstKey ??= url;
    starts.push(now);
    peak = Math.max(peak, ++active);
    try {
      const fault = faults[0];
      const key = decodeURIComponent(target.pathname.split('/objects/')[1]!);
      if (url === firstKey && fault !== undefined && fault.method === init.method && (!fault.persisted || f.stored.has(key))) {
        faults.shift();
        if (fault.status === 429) {
          throttleAt = now;
          return new Response(null, { status: 429, headers: { 'retry-after': '2' } });
        }
        if (init.method === 'PUT') resumedAt = now;
        return new Response(null, { status: fault.status });
      }
      await Bun.sleep(1);
      return await f.fetchObject(url, init);
    } finally { active--; }
  };
  const restore = () => f.restore(false, 'replacement', false, {
    fetch, storageKeyPrompt: { isTTY: true, confirm: async () => false },
    objectRetry: { ...RECOVERY_RETRY, objectReads: { attempts: 4, backoffMs: [] } },
    networkRetry: { now: () => now, sleep: async ms => { now += ms; } },
  });
  try {
    await expect(restore()).rejects.toThrow('Cloudflare recovery import did not finish');
    await restore();
    assertRestoredObjects(f);
    expect(faults).toEqual([]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(starts.slice(1).every((at, i) => at - starts[i]! >= BACKUP_GET_SPACING_MS)).toBe(true);
    expect(resumedAt - throttleAt).toBeGreaterThanOrEqual(2_000);
    expect(f.reports.join('\n')).toContain('The restore will use Cloudflare’s rate-limited route');
    expect(f.reports.join('\n')).toContain('Restore is waiting on Cloudflare');
    expect(f.reports.filter(line => line.startsWith('Copying stored object'))).toEqual(['Copying stored object 0 of 6', 'Copying stored object 6 of 6']);
    expect(f.reports.filter(line => line.startsWith('Copying proj_1/'))).toHaveLength(3);
  } finally { f.cleanup(); }
});

it('resumes data transfer on the same fresh resources and publishes only after bootstrap and credentials', async () => {
  const f = await fixture();
  try {
    const original = fs.readFileSync(path.join(f.source, 'myco.sqlite'));
    await expect(f.restore()).rejects.toThrow('Cloudflare recovery import did not finish');
    expect(readDeploymentRecord(f.mycoHome)).toBeNull();
    const journalFile = path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.json');
    const { vectorProvisioned: _vectorProvisioned, ...legacyJournal } = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    fs.writeFileSync(journalFile, JSON.stringify(legacyJournal));
    const result = await f.restore();
    expect(result.record.fleet).toBe(2);
    expect(f.reports).toContain('Recorded fleet 2 carried to the restored Deployment.');
    expect(f.reports).toContain('The restore will use Cloudflare’s rate-limited route for stored objects. Pass --storage-key-from <file> to write directly to the new bucket.');
    // The replacement's own producer is rendered the replacement's configuration, not its source's.
    const published = f.deployments.at(-1)!;
    expect(published).toContain('MYCO_RECOVERY_CONFIGURATION = ');
    expect(published).toContain(`\\"workerName\\":\\"${result.record.workerName}\\"`);
    expect(result.record.workerName).toMatch(/^myco-recovery-/);
    // Four resources, each created once: the database, the blob store, the recovery staging store, and the index.
    expect(f.creates()).toBe(4);
    expect(f.deployments).toHaveLength(3);
    expect(f.deployments[0]).not.toContain('d1_databases');
    expect(f.deployments[0]).not.toContain('triggers');
    expect(f.deployments[1]).toContain('MYCO_ORIGIN = "https://fixture.account.workers.dev"');
    expect(published).not.toContain('[limits]');
    expect(result.record.cpuLimitRefusedRelease).toBe(getPluginVersion());
    expect(JSON.parse(fs.readFileSync(journalFile, 'utf8')).cpuLimitRefusedRelease).toBe(getPluginVersion());
    expect(readDeploymentRecord(f.mycoHome)).toEqual(result.record);
    expect(fs.readFileSync(path.join(f.source, 'myco.sqlite'))).toEqual(original);
    assertRestoredObjects(f);
    // The switch waits for an admin on the replacement, and what the rebuilt index passes over is found again.
    expect(f.destination.query('SELECT state, reason, retry_at FROM embedding_switches').all()).toEqual([{ state: 'paused', reason: RECOVERED_SWITCH, retry_at: null }]);
    while ((await catchUpProjections(sqliteRelationalStore(f.destination), { budget: { calls: 200, wallMs: 10_000 } })).more);
    expect(f.destination.query('SELECT COUNT(*) AS n FROM embedding_source_failures').get()).toEqual({ n: 0 });
    await expect(f.restore()).rejects.toThrow('fresh MYCO_HOME');
  } finally { f.cleanup(); }
});

/**
 * The replacement database and bucket as the restore published them: every step is recorded once, the schema is the
 * bundled one, no lifecycle row survives from the source, and each blob is stored under the one generation the
 * restored rows register, never under its logical key.
 */
function assertRestoredObjects(f: Awaited<ReturnType<typeof fixture>>): void {
  expect(f.destination.query("SELECT value FROM schema_meta WHERE key = 'version'").get()).toEqual({ value: String(SERVER_SCHEMA_VERSION) });
  expect((f.destination.query('SELECT name FROM d1_migrations ORDER BY name').all() as { name: string }[]).map((row) => row.name))
    .toEqual(SCHEMA_STEPS.map(migrationFileName));
  for (const table of ['object_releases', 'recovery_holds', 'blob_reservations', 'backup_release_candidates']) {
    expect({ table, rows: f.destination.query(`SELECT COUNT(*) AS n FROM ${table}`).get() }).toEqual({ table, rows: { n: 0 } });
  }
  const rows = f.destination.query('SELECT key, generation FROM blobs ORDER BY key').all() as { key: string; generation: string }[];
  expect(new Set(rows.map((row) => row.generation)).size).toBe(1);
  expect(rows[0]!.generation).toMatch(/^[0-9a-f-]{36}$/);
  expect(Object.fromEntries(f.stored)).toEqual(Object.fromEntries(rows.map((row) => [`proj_1/${row.key}~${row.generation}`, f.bodies.get(row.key)!])));
}

it('restores a schema-41 artifact through the one migration applier, and copies each blob under the generation its restored row registers', async () => {
  const f = await fixture(false, { legacy: true });
  try {
    const original = fs.readFileSync(path.join(f.source, 'myco.sqlite'));
    const notice = "This backup includes older data this version no longer keeps (old instructions). It won't be restored.";
    await expect(f.restore()).rejects.toThrow('Cloudflare recovery import did not finish');
    expect(f.reports.filter((line) => line === notice)).toEqual([notice]);
    f.reports.length = 0;
    await f.restore();
    expect(f.reports.filter((line) => line === notice)).toEqual([notice]);
    expect(f.reports.join('\n')).not.toContain('schema step');
    expect(f.reports.join('\n')).not.toMatch(/#\d+/);
    assertRestoredObjects(f);
    expect(fs.readFileSync(path.join(f.source, 'myco.sqlite'))).toEqual(original);
  } finally { f.cleanup(); }
}, 90_000);

it('keeps the explicit sign-in choice across retry and installs no recovered GitHub credentials in new-signin mode', async () => {
  const f = await fixture();
  try {
    await expect(f.restore(true)).rejects.toThrow('Cloudflare recovery import did not finish');
    await expect(f.restore(false)).rejects.toThrow('same sign-in choice');
    expect(readDeploymentRecord(f.mycoHome)).toBeNull();
    fs.writeFileSync(f.secretsFile, `SECRET_WRAP_KEY=${f.wrapKey}\n`, { mode: 0o600 });
    await f.restore(true);
    expect(await deploymentSecretStore(sqliteRelationalStore(f.destination), f.key).get('fixture')).toBe('sealed-fixture-value');
    expect(f.secretCommands.some(command => command.startsWith('secret put SESSION_SECRET'))).toBe(true);
    expect(f.secretCommands.some(command => command.startsWith('secret bulk'))).toBe(false);
  } finally { f.cleanup(); }
});

it('resumes filter preparation on a confirmed index without adopting or recreating a resource', async () => {
  const f = await fixture(true);
  try {
    await expect(f.restore()).rejects.toThrow('filter preparation unavailable');
    const file = path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.json');
    const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(journal.vectorProvisioned).toBe(true);
    expect(journal.vectorCreated).toBe(false);
    expect(journal.pending).toBeUndefined();
    expect(readDeploymentRecord(f.mycoHome)).toBeNull();
    await expect(f.restore()).rejects.toThrow('Cloudflare recovery import did not finish');
    await f.restore();
    // Four resources, each created once: the database, the blob store, the recovery staging store, and the index.
    expect(f.creates()).toBe(4);
    // The staging store belongs to the replacement Worker, not to a name every Deployment would share.
    expect(readDeploymentRecord(f.mycoHome)?.recoveryBucketName).toBe(`${journal.name}-recovery`);
    expect(readDeploymentRecord(f.mycoHome)?.workerName).toBe(journal.name);
  } finally { f.cleanup(); }
});

it('refuses unconfirmed provisioning instead of creating another resource on retry', async () => {
  const f = await fixture();
  try {
    await expect(f.restore()).rejects.toThrow('did not finish');
    const file = path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.json');
    const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...journal, pending: `D1 ${journal.name}` }));
    await expect(f.restore()).rejects.toThrow('unconfirmed D1');
    // Four resources, each created once: the database, the blob store, the recovery staging store, and the index.
    expect(f.creates()).toBe(4);
    expect(readDeploymentRecord(f.mycoHome)).toBeNull();
  } finally { f.cleanup(); }
});

for (const tenantMode of ['replacement', 'fork'] as const) {
  it(`hosted ${tenantMode} prepares tenant identity once and refuses a different mode on resume`, async () => {
    const f = await fixture(false, { authority: true });
    try {
      const sourceBytes = fs.readFileSync(path.join(f.source, 'myco.sqlite'));
      const source = new Database(path.join(f.source, 'myco.sqlite'), { readonly: true });
      const sourceId = source.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
      const authorities = recoveryAuthoritySnapshot(source);
      source.close();
      await expect(f.restore(false, tenantMode)).rejects.toThrow('Cloudflare recovery import did not finish');
      const journalFile = path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.json');
      const before = fs.readFileSync(journalFile);
      await expect(f.restore(false, tenantMode === 'fork' ? 'replacement' : 'fork')).rejects.toThrow('same tenant mode');
      expect(fs.readFileSync(journalFile)).toEqual(before);
      const prepared = new Database(path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.sqlite'), { readonly: true });
      const preparedId = prepared.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
      assertRecoveredAuthority(prepared, authorities, tenantMode);
      prepared.close();
      const result = await f.restore(false, tenantMode);
      assertRecoveredAuthority(f.destination, authorities, tenantMode);
      expect(Bun.TOML.parse(f.deployments.at(-1)!)).toMatchObject({
        d1_databases: [{ database_name: result.record.databaseName, database_id: result.record.databaseId }],
        r2_buckets: [{ bucket_name: result.record.bucketName }, { bucket_name: result.record.recoveryBucketName }],
        vectorize: [{ index_name: result.record.vectorIndexName }],
        secrets_store_secrets: [{ store_id: result.record.storeId, secret_name: result.record.wrapKeySecretName }],
      });
      for (const field of ['databaseName', 'vectorIndexName', 'wrapKeySecretName'] as const) {
        expect(f.provisioned[field]).toEqual([result.record[field]!]);
        expect(result.record[field]).not.toBe(f.sourceRecord[field]);
      }
      expect(f.provisioned.bucketName).toEqual([result.record.bucketName, result.record.recoveryBucketName!]);
      for (const name of f.provisioned.bucketName) {
        expect(name).not.toBe(f.sourceRecord.bucketName);
        expect(name).not.toBe(f.sourceRecord.recoveryBucketName);
      }
      const publishedId = f.destination.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get();
      expect(publishedId).toEqual(preparedId);
      if (tenantMode === 'fork') {
        expect(preparedId.value).not.toBe(sourceId.value);
      } else expect(preparedId).toEqual(sourceId);
      expect(fs.readFileSync(path.join(f.source, 'myco.sqlite'))).toEqual(sourceBytes);
    } finally { f.cleanup(); }
  });
}

it('replacement requires source retirement; fork permits an independent live source', () => {
  expect(() => assertRecoveryTenantChoice()).toThrow('--source-retired');
  expect(() => assertRecoveryTenantChoice('replacement', true)).not.toThrow();
  expect(() => assertRecoveryTenantChoice('fork')).not.toThrow();
});

it('keeps a fresh wrapping key across keyless hosted recovery retries and publishes no sealed rows', async () => {
  const f = await fixture();
  try {
    fs.writeFileSync(f.secretsFile, '');
    await expect(f.restore(true, 'fork', true)).rejects.toThrow('Cloudflare recovery import did not finish');
    const journalFile = path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.json');
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    fs.writeFileSync(journalFile, JSON.stringify({ ...journal, discardedCredentials: journal.discardedCredentials.map((credential: { name: string }) => credential.name) }));
    const file = cloudflareWrappingKeyPath(f.mycoHome);
    const held = readLocalSecrets({ secretsFile: file }).SECRET_WRAP_KEY!;
    expect(held !== f.wrapKey).toBe(true);
    fs.unlinkSync(file);
    await expect(f.restore(true, 'fork', true)).rejects.toThrow(file);
    fs.writeFileSync(file, `SECRET_WRAP_KEY=${held}\n`, { mode: 0o600 });
    await expect(f.restore(true, 'fork')).rejects.toThrow('same --new-credentials choice');
    const result = await f.restore(true, 'fork', true);
    expect(readLocalSecrets({ secretsFile: file }).SECRET_WRAP_KEY === held).toBe(true);
    const store = deploymentSecretStore(sqliteRelationalStore(f.destination), wrappingKeyFromText(async () => held, 'fixture'));
    expect(await store.list()).toEqual([]);
    expect(result.credentialsToReenter?.some(credential => credential.name === 'fixture')).toBe(true);
    expect(f.freshKeyInstalled()).toBe(true);
    expect(f.reports.join('\n').includes(held)).toBe(false);
    expect(f.reports.join('\n').includes('sealed-fixture-value')).toBe(false);
  } finally { f.cleanup(); }
});

it('refuses a wrong hosted recovery key before writing a journal', async () => {
  const f = await fixture();
  try {
    fs.writeFileSync(f.secretsFile, `SECRET_WRAP_KEY=${Buffer.alloc(32, 4).toString('base64')}\n`);
    await expect(f.restore(true)).rejects.toThrow('cannot open all stored credentials');
    expect(fs.existsSync(path.join(f.mycoHome, 'server', 'cloudflare', 'recovery.json'))).toBe(false);
  } finally { f.cleanup(); }
});
