import { jsonBody } from '../helpers/json-body.js';
import { askedBy } from './helpers/owner.js';
import type { AttemptCheckpoint } from '@myco-server-worker/core/recovery-producer.js';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
/**
 * The hosted producer's own admission and hold settlement, over its real storage statements.
 *
 * The Durable Object class runs here against an in-memory SQLite that answers its storage calls the way the object's
 * SQLite storage does. The runtime proof on workerd is `runtime/recovery-producer-runtime.ts`.
 */
import { issueRecoveryForget } from '@myco-server-worker/db/recovery/forget-commands.js';
import { MemberWriteRefused } from '@myco-server-worker/auth/member-write-store.js';
import { afterAll, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { RecoveryProducer } from '@myco-server-worker/platform/cloudflare/recovery-producer-object.js';
import { exportWaitBoundMs, PRODUCER_LIMITS, PRODUCER_STALL_MS, type RecoveryAdmission } from '@myco-server-worker/core/recovery-producer.js';
import { settleOpenHold } from '@myco-server-worker/core/recovery-hold.js';
import { Stalled } from '@myco-server-worker/core/recovery-inventory.js';
import { acquireRecoveryHold, readRecoveryHold, releaseOperatorHold } from '@myco-server-worker/db/recovery/holds.js';
import { HOSTED_RECOVERY_CREDENTIAL_NAMES, STAGING_MANIFEST_FILE } from '@myco-server-worker/core/recovery-staging.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement } from './helpers/store-faults.js';
import { runTick } from '@myco-server-worker/core/tick.js';
import { handleResetSetting } from '@myco-server-worker/api/settings.js';
import { stampRequest } from '@myco-server-worker/core/activity.js';
import { handleStartRecoveryExport, handleRecoveryExportStatus } from '@myco-server-worker/api/recovery.js';
import { SCHEDULED_BY } from '@myco-server-worker/core/recovery-admission.js';
import { recoveryAttemptDue, recoveryScheduleOf } from '@myco-server-worker/core/recovery-schedule.js';
import { newInventoryProgress } from '@myco-server-worker/core/recovery-inventory.js';
import { CLOSED_OPERATOR_EXPORT_BOUND_MS } from '@myco-server-worker/db/recovery/export-start.js';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { authorizeOperation } from '@myco-server-worker/auth/authorization.js';
import { schemaD1Root } from './helpers/schema-template.js';

const durableValues = new WeakMap<Database, Map<string, unknown>>();
function storage(sql: Database, signed: { delete?: (key: string) => Promise<boolean> } = {}) {
  const values = durableValues.get(sql) ?? new Map<string, unknown>();
  durableValues.set(sql, values);
  return {
    sql: {
      exec(query: string, ...bindings: unknown[]) {
        const prepared = sql.query(query);
        const rows = prepared.columnNames.length > 0 ? prepared.all(...(bindings as never[])) : (prepared.run(...(bindings as never[])), []);
        return { toArray: () => rows, one: () => { if (rows.length !== 1) throw new Error('expected one row'); return rows[0]; } };
      },
    },
    transactionSync: <T>(work: () => T): T => sql.transaction(work)(),
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => { values.set(key, value); },
    delete: async (key: string) => { values.delete(key); return signed.delete?.(key) ?? true; },
  };
}

/** A producer over `sql`, as a fresh instance of the object sees its storage after a restart. */
interface Doubles {
  authority?: ReturnType<typeof sqliteEnv>;
  db?: RelationalStore;
  abort?: () => Promise<void>;
  deleteSigned?: (key: string) => Promise<boolean>;
  deleteStaged?: (key: string) => Promise<void>;
}

/** The configuration a deployment record renders for this producer's own bindings. */
const RECORDED_CONFIGURATION = {
  accountId: 'a'.repeat(32), databaseId: '11111111-1111-4111-8111-111111111111', databaseName: 'fixture-db', workerName: 'fixture-worker',
  bucketName: 'fixture-blobs', recoveryBucketName: 'fixture-worker-recovery', vectorIndexName: 'fixture-vectors', wrapKeySecretName: 'fixture-wrap',
  storeId: 'b'.repeat(32),
};

const authorityStores = new Map<RecoveryProducer, ReturnType<typeof sqliteEnv>>();
afterAll(() => { for (const fixture of new Set(authorityStores.values())) fixture.sqlite.close(); });

async function forget(producer: RecoveryProducer) {
  const fixture = authorityStores.get(producer)!;
  return producer.forgetUnsettledExport(await issueRecoveryForget(fixture.db, 'mem_machine_1', Date.now(), (await producer.status()).unsettledExport ?? null));
}

function producerOver(
  sql: Database, writes: string[], put?: (key: string, body: Uint8Array) => Promise<{ size: number }>, doubles: Doubles = {},
  bindings: Record<string, string | undefined> = {},
) {
  const ctx = { storage: storage(sql, { delete: doubles.deleteSigned }), waitUntil: (_work: Promise<unknown>) => undefined };
  const authority = doubles.authority ?? sqliteEnv();
  const env = {
    MYCO_DB: doubles.db ?? authority.db,
    MYCO_RECOVERY_ACCOUNT_ID: 'a'.repeat(32), MYCO_RECOVERY_DATABASE_ID: '11111111-1111-4111-8111-111111111111',
    MYCO_RECOVERY_CONFIGURATION: JSON.stringify(RECORDED_CONFIGURATION),
    ...bindings,
    RECOVERY_EXPORT_TOKEN: 'never-sent', BUCKET: { get: async () => null },
    RECOVERY_BUCKET: {
      delete: doubles.deleteStaged ?? (async () => undefined),
      put: put ?? (async (key: string, body: Uint8Array) => { writes.push(key); return { size: body.length }; }),
      resumeMultipartUpload: () => ({ abort: doubles.abort ?? (async () => undefined) }),
    },
  };
  const producer = new RecoveryProducer(ctx as never, env as never);
  authorityStores.set(producer, authority);
  Object.assign(producer, { ctx, env });
  return producer;
}

function envOverProducer(producer: RecoveryProducer) {
  const fixture = authorityStores.get(producer)!;
  return { ...fixture.serverEnv, recovery: {
    admission: { ready: true as const }, admit: (input: RecoveryAdmission) => producer.admit(input),
    status: () => producer.status(), stopAttempt: () => producer.stopAttempt(),
    settleHold: (held: string) => producer.settleHold(held),
    noteSchemaDrift: (attempt: number) => producer.noteSchemaDrift(attempt),
    pendingStagingPrunes: async () => 0,
    pruneStagings: async () => ({ releasedFiles: 0, releasedStagings: 0, refused: null, pending: 0 }),
  } };
}

/** An administrator clears "Back up every" at the revision the page read. */
async function clearBackupInterval(env: ServerEnv, now: number): Promise<Response> {
  const params = { leaf: 'backup.auto_interval_hours' };
  const decision = await authorizeOperation(env.db, handleResetSetting.declaration, { kind: 'member', memberId: 'mem_machine_1' }, { params }, now);
  if (decision.kind !== 'authorized') throw new Error(decision.code);
  return handleResetSetting.invoke(decision, { env, now, origin: 'https://s', params, searchParams: new URLSearchParams(), body: {}, form: 'text', ifMatch: '1' }, () => now);
}

const admission = (holdToken: string): RecoveryAdmission => ({
  holdToken, tables: ['example'], schema: '[]', captured: { example: 'CREATE TABLE example(id INTEGER)' }, startedBy: 'mem_owner',
});

it('commits progress, clears its operation and resets consecutive transients in one transaction', async () => {
  const sql = new Database(':memory:');
  try {
    const producer = producerOver(sql, []);
    const first = await producer.admit(admission('atomic-part'));
    const checkpoint = (producer as unknown as { checkpoint(): import('@myco-server-worker/core/recovery-producer.js').AttemptCheckpoint }).checkpoint();
    checkpoint.update(first.attempt!, { stage: 'download', attempts: 4, inFlight: { name: 'upload part 1', startedAt: Date.now() } });
    sql.exec(`CREATE TRIGGER part_operation BEFORE UPDATE OF download_offset ON attempts
      WHEN NEW.download_offset > OLD.download_offset AND (NEW.in_flight IS NOT NULL OR NEW.attempts <> 0)
      BEGIN SELECT RAISE(ABORT, 'a committed part still carries an operation'); END`);
    const scan = JSON.parse((sql.query('SELECT scan FROM attempts').get() as { scan: string }).scan);
    checkpoint.recordPart(first.attempt!, { part: 1, bytes: 4, sha256: 'a'.repeat(64), etag: 'e1' }, 4, { defined: {}, scan, scanBytes: '' });
    expect((await producer.status()).inFlight).toBeNull();
    expect((await producer.status()).staged!.downloadedBytes).toBe(4);
    expect((await producer.status()).transientSpent).toBe(0);
    checkpoint.update(first.attempt!, { stage: 'inventory', attempts: 4 });
    const object = { key: 'backups/fixture.jsonl', source: 'backups/fixture.jsonl', bytes: 4, sha256: 'a'.repeat(64) };
    checkpoint.recordInventory(first.attempt!, { ...newInventoryProgress(), parts: 1, bytes: 4 }, [object]);
    expect((await producer.status()).transientSpent).toBe(0);
    checkpoint.update(first.attempt!, { stage: 'copy', attempts: 4 });
    checkpoint.recordCopied(first.attempt!, object.key, { bytes: 4, sha256: object.sha256 });
    expect((await producer.status()).transientSpent).toBe(0);
  } finally { sql.close(); }
});

it('fails an attempt admitted by a different inventory and leaves the next attempt free to start', async () => {
  const sql = new Database(':memory:');
  try {
    const producer = producerOver(sql, []);
    const admitted = await producer.admit(admission('old-inventory'));
    sql.run("UPDATE attempts SET stage='inventory', inventory_identity='old' WHERE id=?", [admitted.attempt]);
    const current = producerOver(sql, []);
    expect(await current.continue()).toMatchObject({ stage: 'failed', error: 'inventory_changed' });
    expect(await current.settleHold('old-inventory')).toMatchObject({ state: 'closed' });
    expect(await current.admit(admission('new-inventory'))).toMatchObject({ stage: 'export' });
  } finally { sql.close(); }
});

it('fences export starts and staging work, and polls a known export through an unreadable D1 database', async () => {
  const sql = new Database(':memory:'), producer = producerOver(sql, []), admitted = await producer.admit(admission('fenced-inventory'));
  const { sqlite: authority, db } = authorityStores.get(producer)!;
  const reserved = () => authority.query("SELECT value FROM schema_meta WHERE key='recovery_export_start'").get();
  const claim = () => authority.run("INSERT INTO schema_meta(key,value) VALUES('maintenance_claim', ?)", [JSON.stringify({ owner: 'tok_fixture', operation: 'update', claimed_at: 1 })]);
  const release = () => authority.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
  const asked: Array<string | null> = [];
  let seen: unknown;
  let completed = false, lost = false, readable = true;
  const prepare = db.prepare.bind(db);
  const database = spyOn(db, 'prepare').mockImplementation(sql => {
    if (!readable) throw new Error('D1 exports pause queries');
    return prepare(sql);
  });
  const provider = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const bookmark = JSON.parse(String(init?.body)).current_bookmark ?? null;
    asked.push(bookmark);
    if (lost) return new Response(null, { status: 503 });
    if (bookmark === null) { seen = reserved(); readable = false; }
    return Response.json({ success: true, result: {
      success: true, type: 'export', status: completed ? 'complete' : 'active', at_bookmark: 'bm-1',
      ...(completed ? { result: { signed_url: 'https://signed.fixture/export.sql' } } : {}),
    } });
  }, { preconnect: fetch.preconnect }));
  const step = () => producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
  try {
    claim();
    expect(await step()).toMatchObject({ stage: 'export', progressed: false, sourcePaused: false });
    expect(asked).toEqual([]);
    expect(reserved()).toBeNull();
    release();
    expect(await step()).toMatchObject({ stage: 'export', sourcePaused: true });
    expect(seen).toEqual(reserved());
    expect(seen).toMatchObject({ value: expect.any(String) });
    database.mockClear();
    expect(await step()).toMatchObject({ stage: 'export', sourcePaused: true });
    expect(asked).toEqual([null, 'bm-1']);
    expect(database).not.toHaveBeenCalled();
    readable = true;
    completed = true;
    expect(await step()).toMatchObject({ stage: 'download', progressed: true, sourcePaused: false });
    expect(reserved()).toBeNull();
    const quiet = Date.now() - 60_000;
    sql.run("UPDATE attempts SET stage='inventory', inventory_identity='old', last_progress_at=? WHERE id=?", [quiet, admitted.attempt]);
    claim();
    expect(await producer.continue()).toMatchObject({ attempt: admitted.attempt, stage: 'inventory', progressed: false });
    expect(sql.query('SELECT stage, last_progress_at > ? AS waited FROM attempts WHERE id=?').get(quiet, admitted.attempt!)).toEqual({ stage: 'inventory', waited: 1 });
    release();
    expect(await producer.continue()).toMatchObject({ stage: 'failed', error: 'inventory_changed' });
    await producer.admit(admission('lost-start'));
    lost = true;
    expect(await step()).toMatchObject({ stage: 'export', error: 'provider_unavailable' });
    expect(reserved()).toMatchObject({ value: expect.any(String) });
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + PRODUCER_LIMITS.exportPollMs + 1);
    try {
      expect(await step()).toMatchObject({ stage: 'failed', error: 'export_unanswered' });
      expect(reserved()).toMatchObject({ value: expect.any(String) });
      clock.mockReturnValue(Date.now() + PRODUCER_LIMITS.exportStaleMs);
      expect(await step()).toMatchObject({ stage: 'idle', nextInMs: null });
    } finally { clock.mockRestore(); }
    expect(asked).toEqual([null, 'bm-1', 'bm-1', null]);
    expect(reserved()).toBeNull();
  } finally { database.mockRestore(); provider.mockRestore(); sql.close(); }
});

it('ends a contended export start at its persisted deadline and settles its hold', async () => {
  const sql = new Database(':memory:'), producer = producerOver(sql, []);
  const authority = authorityStores.get(producer)!;
  const limits = { ...PRODUCER_LIMITS, exportPollMs: 50, exportStaleMs: 25 };
  const bound = exportWaitBoundMs(limits), token = 'contended-export', holder = 'producer:41:other-owner';
  let now = Date.now();
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation(line => { lines.push(String(line)); });
  try {
    expect(await acquireRecoveryHold(authority.db, token, now)).toBe(true);
    await producer.admit(admission(token));
    authority.sqlite.run("INSERT INTO schema_meta VALUES ('maintenance_claim', '{}')");
    await producer.continue(limits);
    now += bound * 2;
    expect(await producer.continue(limits)).toMatchObject({ stage: 'export', progressed: false });
    authority.sqlite.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
    authority.sqlite.run("INSERT INTO schema_meta VALUES ('recovery_export_start', ?)", [JSON.stringify({ attempt: holder, reserved_at: now })]);
    expect(await producer.continue(limits)).toMatchObject({ stage: 'export', nextInMs: bound });
    now += bound - 1;
    const restarted = producerOver(sql, [], undefined, { authority });
    expect(await restarted.continue(limits)).toMatchObject({ stage: 'export', nextInMs: 1 });
    now += 2;
    expect(await restarted.continue(limits)).toMatchObject({ stage: 'failed', error: 'export_start_reserved' });
    expect(lines.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ kind: 'recovery_attempt_failed', refusal: 'export_start_reserved', holder }));
    expect(await settleOpenHold(envOverProducer(restarted), now)).toMatchObject({ state: 'closed', stage: 'failed' });
    expect((await readRecoveryHold(authority.db, token)).hold?.releasedAt).toBe(now);
  } finally { clock.mockRestore(); log.mockRestore(); sql.close(); }
});

it('reclaims only a lapsed reservation from a closed operator hold before starting', async () => {
  const sql = new Database(':memory:');
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response(null) } }',
    compatibilityDate: '2026-08-01', d1Databases: ['MYCO_DB'], resourcePersistencePath: await schemaD1Root(['MYCO_DB']) }));
  const d1 = await mf.getD1Database('MYCO_DB');
  const db = d1 as unknown as RelationalStore;
  const producer = producerOver(sql, [], undefined, { db });
  const token = crypto.randomUUID(), owner = `operator:${token}:${crypto.randomUUID()}`;
  const now = Date.now();
  const reserve = (at: number) => d1.prepare("INSERT OR REPLACE INTO schema_meta VALUES ('recovery_export_start', ?)").bind(JSON.stringify({ attempt: owner, reserved_at: at })).run();
  const row = () => d1.prepare("SELECT value FROM schema_meta WHERE key='recovery_export_start'").first<string>('value');
  const expired = now - CLOSED_OPERATOR_EXPORT_BOUND_MS - 60_000;
  let seen: unknown;
  const mock = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => {
    seen = JSON.parse((await row())!).attempt;
    return Response.json({ success: true, result: { success: true, status: 'complete', at_bookmark: 'fixture', result: { signed_url: 'https://signed.fixture/sql' } } });
  }, { preconnect: fetch.preconnect }));
  try {
    expect(await acquireRecoveryHold(db, token, now, 'operator')).toBe(true);
    await producer.admit(admission('reclaim-export'));
    await reserve(expired);
    expect(await producer.continue()).toMatchObject({ stage: 'export', progressed: false });
    expect(JSON.parse((await row())!).attempt).toBe(owner);
    expect(await releaseOperatorHold(db, token, now, 'abandoned')).toBe(true);
    await reserve(now);
    expect(await producer.continue()).toMatchObject({ stage: 'export', progressed: false });
    expect(JSON.parse((await row())!).attempt).toBe(owner);
    expect(seen).toBeUndefined();
    await reserve(expired);
    expect(await producer.continue()).toMatchObject({ stage: 'download', progressed: true });
    expect(seen).toMatch(/^producer:/);
    expect(await row()).toBeNull();
  } finally { mock.mockRestore(); sql.close(); await mf.dispose(); }
}, 30_000);

it('answers an admission replayed with a carried token with its own attempt at every stage and across a restart, staging nothing again', async () => {
  const sql = new Database(':memory:');
  const writes: string[] = [];
  const producer = producerOver(sql, writes);
  const first = await producer.admit(admission('token-1'));
  expect(first.stage).toBe('export');
  const staged = writes.length;
  for (const stage of ['export', 'download', 'inventory', 'copy', 'downloaded', 'complete', 'unconfirmed', 'failed']) {
    sql.run('UPDATE attempts SET stage = ? WHERE id = ?', [stage, first.attempt]);
    const settled = await producer.settleHold('token-1');
    expect(settled.state).toBe(['export', 'download', 'inventory', 'copy'].includes(stage) ? 'open' : 'closed');
    for (const held of [producer, producerOver(sql, writes)]) {
      const again = await held.admit(admission('token-1'));
      expect({ stage, attempt: again.attempt, answered: again.stage as string }).toEqual({ stage, attempt: first.attempt!, answered: stage });
    }
  }
  expect(writes.length).toBe(staged);
  expect(sql.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 1 });
  sql.close();
});

it('refuses a retired token for ever, across a restart, and admits a fresh token once no attempt advances', async () => {
  const sql = new Database(':memory:');
  const writes: string[] = [];
  const producer = producerOver(sql, writes);
  expect(await producer.settleHold('never-admitted')).toEqual({ state: 'retired' });
  expect((await producerOver(sql, writes).admit(admission('never-admitted'))).holdRetired).toBe(true);
  expect(sql.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 0 });
  expect(writes).toEqual([]);
  const fresh = await producer.admit(admission('fresh'));
  expect([fresh.stage, fresh.holdRetired]).toEqual(['export', undefined]);
  sql.close();
});

it('holds the one-attempt-per-token rule in storage, and leaves attempts admitted before tokens unconstrained', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const first = await producer.admit(admission('token-1'));
  // Two legacy attempts, admitted before tokens existed, carry none.
  for (const prefix of ['staging/legacy-1', 'staging/legacy-2']) {
    sql.run(`INSERT INTO attempts (stage, prefix, locator, started_at, scan) SELECT 'downloaded', ?, locator, 1, scan FROM attempts WHERE id = ?`, [prefix, first.attempt]);
  }
  expect(() => sql.run(`INSERT INTO attempts (stage, prefix, locator, started_at, scan, hold_token) SELECT 'export', 'staging/copy', locator, 1, scan, hold_token FROM attempts WHERE id = ?`, [first.attempt]))
    .toThrow('UNIQUE constraint failed');
  expect(sql.query('SELECT COUNT(*) AS n FROM attempts WHERE hold_token IS NULL').get()).toEqual({ n: 2 });
  sql.close();
});

it('bounds an admission whose staging write never settles: the gate is released, settlement answers, and a late write admits nothing', async () => {
  const sql = new Database(':memory:');
  const late: Array<() => void> = [];
  const hanging = (_key: string, body: Uint8Array) => new Promise<{ size: number }>((resolve) => { late.push(() => resolve({ size: body.length })); });
  const producer = producerOver(sql, [], hanging);
  await expect(producer.admit(admission('token-hung'), { requestMs: 50 })).rejects.toBeInstanceOf(Stalled);
  // A failed publication carries its hold and its start; settlement is not queued behind the hung write.
  expect(await producer.settleHold('token-hung')).toEqual({ state: 'closed', attempt: 1, stage: 'failed' });
  for (const land of late) land();
  await Bun.sleep(10);
  expect((await producer.pruneStagings({ keep: 2, protect: [], budget: 3 })).pending).toBe(0);
  expect(sql.query('SELECT stage, payload_pruned_at IS NOT NULL AS pruned FROM attempts').get()).toEqual({ stage: 'failed', pruned: 1 });
  expect((await producer.admit(admission('token-hung'))).stage).toBe('failed');
  sql.close();
});

it('removes a staging write that lands after admission timed out', async () => {
  const sql = new Database(':memory:');
  const files = new Map<string, Uint8Array>();
  let land: (() => void) | undefined;
  const producer = producerOver(sql, [], (key, body) => new Promise(resolve => {
    land = () => { files.set(key, body); resolve({ size: body.length }); };
  }), { deleteStaged: async key => { files.delete(key); } });
  try {
    await expect(producer.admit(admission('late-file'), { requestMs: 20 })).rejects.toBeInstanceOf(Stalled);
    expect(files.size).toBe(0);
    land!();
    await Bun.sleep(10);
    expect(files.size).toBe(0);
    expect((await producer.status()).stage).toBe('failed');
  } finally { sql.close(); }
});

it('rearms durable cleanup if a late staging write lands and its delete fails', async () => {
  const sql = new Database(':memory:');
  const files = new Map<string, Uint8Array>();
  let late = false;
  let land: (() => void) | undefined;
  const producer = producerOver(sql, [], (key, body) => new Promise(resolve => {
    land = () => { late = true; files.set(key, body); resolve({ size: body.length }); };
  }), { deleteStaged: async key => {
    if (late) throw new Error('delete refused https://secret.invalid');
    files.delete(key);
  } });
  try {
    await expect(producer.admit(admission('late-refusal'), { requestMs: 20 })).rejects.toBeInstanceOf(Stalled);
    expect(sql.query('SELECT payload_pruned_at IS NOT NULL AS pruned FROM attempts').get()).toEqual({ pruned: 0 });
    land!();
    await Bun.sleep(10);
    const restarted = producerOver(sql, [], undefined, { deleteStaged: async key => { files.delete(key); } });
    expect(await restarted.pendingStagingPrunes({ keep: 2, protect: [] })).toBe(1);
    expect((await restarted.pruneStagings({ keep: 2, protect: [], budget: 3 })).pending).toBe(0);
    expect(files.size).toBe(0);
  } finally { sql.close(); }
});

it('finishes cleanup after a restart and releases the sleep assertion after the request window', async () => {
  const sql = new Database(':memory:');
  const files = new Map<string, Uint8Array>();
  const producer = producerOver(sql, [], () => new Promise(() => {}));
  let clock: ReturnType<typeof spyOn> | undefined;
  let crossWindow = false;
  try {
    await expect(producer.admit(admission('unsettled-write'), { requestMs: 20 })).rejects.toBeInstanceOf(Stalled);
    const now = Date.now();
    clock = spyOn(Date, 'now').mockReturnValue(now);
    const restarted = producerOver(sql, [], undefined, { deleteStaged: async key => {
      files.delete(key);
      if (crossWindow && key.endsWith('/schema.json')) {
        files.set(key, new Uint8Array([1]));
        clock!.mockReturnValue(now + PRODUCER_LIMITS.requestMs + 1);
        crossWindow = false;
      }
    } });
    expect(sql.query('SELECT staging_writes FROM attempts').get()).toEqual({ staging_writes: 0 });
    const env = { ...authorityStores.get(restarted)!.serverEnv, recovery: {
      ...serverEnvFromBindings({ RECOVERY: { idFromName: (name: string) => name, get: () => restarted }, RECOVERY_BUCKET: {} } as never).recovery!,
    } };
    expect((await runTick(env, now, { wake: 'clock' })).heldBy).toBe('recovery:prune');
    const prefix = (sql.query('SELECT prefix FROM attempts').get() as { prefix: string }).prefix;
    files.set(`${prefix}/schema.json`, new Uint8Array([1]));
    clock.mockReturnValue(now + PRODUCER_LIMITS.requestMs - 1);
    crossWindow = true;
    // A pass begun inside the window cannot finish cleanup, even if its deletes answer after expiry.
    expect((await restarted.pruneStagings({ keep: 2, protect: [], budget: 3 })).pending).toBe(1);
    expect(files.size).toBe(1);
    clock.mockReturnValue(now + PRODUCER_LIMITS.requestMs + 1);
    expect((await restarted.pruneStagings({ keep: 2, protect: [], budget: 3 })).pending).toBe(0);
    expect(files.size).toBe(0);
    expect(sql.query('SELECT payload_pruned_at IS NOT NULL AS pruned FROM attempts').get()).toEqual({ pruned: 1 });
    expect(await restarted.pendingStagingPrunes({ keep: 2, protect: [] })).toBe(0);
    const tick = await runTick(env, Date.now(), { wake: 'clock' });
    expect([tick.state, tick.heldBy]).toEqual(['deep_sleep', null]);
  } finally { clock?.mockRestore(); sql.close(); }
});

it('rechecks files when a late write settles during a cleanup pass', async () => {
  const sql = new Database(':memory:');
  const files = new Map<string, Uint8Array>();
  let land: (() => void) | undefined;
  let late = false;
  const producer = producerOver(sql, [], (key, body) => {
    if (!key.endsWith(`/${STAGING_MANIFEST_FILE}`)) { files.set(key, body); return Promise.resolve({ size: body.length }); }
    return new Promise(resolve => { land = () => { late = true; files.set(key, body); resolve({ size: body.length }); }; });
  }, { deleteStaged: async key => {
    if (key.endsWith(`/${STAGING_MANIFEST_FILE}`)) {
      if (late) throw new Error('late delete refused');
      files.delete(key);
      land!();
      return;
    }
    files.delete(key);
  } });
  try {
    await expect(producer.admit(admission('cleanup-race'), { requestMs: 20 })).rejects.toBeInstanceOf(Stalled);
    expect(files.size).toBe(1);
    const restarted = producerOver(sql, [], undefined, { deleteStaged: async key => { files.delete(key); } });
    expect(await restarted.pendingStagingPrunes({ keep: 2, protect: [] })).toBe(1);
    expect((await restarted.pruneStagings({ keep: 2, protect: [], budget: 3 })).pending).toBe(0);
    expect(files.size).toBe(0);
  } finally { sql.close(); }
});

it('never removes another attempt payload when a failed admission cleans up its own files', async () => {
  const sql = new Database(':memory:');
  const files = new Map<string, Uint8Array>();
  let fail = false;
  const put = async (key: string, body: Uint8Array) => {
    if (fail && key.endsWith('/recovery.json')) throw new TypeError('staging unavailable');
    files.set(key, body);
    return { size: body.length };
  };
  const clock = spyOn(Date, 'now').mockReturnValue(1_790_000_000_000);
  try {
    const producer = producerOver(sql, [], put, { deleteStaged: async key => { files.delete(key); } });
    const first = await producer.admit(admission('first'));
    sql.run("UPDATE attempts SET stage = 'complete' WHERE id = ?", [first.attempt]);
    const retained = [...files.keys()];
    fail = true;
    await expect(producer.admit(admission('failed'))).rejects.toThrow('staging unavailable');
    expect((await producer.status()).stage).toBe('failed');
    expect([...files.keys()]).toEqual(retained);
    const restarted = producerOver(sql, [], put, { deleteStaged: async key => { files.delete(key); } });
    expect(await restarted.pendingStagingPrunes({ keep: 2, protect: [] })).toBe(0);
    expect((await restarted.pruneStagings({ keep: 2, protect: [], budget: 3 })).pending).toBe(0);
    expect([...files.keys()]).toEqual(retained);
    expect(await restarted.settleHold('failed')).toEqual({ state: 'closed', attempt: 2, stage: 'failed' });
  } finally { clock.mockRestore(); sql.close(); }
});

it('records ownership before staging and settles an interrupted preparation across a restart', async () => {
  const sql = new Database(':memory:');
  const files = new Map<string, Uint8Array>();
  const producer = producerOver(sql, [], async (key, body) => {
    expect(sql.query('SELECT stage FROM attempts').get()).toEqual({ stage: 'preparing' });
    files.set(key, body);
    return { size: body.length };
  });
  try {
    const admitted = await producer.admit(admission('interrupted'));
    sql.run("UPDATE attempts SET stage = 'preparing', admission = NULL, last_progress_at = 0 WHERE id = ?", [admitted.attempt]);
    const restarted = producerOver(sql, [], undefined, { deleteStaged: async key => { files.delete(key); } });
    expect((await restarted.status()).stage).toBe('failed');
    expect(await restarted.pendingStagingPrunes({ keep: 2, protect: [] })).toBe(1);
    expect((await restarted.continue()).attempt).toBeNull();
    await restarted.pruneStagings({ keep: 2, protect: [], budget: 3 });
    expect(files.size).toBe(0);
    expect(await restarted.settleHold('interrupted')).toEqual({ state: 'closed', attempt: 1, stage: 'failed' });
  } finally { sql.close(); }
});

it.each([
  ['empty tables', { tables: [] }, 'names no tables'],
  ['unrecordable configuration', { unrecordable: 'configuration unavailable' }, 'configuration unavailable'],
  ['oversize admission', { startedBy: 'x'.repeat(600_000) }, 'too large to record'],
])('retains %s admission failures for cadence and closes their holds', async (_label, fields, message) => {
  const sql = new Database(':memory:');
  const writes: string[] = [];
  const producer = producerOver(sql, writes);
  try {
    await expect(producer.admit({ ...admission('early-failure'), ...fields })).rejects.toThrow(message);
    expect(writes).toEqual([]);
    expect(await producer.settleHold('early-failure')).toEqual({ state: 'closed', attempt: 1, stage: 'failed' });
    expect((await producer.status()).staged).toBeNull();
    const fixture = authorityStores.get(producer)!;
    fixture.sqlite.run("INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('backup.auto_interval_hours', '6', 1, 'mem_machine_1')");
    const env = { ...fixture.serverEnv, recovery: {
      ...serverEnvFromBindings({ RECOVERY: { idFromName: (name: string) => name, get: () => producer }, RECOVERY_BUCKET: {} } as never).recovery!,
      admission: { ready: true as const },
    } };
    const status = await producer.status();
    const schedule = await recoveryScheduleOf(env, status.startedAt! + 60_000);
    expect(schedule.due).toBe(false);
    expect(schedule.dueAt).toBe(status.startedAt! + 6 * 60 * 60 * 1_000);
  } finally { sql.close(); }
});

it('commits preparation failure and cleanup ownership together', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, [], async () => { throw new TypeError('staging refused'); });
  sql.exec(`CREATE TRIGGER require_cleanup_ownership BEFORE UPDATE OF stage ON attempts
    WHEN OLD.stage = 'preparing' AND NEW.stage = 'failed' AND NEW.prune_started_at IS NULL
    BEGIN SELECT RAISE(ABORT, 'failed preparation has no cleanup owner'); END`);
  try {
    await expect(producer.admit(admission('atomic-failure'))).rejects.toThrow('staging refused');
    expect(sql.query('SELECT stage, prune_started_at IS NOT NULL AS owned FROM attempts').get()).toEqual({ stage: 'failed', owned: 1 });
  } finally { sql.close(); }
});

it('fails an attempt that commits no checkpoint for the stall bound, durably, and refuses the late writes of a step that outlived it', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const first = await producer.admit(admission('token-stall'));
  sql.run("UPDATE attempts SET stage = 'copy', last_progress_at = ? WHERE id = ?", [Date.now() - PRODUCER_STALL_MS + 60_000, first.attempt]);
  expect((await producer.settleHold('token-stall')).state).toBe('open');
  sql.run("UPDATE attempts SET last_progress_at = ?, upload_id = 'upload-in-flight' WHERE id = ?", [Date.now() - PRODUCER_STALL_MS - 1, first.attempt]);
  const checkpoint = (producer as unknown as { checkpoint(): import('@myco-server-worker/core/recovery-producer.js').AttemptCheckpoint }).checkpoint();
  const stalledOperation = { name: 'upload part 7' as const, startedAt: Date.now() };
  checkpoint.update(first.attempt!, { inFlight: stalledOperation });
  expect((await producer.status()).inFlight?.name).toBe('upload part 7');
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: unknown) => { logged.push(String(line)); };
  try {
    expect(await producer.settleHold('token-stall')).toEqual({ state: 'closed', attempt: first.attempt!, stage: 'failed' });
  } finally { console.log = log; }
  // The stalled attempt is failed through the one failure path: terminal first, its upload and signed download cleared,
  // and the refusal announced with what its clean-up reached.
  expect(sql.query('SELECT stage, error, upload_id FROM attempts WHERE id = ?').get(first.attempt!)).toEqual({ stage: 'failed', error: 'producer_stalled', upload_id: null });
  expect((await producer.status()).inFlight).toEqual(stalledOperation);
  const announced = logged.map((line) => JSON.parse(line) as Record<string, unknown>).find((event) => event.kind === 'recovery_attempt_failed');
  expect(announced).toMatchObject({ refusal: 'producer_stalled', attempt: first.attempt, stage: 'copy', signedUrlCleared: true, operation: 'upload part 7', operationStartedAt: expect.any(Number) });
  expect(typeof announced?.uploadAborted).toBe('boolean');

  // A continuation step already in flight completes after the terminalization: none of its writes revive the attempt.
  checkpoint.update(first.attempt!, { stage: 'complete', completedAt: Date.now() });
  checkpoint.recordCopied(first.attempt!, 'proj_1/key', { sha256: 'a'.repeat(64), bytes: 1 });
  checkpoint.recordPart(first.attempt!, { part: 1, bytes: 1, sha256: 'b'.repeat(64), etag: 'e' }, 1, { defined: {}, scan: JSON.parse((sql.query('SELECT scan FROM attempts').get() as { scan: string }).scan), scanBytes: '' } as never);
  expect(sql.query('SELECT stage, error FROM attempts WHERE id = ?').get(first.attempt!)).toEqual({ stage: 'failed', error: 'producer_stalled' });
  expect(sql.query('SELECT COUNT(*) AS n FROM parts').get()).toEqual({ n: 0 });
  // Across a restart the terminal attempt stays terminal, and a continuation finds nothing to advance.
  const restarted = producerOver(sql, []);
  expect((await restarted.continue()).attempt).toBeNull();
  expect((await restarted.status()).inFlight).toEqual(stalledOperation);
  expect((await restarted.admit(admission('token-stall'))).stage).toBe('failed');
  sql.close();
});

it('keeps a hold whose settlement does not answer within its bound, and settles it once the producer answers', async () => {
  const env = sqliteEnv();
  const token = crypto.randomUUID();
  expect(await acquireRecoveryHold(env.db, token, 1)).toBe(true);
  const hung = { settleHold: () => new Promise<never>(() => {}) };
  expect(await settleOpenHold({ db: env.db, recovery: hung as never }, 2, 50)).toBe('unverified');
  expect(env.sqlite.query('SELECT released_at FROM recovery_holds').get()).toEqual({ released_at: null });
  const answering = { settleHold: async () => ({ state: 'retired' as const }) };
  expect(await settleOpenHold({ db: env.db, recovery: answering as never }, 3, 50)).toEqual({ state: 'retired' });
  expect(env.sqlite.query('SELECT released_at, release_reason FROM recovery_holds').get()).toEqual({ released_at: 3, release_reason: 'retired' });
  env.sqlite.close();
});

/** The refusal events a call emits, read from the one telemetry sink. */
async function announced(work: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const logged: string[] = [];
  const log = console.log;
  console.log = (line: unknown) => { logged.push(String(line)); };
  try { await work(); } finally { console.log = log; }
  return logged.map((line) => JSON.parse(line) as Record<string, unknown>).filter((event) => event.kind === 'recovery_attempt_failed');
}

it('bounds each clean-up step of a stalled attempt on its own: a hung abort still clears the signed download and announces the truth, and a late abort changes nothing', async () => {
  for (const hung of ['abort', 'signed'] as const) {
    const sql = new Database(':memory:');
    let lateAbort!: () => void;
    let lateDelete!: (value: boolean) => void;
    const deletes: string[] = [];
    const producer = producerOver(sql, [], undefined, {
      abort: hung === 'abort' ? () => new Promise<void>((resolve) => { lateAbort = resolve; }) : async () => undefined,
      deleteSigned: async (key) => {
        deletes.push(key);
        return hung === 'signed' ? new Promise<boolean>((resolve) => { lateDelete = resolve; }) : true;
      },
    });
    const first = await producer.admit(admission(`token-${hung}`));
    sql.run("UPDATE attempts SET stage = 'download', upload_id = 'upload-in-flight', last_progress_at = ? WHERE id = ?", [Date.now() - PRODUCER_STALL_MS - 1, first.attempt]);
    const started = Date.now();
    const events = await announced(() => producer.settleHold(`token-${hung}`, { requestMs: 40 }));
    expect({ hung, elapsedBounded: Date.now() - started < 2_000 }).toEqual({ hung, elapsedBounded: true });
    expect(sql.query('SELECT stage, error, upload_id FROM attempts').get()).toEqual({ stage: 'failed', error: 'producer_stalled', upload_id: null });
    expect(events).toEqual([expect.objectContaining({
      refusal: 'producer_stalled', attempt: first.attempt, uploadAborted: hung !== 'abort', signedUrlCleared: hung !== 'signed',
    })]);
    // The signed download is asked to clear even when the abort before it never settled.
    expect(deletes).toEqual([`signed:${first.attempt}`]);
    if (hung === 'abort') lateAbort(); else lateDelete(true);
    await Bun.sleep(10);
    expect(sql.query('SELECT stage, error, upload_id FROM attempts').get()).toEqual({ stage: 'failed', error: 'producer_stalled', upload_id: null });
    expect((await producer.settleHold(`token-${hung}`)).state).toBe('closed');
    sql.close();
  }
});

it('stages this Deployment\'s bound configuration, who started the attempt, and every recovery credential name', async () => {
  const sql = new Database(':memory:');
  const bodies = new Map<string, string>();
  const producer = producerOver(sql, [], async (key, body) => { bodies.set(key, new TextDecoder().decode(body)); return { size: body.length }; });
  const admitted = await producer.admit(admission('token-staged'));
  expect(admitted.stage).toBe('export');
  const [manifestKey] = [...bodies.keys()].filter((key) => key.endsWith('/recovery.json'));
  const manifest = JSON.parse(bodies.get(manifestKey!)!);
  expect(manifest.configuration).toEqual({ ...RECORDED_CONFIGURATION, startedBy: 'mem_owner' });
  expect(manifest.credentialsRequired).toEqual([...HOSTED_RECOVERY_CREDENTIAL_NAMES]);
  // The bound export credential is a runtime secret: no staged metadata carries it.
  for (const body of bodies.values()) expect(body).not.toContain('never-sent');
  // A restarted instance reads the same admission back from its own row.
  expect((await producerOver(sql, []).admit(admission('token-staged'))).attempt).toBe(admitted.attempt);
});

it.each([
  ['no rendered configuration', { MYCO_RECOVERY_CONFIGURATION: undefined }],
  ['a configuration naming a fleet the runtime does not run with', { MYCO_RECOVERY_CONFIGURATION: JSON.stringify({ ...RECORDED_CONFIGURATION, fleet: 4 }), MYCO_FLEET: '2' }],
  ['a configuration naming another address', { MYCO_RECOVERY_CONFIGURATION: JSON.stringify({ ...RECORDED_CONFIGURATION, url: 'https://old.example.test' }), MYCO_ORIGIN: 'https://new.example.test' }],
])('stages nothing for a new attempt with %s, while replay, status and hold settlement still answer', async (_label, bindings) => {
  const sql = new Database(':memory:');
  const writes: string[] = [];
  const configured = producerOver(sql, writes);
  const first = await configured.admit(admission('token-before'));
  const staged = writes.length;
  const unconfigured = producerOver(sql, writes, undefined, {}, bindings);
  // The attempt admitted before still answers its own token, its status and its hold.
  expect((await unconfigured.admit(admission('token-before'))).attempt).toBe(first.attempt);
  expect((await unconfigured.status()).attempt).toBe(first.attempt);
  expect((await unconfigured.settleHold('token-before')).state).toBe('open');
  expect(writes.length).toBe(staged);

  const fresh = new Database(':memory:');
  const freshWrites: string[] = [];
  const refusing = producerOver(fresh, freshWrites, undefined, {}, bindings);
  await expect(refusing.admit(admission('token-new'))).rejects.toThrow(/recovery configuration/);
  expect(freshWrites).toEqual([]);
  expect(await refusing.status()).toMatchObject({ attempt: 1, stage: 'failed', staged: null });
  expect(await refusing.settleHold('token-new')).toEqual({ state: 'closed', attempt: 1, stage: 'failed' });
});

it('stages an admission from a previous Worker under this object\'s own configuration, keeping who started it', async () => {
  const sql = new Database(':memory:');
  const bodies = new Map<string, string>();
  const producer = producerOver(sql, [], async (key, body) => { bodies.set(key, new TextDecoder().decode(body)); return { size: body.length }; });
  const { startedBy: _startedBy, ...current } = admission('token-previous');
  const previous = { ...current, configuration: { startedBy: 'previous-owner' }, credentialsRequired: [] as string[] };
  expect((await producer.admit(previous)).stage).toBe('export');
  const manifests = [...bodies.entries()].filter(([key]) => key.endsWith('/recovery.json')).map(([, body]) => JSON.parse(body));
  expect(manifests.map((manifest) => [manifest.configuration, manifest.credentialsRequired]))
    .toEqual([[{ ...RECORDED_CONFIGURATION, startedBy: 'previous-owner' }, [...HOSTED_RECOVERY_CREDENTIAL_NAMES]]]);
});

it('answers a token replayed in the other wire shape with the attempt it first admitted, staging and relabelling nothing', async () => {
  for (const firstPrevious of [true, false]) {
    const sql = new Database(':memory:');
    const puts: Array<[string, string]> = [];
    const put = async (key: string, body: Uint8Array) => { puts.push([key, new TextDecoder().decode(body)]); return { size: body.length }; };
    const { startedBy: _startedBy, ...bare } = admission('token-replayed');
    const previousShape = { ...bare, configuration: { startedBy: 'previous-owner' }, credentialsRequired: [] as string[] };
    const currentShape = { ...admission('token-replayed'), startedBy: 'current-owner' };
    const first = await producerOver(sql, [], put).admit(firstPrevious ? previousShape : currentShape);
    const staged = [...puts];
    for (const held of [producerOver(sql, [], put), producerOver(sql, [], put)]) {
      const again = await held.admit(firstPrevious ? currentShape : previousShape);
      expect([again.attempt, again.stage]).toEqual([first.attempt, 'export']);
    }
    expect(puts).toEqual(staged);
    expect(sql.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 1 });
    const recorded = JSON.parse((sql.query('SELECT admission FROM attempts').get() as { admission: string }).admission);
    expect(recorded.configuration.startedBy).toBe(firstPrevious ? 'previous-owner' : 'current-owner');
    sql.close();
  }
});

it.each([
  ['no rendered configuration', { MYCO_RECOVERY_CONFIGURATION: undefined }],
  ['a stale rendered configuration', { MYCO_FLEET: '9' }],
])('through the actual Cloudflare port with %s, answers a carried or retired token and refuses a fresh one before staging', async (_label, bindings) => {
  const sql = new Database(':memory:');
  const writes: string[] = [];
  const configured = producerOver(sql, writes);
  const first = await configured.admit(admission('token-carried'));
  expect(await configured.settleHold('token-retired')).toEqual({ state: 'retired' });
  const staged = writes.length;
  let refused = 0;
  for (const object of [configured, producerOver(sql, writes, undefined, {}, bindings)]) {
    const e = sqliteEnv();
    try {
      const port = serverEnvFromBindings({
        ...e.env, MYCO_RECOVERY_ACCOUNT_ID: 'a'.repeat(32), MYCO_RECOVERY_DATABASE_ID: '11111111-1111-4111-8111-111111111111',
        MYCO_RECOVERY_CONFIGURATION: JSON.stringify(RECORDED_CONFIGURATION), ...bindings,
        RECOVERY: { idFromName: (name: string) => name, get: () => object }, RECOVERY_BUCKET: {},
      } as never).recovery!;
      expect(port.admission.ready).toBe(false);
      const replayed = await port.admit(admission('token-carried'));
      expect([replayed.attempt, replayed.stage]).toEqual([first.attempt, 'export']);
      expect((await port.admit(admission('token-retired'))).holdRetired).toBe(true);
      // With an attempt advancing, a fresh token is answered with that attempt's progress; once it rests, it is refused.
      sql.run("UPDATE attempts SET stage = 'downloaded' WHERE id = ?", [first.attempt]);
      await expect(port.admit(admission(`token-fresh-${++refused}`))).rejects.toThrow(/recovery configuration/);
      sql.run("UPDATE attempts SET stage = 'export' WHERE id = ?", [first.attempt]);
      expect(writes.length).toBe(staged);
      expect(sql.query('SELECT COUNT(*) AS n FROM attempts').get()).toEqual({ n: 1 + refused });
    } finally { e.sqlite.close(); }
  }
  sql.close();
});

it('keeps an export whose start was never answered as one no attempt sends another beside, across a restart and the next admission (#1480)', async () => {
  const sql = new Database(':memory:');
  const bindings = { HARNESS_LAUNCH_MODE: 'record', MYCO_RECOVERY_API_ORIGIN: 'http://127.0.0.1:9' };
  const producer = producerOver(sql, [], undefined, {}, bindings);
  const first = await producer.admit(admission('token-lost'));
  const sent: Array<string | null> = [];
  let answer: () => Response = () => { throw new TypeError('fetch failed'); };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push((JSON.parse(String(init?.body)) as { current_bookmark?: string }).current_bookmark ?? null);
    return answer();
  }) as typeof fetch;
  const requested = (id: number) => (sql.query('SELECT export_requested_at AS at, bookmark FROM attempts WHERE id = ?').get(id) as { at: number | null; bookmark: string | null });
  try {
    // The request that starts the export lands and its answer is lost.
    expect((await producer.continue()).error).toBe('provider_unavailable');
    expect({ sent, recorded: requested(first.attempt!).at !== null }).toEqual({ sent: [null], recorded: true });
    // After a restart of the object, and after that attempt ends and another is admitted, nothing asks again.
    expect((await producerOver(sql, [], undefined, {}, bindings).continue()).progressed).toBe(false);
    sql.run("UPDATE attempts SET stage = 'failed', error = 'provider_unavailable' WHERE id = ?", [first.attempt!]);
    const second = await producer.admit(admission('token-next'));
    expect(second.attempt).not.toBe(first.attempt);
    expect((await producer.continue()).progressed).toBe(false);
    expect(sent).toEqual([null]);
    // Once the window after that request has passed, the next attempt starts its own.
    sql.run('UPDATE attempts SET export_requested_at = ? WHERE id = ?', [Date.now() - PRODUCER_LIMITS.exportStaleMs - 1, first.attempt!]);
    answer = () => Response.json({ success: true, errors: [], result: { success: true, status: 'active', at_bookmark: 'bm-2' } });
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    expect(sent).toEqual([null, null]);
    expect(requested(second.attempt!)).toMatchObject({ bookmark: 'bm-2' });
    expect(requested(second.attempt!).at).not.toBeNull();
  } finally { globalThis.fetch = original; sql.close(); }
});

it('reports the wait on an unsettled export in its status, and asks once after an earlier attempt\'s stale export before starting another (#1484)', async () => {
  const sql = new Database(':memory:');
  const bindings = { HARNESS_LAUNCH_MODE: 'record', MYCO_RECOVERY_API_ORIGIN: 'http://127.0.0.1:9' };
  const producer = producerOver(sql, [], undefined, {}, bindings);
  const first = await producer.admit(admission('token-first'));
  const sent: Array<string | null> = [];
  let answer: (bookmark: string | null) => Response = () => { throw new TypeError('fetch failed'); };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bookmark = (JSON.parse(String(init?.body)) as { current_bookmark?: string }).current_bookmark ?? null;
    sent.push(bookmark);
    return answer(bookmark);
  }) as typeof fetch;
  const running = (bookmark: string) => Response.json({ success: true, errors: [], result: { success: true, status: 'active', at_bookmark: bookmark } });
  try {
    // Its own start unanswered: the status says it waits on its own request, not that a step stalled.
    await producer.continue();
    expect((await producer.status()).export?.waiting).toBe('own_request');

    // That attempt learns of its export and follows it, then ends; the next attempt waits on it by name.
    sql.run('UPDATE attempts SET export_requested_at = NULL WHERE id = ?', [first.attempt!]);
    answer = () => running('bm-1');
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    sql.run("UPDATE attempts SET stage = 'failed', error = 'export_stalled' WHERE id = ?", [first.attempt!]);
    const second = await producer.admit(admission('token-second'));
    await producer.continue();
    expect((await producer.status()).export?.waiting).toBe('earlier_export');
    // The wait is shown with the request instant of the export it waits on, which bounds it.
    const requestedAt = (sql.query('SELECT export_requested_at AS at FROM attempts WHERE id = ?').get(first.attempt!) as { at: number }).at;
    expect((await producer.status()).export?.waitingSince).toBe(requestedAt);

    // Past the window, it asks after that export once: still running, so it waits again and starts nothing.
    sql.run('UPDATE attempts SET export_answered_at = ? WHERE id = ?', [Date.now() - PRODUCER_LIMITS.exportStaleMs - 1, first.attempt!]);
    const before = sent.length;
    await producer.continue();
    expect(sent.slice(before)).toEqual(['bm-1']);
    expect((await producer.status()).export?.waiting).toBe('earlier_export');

    // Once it no longer runs, the next attempt starts its own.
    sql.run('UPDATE attempts SET export_answered_at = ? WHERE id = ?', [Date.now() - PRODUCER_LIMITS.exportStaleMs - 1, first.attempt!]);
    answer = (bookmark) => (bookmark === 'bm-1'
      ? Response.json({ success: true, errors: [], result: { success: true, status: 'error', error: 'gone' } })
      : running('bm-2'));
    const again = sent.length;
    // It settles that export, then reads the list again before starting its own (#1484 F3).
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    expect(sent.slice(again)).toEqual(['bm-1']);
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    expect(sent.slice(again)).toEqual(['bm-1', null]);
    expect(sql.query('SELECT export_requested_at AS at FROM attempts WHERE id = ?').get(first.attempt!)).toEqual({ at: null });
    expect((sql.query('SELECT bookmark FROM attempts WHERE id = ?').get(second.attempt!) as { bookmark: string }).bookmark).toBe('bm-2');
  } finally { globalThis.fetch = original; sql.close(); }
});

it('forgets an unsettled export at the owner\'s word once no attempt advances, and the next attempt starts its own (#1493 G3)', async () => {
  const sql = new Database(':memory:');
  const bindings = { HARNESS_LAUNCH_MODE: 'record', MYCO_RECOVERY_API_ORIGIN: 'http://127.0.0.1:9' };
  const producer = producerOver(sql, [], undefined, {}, bindings);
  const first = await producer.admit(admission('token-lost'));
  const sent: Array<string | null> = [];
  let answer: () => Response = () => { throw new TypeError('fetch failed'); };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.push((JSON.parse(String(init?.body)) as { current_bookmark?: string }).current_bookmark ?? null);
    return answer();
  }) as typeof fetch;
  const recorded = () => sql.query('SELECT COUNT(*) AS n FROM attempts WHERE export_requested_at IS NOT NULL').get();
  try {
    // The first attempt's start is lost, and the attempt after it waits on that export.
    await producer.continue();
    sql.run("UPDATE attempts SET stage = 'failed', error = 'provider_unavailable' WHERE id = ?", [first.attempt!]);
    const second = await producer.admit(admission('token-waiting'));
    expect((await producer.continue()).progressed).toBe(false);
    expect(sent).toEqual([null]);

    // While that attempt advances, nothing is forgotten.
    expect(await forget(producer)).toEqual({ refused: 'attempt_advancing', attempt: second.attempt! });
    expect(recorded()).toEqual({ n: 1 });

    // Once it fails on the wait, the export is still refused while its request or last answer falls inside the stale
    // window, when it may still run; the status and the refusal say from when it may be forgotten.
    sql.run("UPDATE attempts SET stage = 'failed', error = 'export_unsettled' WHERE id = ?", [second.attempt!]);
    const requestedAt = (sql.query('SELECT export_requested_at AS at FROM attempts WHERE id = ?').get(first.attempt!) as { at: number }).at;
    const from = requestedAt + PRODUCER_LIMITS.exportStaleMs;
    expect((await producer.status()).unsettledExport).toEqual({ attempt: first.attempt!, forgettableAt: from });
    expect(await forget(producer)).toEqual({ refused: 'export_recent', attempt: first.attempt!, forgettableAt: from });
    // Requested long ago but answered for lately: the window runs from its last word.
    sql.run('UPDATE attempts SET export_requested_at = ?, export_answered_at = ? WHERE id = ?', [Date.now() - 2 * PRODUCER_LIMITS.exportStaleMs, Date.now() - PRODUCER_LIMITS.exportStaleMs + 60_000, first.attempt!]);
    expect(await forget(producer)).toMatchObject({ refused: 'export_recent' });
    expect(recorded()).toEqual({ n: 1 });
    // Past the window from its last word, the owner's word forgets it, once.
    sql.run('UPDATE attempts SET export_requested_at = ?, export_answered_at = ? WHERE id = ?', [Date.now() - 2 * PRODUCER_LIMITS.exportStaleMs, Date.now() - PRODUCER_LIMITS.exportStaleMs - 1, first.attempt!]);
    const logged: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { logged.push(String(line)); };
    try {
      expect(await forget(producer)).toMatchObject({ forgotten: { attempt: first.attempt! } });
    } finally { console.log = log; }
    expect(logged.map((line) => (JSON.parse(line) as { kind: string }).kind)).toContain('recovery_export_forgotten');
    expect(recorded()).toEqual({ n: 0 });
    expect(await forget(producer)).toEqual({ forgotten: null });
    expect((await producer.status()).unsettledExport).toBeUndefined();

    // The next attempt starts its own export straight away.
    await producer.admit(admission('token-after'));
    answer = () => Response.json({ success: true, errors: [], result: { success: true, status: 'active', at_bookmark: 'bm-own' } });
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    expect(sent).toEqual([null, null]);
  } finally { globalThis.fetch = original; sql.close(); }
});

it('keeps the first answer that nothing is exporting on the attempt itself, apart from when the export last ran (#1497)', async () => {
  const sql = new Database(':memory:');
  const bindings = { HARNESS_LAUNCH_MODE: 'record', MYCO_RECOVERY_API_ORIGIN: 'http://127.0.0.1:9' };
  const producer = producerOver(sql, [], undefined, {}, bindings);
  const first = await producer.admit(admission('token-absent'));
  let answer: () => Response = () => Response.json({ success: true, errors: [], result: { success: true, status: 'active', at_bookmark: 'bm-1' } });
  const original = globalThis.fetch;
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
  const row = () => sql.query('SELECT bookmark, export_answered_at AS answered, export_absent_at AS absent, re_exports AS reExports FROM attempts WHERE id = ?').get(first.attempt!) as { bookmark: string | null; answered: number | null; absent: number | null; reExports: number };
  try {
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    const ran = row();
    expect([ran.bookmark, ran.absent]).toEqual(['bm-1', null]);
    answer = () => Response.json({ success: true, errors: [], result: { success: false, error: 'Not currently exporting anything.' } });
    await producer.continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    const absent = row();
    // The window is recorded where it began, and the export's last word stays what it was.
    expect({ bookmark: absent.bookmark, answered: absent.answered, reExports: absent.reExports }).toEqual({ bookmark: 'bm-1', answered: ran.answered, reExports: 0 });
    expect(absent.absent).not.toBeNull();
    // Across a restart of the object the same window holds: the export is still followed.
    await producerOver(sql, [], undefined, {}, bindings).continue({ ...PRODUCER_LIMITS, maxPollsPerStep: 1 });
    expect({ ...row(), absent: row().absent === absent.absent }).toEqual({ ...absent, absent: true });
  } finally { globalThis.fetch = original; sql.close(); }
});

for (const change of ['demotion', 'revocation'] as const) {
  it(`recovery command issuance refuses ${change} at its own commit`, async () => {
    const fixture = sqliteEnv();
    try {
      const raced = changingAtStatement(fixture.db, 'recovery.issueForget', () => {
        fixture.sqlite.run(change === 'demotion' ? "UPDATE members SET role='member' WHERE id='mem_machine_1'" : "UPDATE members SET revoked_at=1 WHERE id='mem_machine_1'");
      });
      await expect(issueRecoveryForget(raced.store, 'mem_machine_1', Date.now(), null)).rejects.toBeInstanceOf(MemberWriteRefused);
      expect(raced.landed()).toBe(true);
      expect(fixture.sqlite.query('SELECT * FROM recovery_forget_commands').all()).toEqual([]);
    } finally { fixture.sqlite.close(); }
  });
}

it('accepts only issued recovery commands, replays them once, and binds delayed commands to their export', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const fixture = authorityStores.get(producer)!;
  try {
    const first = await producer.admit(admission('export-first'));
    const old = Date.now() - 2 * PRODUCER_LIMITS.exportStaleMs;
    sql.run("UPDATE attempts SET stage='failed', export_requested_at=? WHERE id=?", [old, first.attempt!]);
    const target = (await producer.status()).unsettledExport!;
    const command = await issueRecoveryForget(fixture.db, 'mem_machine_1', Date.now(), target);
    const delayed = await issueRecoveryForget(fixture.db, 'mem_machine_1', Date.now(), target);
    expect(await producer.forgetUnsettledExport('unissued')).toEqual({ refused: 'not_admin' });
    expect((await producer.status()).unsettledExport).toEqual(target);
    const outcome = await producer.forgetUnsettledExport(command);
    expect(outcome).toMatchObject({ forgotten: { attempt: first.attempt! } });
    const second = await producer.admit(admission('export-second'));
    sql.run("UPDATE attempts SET stage='failed', export_requested_at=? WHERE id=?", [old, second.attempt!]);
    const before = sql.query('SELECT * FROM attempts').all();
    expect(await producer.forgetUnsettledExport(command)).toEqual(outcome);
    expect(await producer.forgetUnsettledExport(delayed)).toEqual({ forgotten: null });
    expect(sql.query('SELECT * FROM attempts').all()).toEqual(before);
  } finally { sql.close(); }
});


it('schema drift aborts the multipart upload and retires its parts through failure settlement', async () => {
  const sql = new Database(':memory:');
  let aborted = 0;
  let native: unknown;
  const producer = producerOver(sql, [], undefined, { abort: async () => { aborted++; } });
  try {
    const admitted = await producer.admit(admission('schema-drift'));
    sql.run("UPDATE attempts SET stage='download',upload_id='pending-upload' WHERE id=?", [admitted.attempt]);
    sql.run("INSERT INTO parts(attempt,part,bytes,sha256,etag) VALUES(?,1,4,?,'etag')", [admitted.attempt,'a'.repeat(64)]);
    expect((await producer.noteSchemaDrift(admitted.attempt!)).error).toBe('schema_disagrees');
    native = { aborted, attempt: sql.query('SELECT stage,upload_id FROM attempts').get(), parts: sql.query('SELECT * FROM parts').all() };
  } finally { sql.close(); }
  const bundle = await Bun.build({ entrypoints: [`${import.meta.dir}/helpers/recovery-drift-entry.ts`], format: 'esm', target: 'browser', external: ['cloudflare:workers'] });
  if (!bundle.success) throw new Error(bundle.logs.map(String).join('\n'));
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: await bundle.outputs[0]!.text(),
    compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['MYCO_DB'], r2Buckets: ['BUCKET','RECOVERY_BUCKET'],
    durableObjects: { RECOVERY: { className: 'RecoveryProducer', useSQLite: true } },
    bindings: { MYCO_RECOVERY_ACCOUNT_ID: RECORDED_CONFIGURATION.accountId, MYCO_RECOVERY_DATABASE_ID: RECORDED_CONFIGURATION.databaseId,
      MYCO_RECOVERY_CONFIGURATION: JSON.stringify(RECORDED_CONFIGURATION), RECOVERY_EXPORT_TOKEN: 'local-fake-token' },
  }));
  try {
    const response = await mf.dispatchFetch('http://local/test');
    expect(await response.json()).toEqual({ aborted: true, attempt: { stage: 'failed', upload_id: null }, parts: [] });
    expect(native).toEqual({ aborted: 1, attempt: { stage: 'failed', upload_id: null }, parts: [] });
  } finally { await mf.dispose(); }
});

it('producer checkpoints replace parts and inventory atomically, including replay, clearing and faults', async () => {
  const sql = new Database(':memory:');
  try {
    const producer = producerOver(sql, []);
    const first = await producer.admit(admission('checkpoint-matrix'));
    const id = first.attempt!;
    const checkpoint = (producer as unknown as { checkpoint(): AttemptCheckpoint }).checkpoint();
    const progress = { defined: {}, scan: newInventoryProgress().scan, scanBytes: '' };
    const part = (bytes: number) => ({ part: 1, bytes, sha256: 'a'.repeat(64), etag: 'part-' + bytes });
    for (const order of [[4, 8], [8, 4]]) {
      checkpoint.clearParts(id);
      expect(checkpoint.parts(id)).toEqual([]);
      for (const bytes of order) checkpoint.recordPart(id, part(bytes), bytes, progress);
      const last = order[1]!;
      checkpoint.recordPart(id, part(last), last, progress);
      expect(checkpoint.parts(id)).toEqual([part(last)]);
      expect(checkpoint.open()?.downloadOffset).toBe(last);
    }
    const inventory = { ...newInventoryProgress(), parts: 1, bytes: 4 };
    const object = { key: 'backups/matrix', source: 'backups/matrix', bytes: 4, sha256: 'a'.repeat(64) };
    checkpoint.recordInventory(id, inventory, [object]);
    checkpoint.recordInventory(id, inventory, [object]);
    expect(checkpoint.pendingObjects(id, 10)).toEqual([{ ...object, stagedSha256: null, stagedBytes: null }]);
    for (const operation of ['part', 'inventory'] as const) {
      const before = { parts: checkpoint.parts(id), state: checkpoint.open(), objects: checkpoint.pendingObjects(id, 10) };
      sql.exec("CREATE TRIGGER fault BEFORE UPDATE ON attempts BEGIN SELECT RAISE(ABORT, 'checkpoint fault'); END");
      expect(() => operation === 'part' ? checkpoint.recordPart(id, part(16), 16, progress)
        : checkpoint.recordInventory(id, { ...inventory, parts: 2, bytes: 16 }, [{ ...object, bytes: 16 }])).toThrow('checkpoint fault');
      sql.exec('DROP TRIGGER fault');
      expect({ parts: checkpoint.parts(id), state: checkpoint.open(), objects: checkpoint.pendingObjects(id, 10) }).toEqual(before);
    }
    checkpoint.clearParts(id);
    checkpoint.clearParts(id);
    expect(checkpoint.parts(id)).toEqual([]);
    checkpoint.update(id, { stage: 'failed' });
    checkpoint.recordPart(id, part(32), 32, progress);
    checkpoint.recordInventory(id, inventory, [{ ...object, bytes: 32 }]);
    expect(checkpoint.parts(id)).toEqual([]);
    expect(checkpoint.pendingObjects(id, 10)[0]?.bytes).toBe(4);
  } finally { sql.close(); }
});

it('stops scheduled hosted attempts with backups off, releases their hold and reports no running export after later wakes', async () => {
  for (const stage of ['export', 'download', 'failed'] as const) {
    const sql = new Database(':memory:');
    let aborted = 0;
    const producer = producerOver(sql, [], undefined, { abort: async () => { aborted++; } });
    const fixture = authorityStores.get(producer)!;
    try {
      const token = 'disabled-' + stage;
      await acquireRecoveryHold(fixture.db, token, Date.now());
      const admitted = await producer.admit({ ...admission(token), startedBy: SCHEDULED_BY });
      const operation = stage === 'failed' ? null : { name: 'source read', startedAt: Date.now() };
      sql.run("UPDATE attempts SET stage=?, bookmark='held', export_requested_at=?, upload_id=?, in_flight=? WHERE id=?",
        [stage, Date.now(), stage === 'failed' ? null : 'upload', operation === null ? null : JSON.stringify(operation), admitted.attempt]);
      const env = envOverProducer(producer);
      await stampRequest(fixture.db, Date.now());
      const report = await runTick(env, Date.now(), { wake: 'clock' });
      expect(report.jobs.find(job => job.name === 'recovery-export-schedule')?.failed ?? null).toBeNull();
      expect((await producer.status()).stage).toBe('failed');
      expect(aborted).toBe(stage === 'failed' ? 0 : 1);
      expect(sql.query('SELECT upload_id, in_flight FROM attempts').get()).toEqual({ upload_id: null, in_flight: operation === null ? null : JSON.stringify(operation) });
      expect(await settleOpenHold(env, Date.now())).toBeNull();
      expect(fixture.sqlite.query('SELECT token FROM recovery_holds WHERE released_at IS NULL').all()).toEqual([]);
      for (let wake = 0; wake < 3; wake++) {
        expect(await producer.continue()).toMatchObject({ stage: 'idle', nextInMs: null, sourcePaused: false });
      }
      const status = await jsonBody<{ schedule: { unreadable?: string } }>(await askedBy(handleRecoveryExportStatus, env, { now: Date.now() }));
      expect(status).toMatchObject({ stage: 'failed', export: { running: false }, schedule: { configured: false } });
      expect(status.schedule.unreadable).toBeUndefined();
      expect(fixture.sqlite.query("SELECT value FROM deployment_settings WHERE leaf='backup.auto_interval_hours'").get()).toBeNull();
    } finally { sql.close(); }
  }
});

it('clearing Back up every stops an admitted hosted attempt before another continuation', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const fixture = authorityStores.get(producer)!;
  try {
    const token = 'reset-before-export';
    await acquireRecoveryHold(fixture.db, token, Date.now());
    await producer.admit({ ...admission(token), startedBy: SCHEDULED_BY });
    fixture.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('backup.auto_interval_hours','168',1,'mem_machine_1')");
    const env = envOverProducer(producer);
    const response = await clearBackupInterval(env, Date.now());
    expect(response.status).toBe(200);
    expect((await producer.status()).error).toBe('backup_disabled');
    expect(await producer.continue()).toMatchObject({ stage: 'idle', nextInMs: null, sourcePaused: false });
    expect(fixture.sqlite.query('SELECT token FROM recovery_holds WHERE released_at IS NULL').all()).toEqual([]);
  } finally { sql.close(); }
});

it('keeps a member-started backup advancing through a clock tick while automatic backups are off', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const fixture = authorityStores.get(producer)!;
  const env = envOverProducer(producer);
  try {
    const response = await askedBy(handleStartRecoveryExport, env, { now: Date.now() });
    expect(response.status).toBe(200);
    const before = await producer.status();
    expect(before.stage).toBe('export');
    expect(await recoveryAttemptDue(env, Date.now())).toBe(false);
    const report = await runTick(env, Date.now(), { wake: 'clock' });
    expect(report.jobs.find(job => job.name === 'recovery-export-schedule')?.failed ?? null).toBeNull();
    expect(await producer.status()).toEqual(before);
    expect(await settleOpenHold(env, Date.now())).toMatchObject({ state: 'open', attempt: before.attempt });
    expect(fixture.sqlite.query("SELECT value FROM deployment_settings WHERE leaf='backup.auto_interval_hours'").get()).toBeNull();
  } finally { sql.close(); }
});

it('returns a saved backup setting after follow-up failures and reconciles the stop on a clock tick', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const fixture = authorityStores.get(producer)!;
  const env = envOverProducer(producer);
  const logged: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((line: string) => { logged.push(line); });
  try {
    const token = 'deferred-stop';
    await acquireRecoveryHold(fixture.db, token, Date.now());
    await producer.admit({ ...admission(token), startedBy: SCHEDULED_BY });
    fixture.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('backup.auto_interval_hours','168',1,'mem_machine_1')");
    let wakes = 0;
    const refused = { ...env, recovery: { ...env.recovery, stopAttempt: async () => { throw new Error('private-producer-refusal'); } },
      wake: async () => { wakes++; throw new Error('private-wake-refusal'); } };
    const response = await clearBackupInterval(refused, Date.now());
    expect(response.status).toBe(200);
    expect(await jsonBody(response)).toEqual({ applied: true });
    expect(fixture.sqlite.query("SELECT value FROM deployment_settings WHERE leaf='backup.auto_interval_hours'").get()).toBeNull();
    expect((await producer.status()).stage).toBe('export');
    expect(wakes).toBe(1);
    expect(logged.map(line => JSON.parse(line).kind)).toEqual(expect.arrayContaining(['recovery_stop_deferred', 'recovery_wake_deferred']));
    expect(logged.join(' ')).not.toContain('private-');
    const report = await runTick(env, Date.now(), { wake: 'clock' });
    expect(report.jobs.find(job => job.name === 'recovery-export-schedule')?.failed ?? null).toBeNull();
    expect((await producer.status()).error).toBe('backup_disabled');
    expect(fixture.sqlite.query('SELECT token FROM recovery_holds WHERE released_at IS NULL').all()).toEqual([]);
  } finally { log.mockRestore(); sql.close(); }
});

it('bounds a blocked post-save stop and lets a later clock tick settle the scheduled attempt', async () => {
  const sql = new Database(':memory:');
  const producer = producerOver(sql, []);
  const fixture = authorityStores.get(producer)!;
  const env = envOverProducer(producer);
  const logged: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((line: string) => { logged.push(line); });
  try {
    const token = 'blocked-stop';
    await acquireRecoveryHold(fixture.db, token, Date.now());
    await producer.admit({ ...admission(token), startedBy: SCHEDULED_BY });
    fixture.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('backup.auto_interval_hours','168',1,'mem_machine_1')");
    let woke = false;
    const blocked = { ...env, recovery: { ...env.recovery, stopAttempt: () => new Promise<void>(() => {}) },
      wake: async () => { woke = true; } };
    const started = Date.now();
    const response = await clearBackupInterval(blocked, started);
    expect(response.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(woke).toBe(true);
    expect(logged.map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ kind: 'recovery_stop_deferred', error_reason: 'Error:unknown' }));
    await runTick(env, Date.now(), { wake: 'clock' });
    expect((await producer.status()).error).toBe('backup_disabled');
    expect(fixture.sqlite.query('SELECT token FROM recovery_holds WHERE released_at IS NULL').all()).toEqual([]);
  } finally { log.mockRestore(); sql.close(); }
}, 30_000);
