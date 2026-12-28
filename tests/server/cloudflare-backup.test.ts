import { R2_FIXTURE_KEY, signedFixtureR2 } from './helpers/r2.js';
import { BACKUP_COPY_STOPPED_NOTICE, HOSTED_BACKUP_CONTINUE_NOTICE, HOSTED_BACKUP_PAUSE_NOTICE } from '@goondocks/myco-shared/backup-words';
import { describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupCloudflareDeployment, cloudflareRecoveryHoldOf } from '@myco/server/cloudflare-backup.js';
import { D1_EXPORT_CANCEL_MARGIN_MS, D1ExportRecordUnreadable, exportRecordPath } from '@myco/server/cloudflare-d1-export.js';
import * as cloudflare from '@myco/server/cloudflare.js';
import { writeDeploymentRecord, type CloudflareFetch, type OperatorObjectTimeouts } from '@myco/server/cloudflare.js';
import { abandonRecoveryHold, RECOVERY_RETRY, type RecoveryRetryPolicy } from '@myco/server/recovery-bundle.js';
import { type CommandRunner } from '@myco/server/runner.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { recoveryHoldSql } from '@myco-server-worker/db/recovery/holds.js';
import { SCHEMA_QUERY } from '@myco-server-worker/db/recovery/schema-catalogue.js';
import { recoveryConfigurationOf } from '@myco/server/cloudflare-resources.js';
import { HOSTED_RECOVERY_CREDENTIAL_NAMES } from '@myco-server-worker/core/recovery-staging.js';
import * as blobs from '@myco-server-worker/platform/bun/blobs.js';

/** The production attempt bounds with no waits between attempts, so a test exercises the bound without sleeping. */
const IMMEDIATE_RETRY: RecoveryRetryPolicy = {
  objectReads: { ...RECOVERY_RETRY.objectReads, backoffMs: [0] },
  holdReads: { ...RECOVERY_RETRY.holdReads, backoffMs: [0] },
  holdRounds: { ...RECOVERY_RETRY.holdRounds, backoffMs: [0] },
  snapshots: { ...RECOVERY_RETRY.snapshots, backoffMs: [0] },
};

const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const literal = (value: unknown): string => {
  if (value === null) return 'NULL';
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  if (typeof value === 'string') return "'" + value.replaceAll("'", "''") + "'";
  return String(value);
};

function simulatedNetwork() {
  let at = 0;
  const pauses: number[] = [];
  return {
    retry: { now: () => at, sleep: async (ms: number) => { pauses.push(ms); at += ms; }, random: () => 0.5 },
    advance: (ms: number) => { at += ms; }, get at() { return at; }, pauses,
  };
}

const noninteractiveStorageKey = {
  isTTY: false, confirm: async () => { throw new Error('Unexpected confirmation'); },
};

function fixture() {
  const source = sqliteEnv();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-cloud-backup-'));
  const mycoHome = path.join(root, 'home');
  const destination = path.join(root, 'archive');
  const record = { accountId: 'fixture-account', databaseId: 'fixture-database', databaseName: 'myco-server',
    bucketName: 'myco-server-blobs', workerName: 'myco-server', storeId: 'fixture-store',
    vectorIndexName: 'fixture-vectors', wrapKeySecretName: 'fixture-wrap-key',
    versionId: 'fixture-version', deployedAt: '2026-09-13T00:00:00.000Z' };
  writeDeploymentRecord({ ...record, ...{ unexpectedCredential: 'fixture-private-value' } }, mycoHome);
  const bytes = new Uint8Array([0, 1, 127, 128, 255]);
  const digest = createHash('sha256').update(bytes).digest('hex');
  // The blob was uploaded under its own generation: R2 holds it under that name, and the artifact keeps the logical key.
  const generation = crypto.randomUUID();
  source.sqlite.run(`INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at,generation)
    VALUES ('proj_1',?,?,'application/octet-stream','mt_fixture',1,?)`, [digest, bytes.length, generation]);
  source.sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,title)
    VALUES ('proj_1','s_backup','m_fixture','mt_fixture',1,1,'Recovered 🌱 title')`);
  const backupKey = 'backups/lineage__1__bk_pinned.jsonl';
  const backupBody = '{"format":"myco-backup/1"}\n';
  const backupObjects = new Map<string, string>();
  const addBackup = (id: string, key: string) => {
    source.sqlite.run(`INSERT INTO backups (id, key, created_at, size_bytes, counts_json, schema_version, producer, pinned) VALUES (?,?,1,?,'{}',13,'fixture',1)`, [id, key, Buffer.byteLength(backupBody)]);
    backupObjects.set(key, backupBody);
  };
  addBackup('pinned', backupKey);
  source.sqlite.exec('CREATE TABLE recovery_fixture(id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, bytes BLOB)');
  source.sqlite.run('INSERT INTO recovery_fixture VALUES (71, NULL, NULL)');
  source.sqlite.run('DELETE FROM recovery_fixture');
  const body = "line; one\nquoted '🌱' /* text */ -- still text";
  source.sqlite.run('INSERT INTO recovery_fixture VALUES (3, ?, ?)', [body, bytes]);
  let drift = false;
  let downloadFails = false;
  let metadataReads = 0;
  const calls: string[][] = [];
  /** Every export that found a file already at its output path, which a clean attempt never leaves. */
  const leftovers: string[] = [];
  const statements: Array<{ sql: string; timeoutMs?: number }> = [];
  const runner: CommandRunner = { async run(command, args, options) {
    if (command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
    if (args.includes('--version')) return { code: 0, stdout: '4.124.0', stderr: '' };
    if (args.includes('whoami')) return { code: 0, stdout: '{"loggedIn":true}', stderr: '' };
    calls.push([...args]);
    expect(command).toBe('npx');
    expect(args.slice(0, 2)).toEqual(['--no-install', 'wrangler']);
    expect(options?.env?.CLOUDFLARE_ACCOUNT_ID).toBe(record.accountId);
    expect(options?.cwd?.startsWith(mycoHome)).toBe(true);
    if (args.includes('auth')) return { code: 0, stdout: JSON.stringify({ type: 'oauth', token: 'fixture-operator-token' }), stderr: '' };
    expect(fs.readFileSync(args[args.indexOf('-c') + 1]!, 'utf8')).toContain(record.databaseId);
    if (args.includes('execute')) {
      const statement = args[args.indexOf('--command') + 1]!;
      // Every statement carries its own window. A recovery hold is opened and released by these commands, so one that
      // answers nothing would hold an operator, and its child would keep a mutation alive that nothing waits on.
      expect(options?.timeoutMs).toBeGreaterThan(0);
      statements.push({ sql: statement, timeoutMs: options?.timeoutMs });
      // The drift lands between the snapshot's two schema reads; the hold's own statements are not those reads.
      if (drift && statement.includes('sqlite_master') && ++metadataReads === 2) source.sqlite.exec('CREATE TABLE changed_schema(id TEXT)');
      const rows = source.sqlite.query(statement).all();
      return { code: 0, stdout: JSON.stringify([{ success: true, results: rows }]), stderr: '' };
    }
    throw new Error(`unexpected provider command ${args.join(' ')}`);
  } };
  /** The export SQL of `tables`, as the provider writes it. */
  const exportSql = (tables: readonly string[]): string => {
    const sql = ['PRAGMA defer_foreign_keys=TRUE;'];
    for (const table of tables) {
      if (table === 'sqlite_sequence') sql.push('DELETE FROM sqlite_sequence;');
      else sql.push(source.sqlite.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)!.sql + ';');
      for (const row of source.sqlite.query<Record<string, unknown>, []>(`SELECT * FROM ${quote(table)}`).all()) {
        sql.push(`INSERT INTO ${quote(table)} (${Object.keys(row).map(quote).join(',')}) VALUES (${Object.values(row).map(literal).join(',')});`);
      }
    }
    return sql.join('\n');
  };
  const exportEndpoint = `https://api.cloudflare.com/client/v4/accounts/${record.accountId}/d1/database/${record.databaseId}/export`;
  const queryEndpoint = `https://api.cloudflare.com/client/v4/accounts/${record.accountId}/d1/database/${record.databaseId}/query`;
  /** Every read sent over the API, in order; `queryFails` answers one in place of the database where it returns a response. */
  const queries: string[] = [];
  let queryFails: (sql: string, n: number) => Response | null = () => null;
  const signedPrefix = 'https://signed.fixture/d1/';
  /** Every export the provider started, by the bookmark it answered; a poll completes it unless `stays` says otherwise. */
  const exports: Array<{ bookmark: string; tables: string[]; polls: number }> = [];
  const exportCalls: Array<{ bookmark: string | null }> = [];
  let stays: (job: { bookmark: string; polls: number }) => boolean = () => false;
  let download: (bookmark: string, attempt: number) => Response | null = () => null;
  let downloads = 0;
  const answer = (result: Record<string, unknown>) => Response.json({ success: true, errors: [], messages: [], result: { success: true, messages: [], ...result } });
  const fetchObject: CloudflareFetch = async (input, init) => {
    if (String(input) === queryEndpoint) {
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-operator-token');
      const { sql, params = [] } = JSON.parse(String(init?.body)) as { sql: string; params?: string[] };
      queries.push(sql);
      const failed = queryFails(sql, queries.length);
      if (failed !== null) return failed;
      // The drift lands between the snapshot's two schema reads.
      if (drift && sql.includes('sqlite_master') && ++metadataReads === 2) source.sqlite.exec('CREATE TABLE changed_schema(id TEXT)');
      return Response.json({ success: true, errors: [], messages: [], result: [{ success: true, results: source.sqlite.query(sql).all(...params), meta: {} }] });
    }
    if (String(input) === exportEndpoint) {
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-operator-token');
      const body = JSON.parse(String(init?.body)) as { output_format: string; dump_options: { tables: string[] }; current_bookmark?: string };
      expect(body.output_format).toBe('polling');
      // A fake that answers without end would hide an unbounded poll behind a hung suite.
      if (exportCalls.length >= 5_000) throw new Error('the export was polled without end');
      exportCalls.push({ bookmark: body.current_bookmark ?? null });
      if (body.current_bookmark === undefined) {
        const job = { bookmark: `bm-${exports.length + 1}`, tables: body.dump_options.tables, polls: 0 };
        exports.push(job);
        return answer({ type: 'export', status: 'active', at_bookmark: job.bookmark });
      }
      const job = exports.find((j) => j.bookmark === body.current_bookmark);
      if (job === undefined) return Response.json({ success: false, errors: [{ code: 7500, message: 'unknown bookmark' }] }, { status: 400 });
      job.polls += 1;
      if (stays(job)) return answer({ type: 'export', status: 'active', at_bookmark: job.bookmark });
      return answer({ type: 'export', status: 'complete', at_bookmark: job.bookmark, result: { filename: 'd1.sql', signed_url: `${signedPrefix}${job.bookmark}` } });
    }
    if (String(input).startsWith(signedPrefix)) {
      // The signed download is a capability of its own, fetched without the operator's credential.
      expect(new Headers(init?.headers).get('Authorization')).toBeNull();
      const bookmark = String(input).slice(signedPrefix.length);
      downloads += 1;
      if (fs.existsSync(path.join(destination, '.snapshot', 'd1.sql'))) leftovers.push(bookmark);
      const job = exports.find((j) => j.bookmark === bookmark)!;
      const sql = exportSql(job.tables);
      return download(bookmark, downloads) ?? new Response(sql, { headers: { 'content-length': String(new TextEncoder().encode(sql).byteLength) } });
    }
    const prefix = `https://api.cloudflare.com/client/v4/accounts/${record.accountId}/r2/buckets/${record.bucketName}/objects/`;
    expect(String(input).startsWith(prefix)).toBe(true);
    const key = String(input).slice(prefix.length);
    expect([`proj_1/${digest}~${generation}`, ...backupObjects.keys()]).toContain(key);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture-operator-token');
    return downloadFails ? new Response('object unavailable', { status: 503 }) : new Response(backupObjects.get(key) ?? bytes);
  };
  const keyProbe = signedFixtureR2(async url => {
    expect(url).toBe(`https://${record.accountId}.r2.cloudflarestorage.com/${record.bucketName}?list-type=2&max-keys=1`);
    return new Response('<ListBucketResult/>');
  });
  const storageHost = `${record.accountId}.r2.cloudflarestorage.com`;
  const signedFetch = (object: (key: string) => Promise<Response>): CloudflareFetch => {
    const signed = signedFixtureR2(async url => {
      const target = new URL(url);
      expect(target.pathname.startsWith(`/${record.bucketName}/`)).toBe(true);
      return object(target.pathname.slice(record.bucketName.length + 2));
    });
    return (url, init) => {
      const target = new URL(url);
      if (target.host === storageHost) return target.search ? keyProbe(url, init) : signed(url, init);
      expect(target.pathname).not.toContain('/r2/');
      return fetchObject(url, init);
    };
  };
  return { source, root, mycoHome, destination, record, runner, calls, leftovers, statements, body, bytes, digest, backupKey, backupBody,
    addBackup, backupObjects, signedFetch, keyProbe,
    /** Every export the provider was asked to start, and every request made of the export API. */
    exports: () => exports, exportCalls: () => exportCalls, downloads: () => downloads,
    /** Every read sent over the D1 API; answer one with `fail` in place of the database. */
    queries: () => queries, queryFailsWith: (fail: (sql: string, n: number) => Response | null) => { queryFails = fail; },
    /** Keep an export running for as long as `rule` says; lose a download where `lost` answers a response. */
    exportStays: (rule: (job: { bookmark: string; polls: number }) => boolean) => { stays = rule; },
    downloadFailsWith: (lost: (bookmark: string, attempt: number) => Response | null) => { download = lost; },
    /** The key R2 holds the registered blob's bytes under. */
    blobSource: `proj_1/${digest}~${generation}`,
    fetchObject,
    drift: () => { drift = true; }, downloadFails: (value: boolean) => { downloadFails = value; },
    backup: (use: { fetch?: CloudflareFetch; runner?: CommandRunner; timeouts?: OperatorObjectTimeouts; networkRetry?: Parameters<typeof backupCloudflareDeployment>[0]['networkRetry']; report?: (line: string) => void; retry?: RecoveryRetryPolicy; d1Export?: Parameters<typeof backupCloudflareDeployment>[0]['d1Export']; destination?: string; storageKeyPrompt?: Parameters<typeof backupCloudflareDeployment>[0]['storageKeyPrompt'] } = {}) =>
      backupCloudflareDeployment({ accountId: record.accountId, mycoHome, destination: use.destination ?? destination, runner: use.runner ?? runner,
        fetch: use.fetch ?? fetchObject,
        storageKeyPrompt: use.storageKeyPrompt ?? noninteractiveStorageKey,
        retry: use.retry ?? IMMEDIATE_RETRY, timeouts: use.timeouts, networkRetry: use.networkRetry ?? simulatedNetwork().retry, report: use.report ?? (() => {}), d1Export: use.d1Export ?? { pollMs: 0, sleep: async () => {} } }),
    cleanup: () => { source.sqlite.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

it('reconstructs FTS and triggers, preserves sequence high-water and exact values, and resumes interrupted R2 copy', async () => {
  const f = fixture();
  try {
    f.downloadFails(true);
    const reports: string[] = [];
    await expect(f.backup({ report: line => reports.push(line) })).rejects.toThrow('HTTP 503');
    expect(reports).toContain(BACKUP_COPY_STOPPED_NOTICE);
    expect(reports.filter(line => line === HOSTED_BACKUP_PAUSE_NOTICE)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(f.destination, 'recovery.json'), 'utf8')).status).toBe('content');
    f.downloadFails(false);
    expect(reports.filter(line => line.includes('myco server storage-key --target cloudflare'))).toHaveLength(1);
    const signedReads: string[] = [];
    const refusals = [429, 503, 403];
    const fetch = f.signedFetch(async key => {
      const status = key === f.blobSource ? refusals.shift() : undefined;
      if (status !== undefined) return new Response(null, { status });
      signedReads.push(key);
      return new Response(key === f.blobSource ? f.bytes : f.backupObjects.get(key));
    });
    await expect(f.backup({
      report: line => reports.push(line), fetch,
      storageKeyPrompt: { isTTY: true, confirm: async () => { reports.push('Confirmed'); return true; }, readKey: async () => R2_FIXTURE_KEY },
    })).rejects.toThrow('myco server storage-key --target cloudflare');
    // The database copy is held, so the continued run asks for the key and announces no pause.
    expect(reports.indexOf('Confirmed')).toBeLessThan(reports.indexOf(HOSTED_BACKUP_CONTINUE_NOTICE));
    expect(reports.filter(line => line === HOSTED_BACKUP_PAUSE_NOTICE)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(f.destination, 'recovery.json'), 'utf8')).status).toBe('content');
    const result = await f.backup({ fetch });
    expect(signedReads.sort()).toEqual([f.blobSource, f.backupKey].sort());
    expect(result.status).toBe('complete');
    // The producer's hold and both schema reads go over the operator login to the query endpoint, not a subprocess.
    expect(f.queries().filter((sql) => sql.includes('sqlite_master')).length).toBeGreaterThanOrEqual(2);
    expect(f.queries().some((sql) => sql.includes('recovery_holds'))).toBe(true);
    expect(f.statements.filter((s) => s.sql.includes('sqlite_master'))).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('fixture-private-value');
    // The backup records the record's resolved recovery configuration and the version it runs, and every credential name.
    expect(result.snapshot!.configuration).toEqual({ ...recoveryConfigurationOf(f.record), versionId: f.record.versionId, deployedAt: f.record.deployedAt });
    expect(result.snapshot!.configuration.recoveryBucketName).toBe('myco-server-recovery');
    expect(result.snapshot!.credentialsRequired).toEqual([...HOSTED_RECOVERY_CREDENTIAL_NAMES]);
    // The operator's provider token and the record's unrecognised private field are secret sentinels no manifest carries.
    const manifestText = fs.readFileSync(path.join(f.destination, 'recovery.json'), 'utf8');
    for (const sentinel of ['fixture-private-value', 'fixture-operator-token']) expect(manifestText).not.toContain(sentinel);
    expect(f.exports()).toHaveLength(1);
    expect(f.exports()[0]!.tables).toContain('sqlite_sequence');
    expect(new Uint8Array(fs.readFileSync(path.join(f.destination, 'blobs', 'proj_1', f.digest)))).toEqual(f.bytes);
    expect(fs.readFileSync(path.join(f.destination, 'blobs', f.backupKey), 'utf8')).toBe(f.backupBody);
    const recovered = new Database(path.join(f.destination, 'myco.sqlite'));
    try {
      expect(recovered.query('SELECT * FROM recovery_fixture').get()).toEqual({ id: 3, body: f.body, bytes: f.bytes });
      expect(recovered.query("INSERT INTO recovery_fixture(body) VALUES('next') RETURNING id").get()).toEqual({ id: 72 });
      expect(recovered.query("SELECT rowid FROM search_documents_fts WHERE search_documents_fts MATCH 'Recovered'").all()).toHaveLength(1);
      recovered.exec("UPDATE sessions SET title='Continuation proof' WHERE session_id='s_backup'");
      expect(recovered.query("SELECT rowid FROM search_documents_fts WHERE search_documents_fts MATCH 'Continuation'").all()).toHaveLength(1);
      expect(recovered.query('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { recovered.close(); }
    expect(f.source.sqlite.query("SELECT title FROM sessions WHERE session_id='s_backup'").get()).toEqual({ title: 'Recovered 🌱 title' });
  } finally { f.cleanup(); }
});

it('refuses to export while this Deployment\'s own producer holds the database, and starts no export beside it (#1484)', async () => {
  const f = fixture();
  try {
    f.source.sqlite.run("INSERT INTO recovery_holds(token, acquired_at, holder) VALUES ('00000000-0000-4000-8000-00000000abcd', 1790000000000, 'producer')");
    const failure = await f.backup().then(() => null, (error: Error) => error.message);
    expect(failure).toContain('an automatic backup of this Deployment has been running since 2026-09-21');
    expect(f.exportCalls()).toEqual([]);
    // The hold it opened protected nothing: it is released as abandoned, not left open to defer the producer (#1493 G1).
    expect(failure).toContain('recovery hold was released, since it protected nothing yet');
    expect(f.source.sqlite.query("SELECT released_at IS NOT NULL AS released, release_reason FROM recovery_holds WHERE holder = 'operator'").all())
      .toEqual([{ released: 1, release_reason: 'abandoned' }]);
    expect(fs.existsSync(path.join(f.destination, '.recovery-hold.json'))).toBe(false);
    // Once the producer's attempt ends, the backup runs.
    f.source.sqlite.run("UPDATE recovery_holds SET released_at = 1790000001000, release_reason = 'complete' WHERE holder = 'producer'");
    expect((await f.backup()).status).toBe('complete');
  } finally { f.cleanup(); }
});

it('refuses a D1 export under maintenance and reserves the first start after release', async () => {
  const f = fixture();
  try {
    const entry = () => f.source.sqlite.query("SELECT value FROM schema_meta WHERE key='recovery_export_start'").get();
    f.source.sqlite.run("INSERT INTO schema_meta VALUES ('maintenance_claim', '{}')");
    await expect(f.backup()).rejects.toThrow('A maintenance claim is held. No D1 export was started.');
    expect(f.exportCalls()).toEqual([]);
    expect(entry()).toBeNull();
    f.source.sqlite.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
    const token = crypto.randomUUID(), reservedAt = Date.now();
    f.source.sqlite.run("INSERT INTO recovery_holds(token, acquired_at, holder) VALUES (?, ?, 'operator')", [token, reservedAt]);
    const otherHome = path.join(f.mycoHome, 'other-machine');
    writeDeploymentRecord(f.record, otherHome);
    const other = cloudflareRecoveryHoldOf({ accountId: f.record.accountId, mycoHome: otherHome, runner: f.runner });
    f.source.sqlite.run("INSERT INTO schema_meta VALUES ('recovery_export_start', ?)", [JSON.stringify({ attempt: `operator:${token}:${crypto.randomUUID()}`, reserved_at: reservedAt })]);
    expect(await other.release(token, 'abandoned')).toMatchObject({ state: 'released' });
    const competing = entry();
    expect(competing).toMatchObject({ value: expect.any(String) });
    const refused = await f.backup().catch((error: Error) => error.message);
    expect(refused).toContain(`Another D1 export start is reserved by an operator backup since ${new Date(reservedAt).toISOString()}`);
    expect(refused).toContain(`--token ${token} --abandon from any machine`);
    expect(f.exportCalls()).toEqual([]);
    expect(entry()).toEqual(competing);
    f.source.sqlite.run("DELETE FROM schema_meta WHERE key='recovery_export_start'");
    let observed: unknown;
    expect((await f.backup({ fetch: async (url, init) => {
      if (String(url).endsWith('/export') && JSON.parse(String(init?.body)).current_bookmark === undefined) observed = entry();
      return f.fetchObject(url, init);
    } })).status).toBe('complete');
    expect(observed).toMatchObject({ value: expect.any(String) });
    expect(entry()).toBeNull();
    const destination = path.join(f.root, 'ambiguous-export');
    await expect(f.backup({ destination, fetch: async (url, init) => {
      const answer = await f.fetchObject(url, init);
      return String(url).endsWith('/export') ? new Response(null, { status: 503 }) : answer;
    } })).rejects.toThrow('had no answer that says whether it started');
    const unanswered = entry();
    expect(unanswered).toMatchObject({ value: expect.any(String) });
    await expect(f.backup({ destination })).rejects.toThrow('Its reservation stays held');
    expect(f.exports()).toHaveLength(2);
    expect(entry()).toEqual(unanswered);
    const held = f.source.sqlite.query<{ token: string }, []>("SELECT token FROM recovery_holds WHERE holder = 'operator' AND released_at IS NULL").get()!;
    expect(await other.release(held.token, 'abandoned')).toMatchObject({ state: 'released' });
    const owner = cloudflareRecoveryHoldOf({ accountId: f.record.accountId, mycoHome: f.mycoHome, runner: f.runner });
    expect(await owner.inspect(held.token)).toMatchObject({ state: 'released' });
    expect(entry()).toEqual(unanswered);
    expect((await abandonRecoveryHold(destination, owner)).state).toBe('released');
    expect(entry()).toBeNull();
  } finally { f.cleanup(); }
});

it('resumes an operator backup after the unanswered export margin', async () => {
  const f = fixture();
  let now = Date.now();
  const d1Export = { now: () => now, pollMs: 0 };
  const first = new Date(now + D1_EXPORT_CANCEL_MARGIN_MS).toISOString();
  try {
    await expect(f.backup({ d1Export, fetch: async (url, init) => {
      const answer = await f.fetchObject(url, init);
      return String(url).endsWith('/export') ? new Response(null, { status: 503 }) : answer;
    } })).rejects.toThrow(first);
    await expect(f.backup({ d1Export })).rejects.toThrow(first);
    const receipt = exportRecordPath(path.join(f.mycoHome, 'server', 'cloudflare'), f.record.databaseId!);
    const saved = fs.readFileSync(receipt);
    fs.writeFileSync(receipt, '{');
    await expect(f.backup({ d1Export })).rejects.toBeInstanceOf(D1ExportRecordUnreadable);
    fs.writeFileSync(receipt, saved);
    expect(f.exportCalls()).toEqual([{ bookmark: null }]);
    now += D1_EXPORT_CANCEL_MARGIN_MS + 1;
    expect((await f.backup({ d1Export })).status).toBe('complete');
    expect(f.exports()).toHaveLength(2);
    expect(f.source.sqlite.query("SELECT value FROM schema_meta WHERE key='recovery_export_start'").get()).toBeNull();
  } finally { f.cleanup(); }
});

it('refuses schema drift and leaves the artifact incomplete', async () => {
  const f = fixture();
  try {
    f.drift();
    await expect(f.backup()).rejects.toThrow('schema or configuration changed');
    expect(fs.existsSync(path.join(f.destination, 'myco.sqlite'))).toBe(false);
    expect(f.calls.some((call) => call.includes('get'))).toBe(false);
    // A snapshot that saw its source change is not a transient failure, so it is not captured again.
    expect(f.exports()).toHaveLength(1);
  } finally { f.cleanup(); }
});

it('refuses a conflicting account before provider commands or destination writes', async () => {
  const f = fixture();
  try {
    await expect(backupCloudflareDeployment({ accountId: 'other', mycoHome: f.mycoHome, destination: f.destination, runner: f.runner, storageKeyPrompt: noninteractiveStorageKey })).rejects.toThrow('account does not match');
    expect(f.calls).toHaveLength(0);
    expect(fs.existsSync(f.destination)).toBe(false);
  } finally { f.cleanup(); }
});

/**
 * A backup whose deployment record is replaced after its capture: `replace` rewrites the record once the first read
 * returns, and `restore`, when set, puts the captured record back before the next read. The rendered export config and
 * the recorded configuration are read back from what the backup actually used.
 */
async function backupWhileRecordChanges(restore: boolean) {
  const f = fixture();
  const file = path.join(f.mycoHome, 'server', 'cloudflare', 'record.json');
  const captured = fs.readFileSync(file, 'utf8');
  const read = cloudflare.readDeploymentRecord;
  let reads = 0;
  const spy = spyOn(cloudflare, 'readDeploymentRecord').mockImplementation((home) => {
    reads += 1;
    if (reads === 2 && restore) fs.writeFileSync(file, captured);
    const value = read(home);
    if (reads === 1) fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(captured), fleet: 7 }));
    return value;
  });
  // Every config rendered for a provider command, by the fleet it names: the hold's statements run under the one
  // rendered from the record captured at the start.
  let renderedFleet: string | null = null;
  const runner: CommandRunner = { run: async (command, args, options) => {
    if (args.includes('execute') && args.includes('-c')) {
      const vars = (Bun.TOML.parse(fs.readFileSync(args[args.indexOf('-c') + 1]!, 'utf8')) as { vars: Record<string, string> }).vars;
      renderedFleet = vars.MYCO_FLEET ?? renderedFleet;
    }
    return f.runner.run(command, args, options);
  } };
  const fetch: CloudflareFetch = f.fetchObject;
  const outcome = await backupCloudflareDeployment({ accountId: f.record.accountId, mycoHome: f.mycoHome, destination: f.destination, runner, fetch, storageKeyPrompt: noninteractiveStorageKey, d1Export: { pollMs: 0 } })
    .then((result) => ({ result }), (error: unknown) => ({ error: String(error) }));
  spy.mockRestore();
  return { f, reads, renderedFleet, outcome };
}

it('refuses a backup whose deployment record changed after the capture that named its export', async () => {
  const { f, reads, renderedFleet, outcome } = await backupWhileRecordChanges(false);
  try {
    expect(reads).toBe(2);
    expect(renderedFleet).toBeNull();
    expect('error' in outcome ? outcome.error : 'completed').toContain('schema or configuration changed');
    expect(fs.existsSync(path.join(f.destination, 'myco.sqlite'))).toBe(false);
  } finally { f.cleanup(); }
});

it('records the configuration of the same record capture that rendered and named the export', async () => {
  const { f, reads, renderedFleet, outcome } = await backupWhileRecordChanges(true);
  try {
    expect(reads).toBe(2);
    if (!('result' in outcome)) throw new Error(outcome.error);
    expect(outcome.result.status).toBe('complete');
    // The temporary replacement record named fleet 7; neither the rendered export config nor the artifact carries it.
    expect(renderedFleet).toBeNull();
    expect(outcome.result.snapshot!.configuration).toEqual({ ...recoveryConfigurationOf(f.record), versionId: f.record.versionId, deployedAt: f.record.deployedAt });
    expect('fleet' in outcome.result.snapshot!.configuration).toBe(false);
  } finally { f.cleanup(); }
});

/** The files a resume would accept or sweep: every regular file under the artifact's blob directory. */
const storedFiles = (destination: string): string[] => {
  const root = path.join(destination, 'blobs');
  return fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true, encoding: 'utf8' }) as string[]).filter((name) => fs.statSync(path.join(root, name)).isFile()).sort() : [];
};

it('fails at once on a missing object, without retrying it', async () => {
  const f = fixture();
  try {
    let reads = 0;
    const fetch: CloudflareFetch = async (input, init) => {
      if (!String(input).endsWith(f.blobSource)) return f.fetchObject(input, init);
      reads += 1;
      return new Response(null, { status: 404 });
    };
    const failure = await f.backup({ fetch }).then(() => null, (error: Error) => error.message);
    expect(failure).toContain('HTTP 404');
    expect(failure).not.toContain('attempts');
    expect(reads).toBe(1);
  } finally { f.cleanup(); }
});

/**
 * A server that answers each read of the blob with the body `answer` gives it, sent `content-encoding: gzip` whatever
 * the request asks for, and a fetch that sends the blob's reads to it. Bun decodes the body as it would R2's.
 */
function gzipServer(f: ReturnType<typeof fixture>, answer: (read: number) => Uint8Array) {
  let reads = 0;
  const server = Bun.serve({ port: 0, fetch() {
    const body = answer(++reads);
    // The body arrives and then the response ends, however much of the gzip stream it held.
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(body); controller.close(); } }),
      { headers: { 'content-encoding': 'gzip', 'content-type': 'application/octet-stream' } });
  } });
  const fetch: CloudflareFetch = async (input, init) => String(input).endsWith(f.blobSource)
    ? globalThis.fetch(`http://127.0.0.1:${server.port}/`, init) : f.fetchObject(input, init);
  return { fetch, reads: () => reads, stop: () => server.stop(true) };
}

it('fails at once on a gzip body that decodes whole but does not match its digest', async () => {
  const f = fixture();
  const wrong = f.bytes.map((byte) => byte ^ 0xff);
  const source = gzipServer(f, () => gzipSync(wrong));
  try {
    const failure = await f.backup({ fetch: source.fetch }).then(() => null, (error: Error) => error.message);
    expect(failure).toMatch(/was not stored: stored bytes do not match the declared sha256 digest$/);
    expect(source.reads()).toBe(1);
    expect(storedFiles(f.destination).filter((name) => name.startsWith('proj_1'))).toEqual([]);
  } finally { await source.stop(); f.cleanup(); }
});

describe('a recovery hold write that does not answer', () => {
  const holds = (f: ReturnType<typeof fixture>) => f.source.sqlite.query('SELECT token, holder, released_at IS NOT NULL AS released FROM recovery_holds').all();
  const isAcquire = (args: readonly string[]) => args.includes('execute') && args[args.indexOf('--command') + 1]!.trimStart().startsWith('INSERT INTO recovery_holds');

  it('opens one hold when the lost write lands after the source answered it absent', async () => {
    const f = fixture();
    try {
      let acquires = 0;
      let late: string | null = null;
      const runner: CommandRunner = { run: async (command, args, options) => {
        if (isAcquire(args) && ++acquires === 1) {
          late = args[args.indexOf('--command') + 1]!;
          return { code: 1, stdout: '', stderr: 'fetch failed' };
        }
        const answer = await f.runner.run(command, args, options);
        // The read back answered absent; the write the provider accepted lands now.
        if (late !== null && args.includes('execute')) { f.source.sqlite.run(late); late = null; }
        return answer;
      } };
      expect((await f.backup({ runner })).status).toBe('complete');
      expect(acquires).toBe(2);
      expect(holds(f)).toEqual([{ token: expect.any(String), holder: 'operator', released: 1 }]);
    } finally { f.cleanup(); }
  });
});

describe('a transient Cloudflare failure during the snapshot', () => {
  /** What the D1 API answers when it refuses a read with `code`. */
  const refusedRead = (code: number, message: string, status = 403) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
  /** The account refusal D1 answers for an account and credential that other requests succeed with. */
  const accountRefusedRead = () => refusedRead(7403, 'The given account is not valid or is not authorized to access this service');

  it('takes a kept export only under the hold it was taken under, and gives it up with that hold', async () => {
    for (const next of ['another directory', 'abandon'] as const) {
      const f = fixture();
      try {
        let schemaReads = 0;
        // Every read after the export is refused past each capture's bound: the backup fails holding the export it downloaded.
        f.queryFailsWith((sql) => sql === SCHEMA_QUERY && ++schemaReads >= 2 ? accountRefusedRead() : null);
        await expect(f.backup()).rejects.toThrow();
        const kept = () => fs.readdirSync(path.join(f.mycoHome, 'server', 'cloudflare')).filter((name) => name.startsWith('d1-export-')).length;
        expect({ next, kept: kept(), exports: f.exports().length }).toEqual({ next, kept: 2, exports: 1 });
        f.queryFailsWith(() => null);
        if (next === 'abandon') {
          // Giving the hold up gives up what was kept under it.
          const owner = cloudflareRecoveryHoldOf({ accountId: f.record.accountId, mycoHome: f.mycoHome, runner: f.runner, fetch: f.fetchObject });
          expect((await abandonRecoveryHold(f.destination, owner)).state).toBe('released');
          expect(kept()).toBe(0);
          continue;
        }
        // That hold given up elsewhere, where nothing here heard of it: a backup into another directory captures under a
        // hold of its own, and the kept export is not its snapshot.
        const open = f.source.sqlite.query("SELECT token FROM recovery_holds WHERE holder = 'operator' AND released_at IS NULL").get() as { token: string };
        f.source.sqlite.exec(recoveryHoldSql.releaseOperator(open.token, Date.now(), 'abandoned'));
        const reports: string[] = [];
        const result = await f.backup({ destination: path.join(f.root, 'second'), report: (line) => reports.push(line) });
        expect({ status: result.status, exports: f.exports().length }).toEqual({ status: 'complete', exports: 2 });
        expect(reports.filter((line) => line.includes('taken under another recovery hold'))).toHaveLength(1);
        expect(kept()).toBe(0);
      } finally { f.cleanup(); }
    }
  });

  it('settles the export a backup left running before it reads the schema, which that export pauses (#1455 F5)', async () => {
    const f = fixture();
    try {
      f.exportStays(() => true);
      let clock = 0;
      const d1Export = { pollMs: 0, boundMs: 30 * 60_000, now: () => clock, sleep: async () => { clock += 60_000; } };
      await expect(f.backup({ d1Export })).rejects.toThrow('did not finish within 30 min');
      f.exportStays(() => false);
      // What the export API had been asked by the time the next backup first reads the schema.
      const askedAtSchemaRead: Array<Array<string | null>> = [];
      f.queryFailsWith((sql) => {
        if (sql === SCHEMA_QUERY) askedAtSchemaRead.push(f.exportCalls().map((call) => call.bookmark));
        return null;
      });
      const before = f.exportCalls().length;
      // A bound the first export completes inside, so its result is this snapshot.
      expect((await f.backup({ d1Export: { ...d1Export, boundMs: 60 * 60_000 } })).status).toBe('complete');
      expect(askedAtSchemaRead[0]!.slice(before)).toEqual(['bm-1']);
      expect(f.exports()).toHaveLength(1);
    } finally { f.cleanup(); }
  });
});

it('ends the source read when the destination fails to store its bytes', async () => {
  const f = fixture();
  const original = blobs.diskBlobStore;
  // The destination volume fills after taking the first bytes of the object, while the store still holds its body.
  const full = spyOn(blobs, 'diskBlobStore').mockImplementation((root) => {
    const store = original(root);
    return { ...store, put: async (key, body, options) => {
      if (!key.startsWith('proj_1/') || body === null) return store.put(key, body, options);
      await body.getReader().read();
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    } };
  });
  try {
    let signal: AbortSignal | undefined;
    const fetch: CloudflareFetch = async (input, init) => {
      if (!String(input).endsWith(f.blobSource)) return f.fetchObject(input, init);
      signal = init.signal ?? undefined;
      // A body that sends its first bytes and then waits on the connection for the rest.
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(f.bytes.slice(0, 2)); } }));
    };
    await expect(f.backup({ fetch })).rejects.toThrow('was not stored: no space left on device');
    expect(signal?.aborted).toBe(true);
  } finally { full.mockRestore(); f.cleanup(); }
});

it('stops before installing a key if the recorded bucket changes during confirmation', async () => {
  const f = fixture();
  try {
    const reports: string[] = [];
    await expect(f.backup({ report: line => reports.push(line),
      storageKeyPrompt: { isTTY: true, confirm: async () => {
        writeDeploymentRecord({ ...f.record, bucketName: 'replacement-bucket' }, f.mycoHome);
        return true;
      }, readKey: async () => { throw new Error('Unexpected credential prompt'); } },
    })).rejects.toThrow('No storage read key was saved');
    expect(reports).not.toContain(HOSTED_BACKUP_PAUSE_NOTICE);
    expect(f.exportCalls()).toEqual([]);
  } finally { f.cleanup(); }
});
