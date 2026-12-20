/**
 * Store maintenance: the native port against a real volume, the claim and cadence every run goes through, and
 * the hosted target's named limit failures.
 *
 * The native checks run over a file on disk: the integrity check reads it from a thread of its own. What
 * they find is SQLite's own answer for a store this test damaged, never a stand-in.
 */
import { afterEach, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seededSqlite } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, PRINCIPAL, asOwner, asOwnerPost, ownerCookie } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { sqliteStoreMaintenance, checkIntegrityOffThread } from '@myco-server-worker/platform/bun/store-maintenance.js';
import { classifyD1Error } from '@myco-server-worker/platform/cloudflare/env.js';
import {
  cadenceOf, latestMeasurements, latestOutcome, maintenanceDue, maintenanceStatus, runMaintenance,
  type Exclusivity, type MaintenanceCheck, type MaintenanceOutcome, type PortResult, type StoreMaintenancePort, type StoreMeasurement,
} from '@myco-server-worker/core/store-maintenance.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { engineAssertions, runTick } from '@myco-server-worker/core/tick.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { createBunHandler } from '@myco-server-worker/entry/bun.js';
import { stampRequest } from '@myco-server-worker/core/activity.js';
import { d1StoreMaintenance } from '@myco-server-worker/platform/cloudflare/store-maintenance.js';
import { QUICK_CHECK_BATCH } from '@myco-server-worker/db/maintenance/store-checks.js';
import { claimMaintenanceOutcome, completeMaintenanceOutcome, maintenanceOutcomeText, recordMaintenanceProgress } from '@myco-server-worker/db/maintenance/outcomes.js';
import { boundFindings, MAX_FINDINGS } from '@myco-server-worker/db/maintenance/findings.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

const HOUR = 3_600_000;
/** A port that can say nothing of the store's size now. */
const UNMEASURED = { limitedBy: 'disk' as const, measure: async () => [] };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function seedVolume(file: string): void {
  const seed = seededSqlite();
  try { fs.writeFileSync(file, seed.serialize()); }
  finally { seed.close(); }
}

/** A migrated Deployment database in a file of its own, in WAL mode as the self-hosted target opens it. */
function volume(): { sqlite: Database; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-maintenance-'));
  dirs.push(dir);
  const file = path.join(dir, 'myco.db');
  seedVolume(file);
  const sqlite = new Database(file, { create: true });
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA foreign_keys = ON');
  return { sqlite, file };
}

it('native optimize and integrity on a clean volume answer no findings and a measured size', async () => {
  const { sqlite } = volume();
  const port = sqliteStoreMaintenance(sqlite);
  const optimized = await port.run('optimize');
  expect(optimized.findings).toEqual([]);
  expect(optimized.measurements.find((m) => m.name === 'size')).toMatchObject({ state: 'measured', unit: 'bytes' });
  const checked = await port.run('integrity');
  expect(checked).toMatchObject({ findings: [] });
});

it('native integrity reports a dangling foreign key and a damaged index in SQLite\'s own words', async () => {
  const { sqlite, file } = volume();
  sqlite.exec('CREATE TABLE maint_parent (id INTEGER PRIMARY KEY)');
  sqlite.exec('CREATE TABLE maint_child (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES maint_parent(id), label TEXT)');
  sqlite.exec('CREATE INDEX maint_child_label ON maint_child (label)');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  sqlite.exec(`INSERT INTO maint_child (parent, label) VALUES (99, 'label-original'), (NULL, 'label-other')`);
  sqlite.exec('PRAGMA foreign_keys = ON');
  // Rewrite the index's stored key on disk, so the entry no longer matches the row it indexes.
  const { rootpage } = sqlite.query(`SELECT rootpage FROM sqlite_schema WHERE name = 'maint_child_label'`).get() as { rootpage: number };
  const pageSize = (sqlite.query('PRAGMA page_size').get() as { page_size: number }).page_size;
  sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  sqlite.close();
  const bytes = fs.readFileSync(file);
  const page = bytes.subarray((rootpage - 1) * pageSize, rootpage * pageSize);
  const at = page.indexOf('label-original');
  expect(at).toBeGreaterThan(0);
  page.write('label-damaged!', at);
  fs.writeFileSync(file, bytes);
  const reopened = new Database(file, { readwrite: true });
  const result = await sqliteStoreMaintenance(reopened).run('integrity');
  reopened.close();
  expect(result.findings).toEqual(['row 1 missing from index maint_child_label', 'foreign key: maint_child row 1 names a missing maint_parent']);
});

it('a native check that finds more than it keeps says so', async () => {
  const { sqlite, file } = volume();
  sqlite.exec('CREATE TABLE maint_parent (id INTEGER PRIMARY KEY)');
  sqlite.exec('CREATE TABLE maint_child (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES maint_parent(id))');
  sqlite.exec('PRAGMA foreign_keys = OFF');
  sqlite.exec('INSERT INTO maint_child (parent) VALUES (97), (98), (99)');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const report = await checkIntegrityOffThread(file, { max: 2 });
  expect(report).toEqual({ findings: ['foreign key: maint_child row 1 names a missing maint_parent', 'foreign key: maint_child row 2 names a missing maint_parent'], truncated: true });
});

it('capture keeps committing while the native integrity check reads', async () => {
  const { sqlite, file } = volume();
  sqlite.exec('CREATE TABLE maint_load (id INTEGER PRIMARY KEY, a TEXT)');
  sqlite.exec(`WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 200000) INSERT INTO maint_load (a) SELECT hex(randomblob(16)) FROM c`);
  sqlite.exec('CREATE INDEX maint_load_a ON maint_load (a)');
  let done = false;
  let writes = 0;
  const check = checkIntegrityOffThread(file).then((report) => { done = true; return report; });
  while (!done) {
    sqlite.query('INSERT INTO maint_load (a) VALUES (?)').run(`w${writes}`);
    writes += 1;
    await Bun.sleep(1);
  }
  const report = await check;
  expect(report.findings).toEqual([]);
  expect(writes).toBeGreaterThan(0);
  expect((sqlite.query(`SELECT COUNT(*) AS n FROM maint_load WHERE a LIKE 'w%'`).get() as { n: number }).n).toBe(writes);
});

/** A port that runs `checks` alone and whose run waits until the test releases it, so two runs can be made to overlap. */
function gatedPort(exclusivity: Exclusivity = { kind: 'serving-owner', holder: 'this-process' }, result: PortResult = { findings: [], measurements: [] }, checks: MaintenanceCheck = 'optimize') {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: MaintenanceCheck[] = [];
  const supportOf = (check: MaintenanceCheck) => check === checks ? { supported: true as const, label: 'test' } : { supported: false as const, reason: 'not on this target' };
  const port: StoreMaintenancePort = {
    support: { optimize: supportOf('optimize'), integrity: supportOf('integrity') },
    exclusivity,
    ...UNMEASURED,
    run: async (check) => { calls.push(check); await gate; return result; },
  };
  return { port, calls, release };
}

function releasedPort(exclusivity?: Exclusivity): StoreMaintenancePort {
  const gated = gatedPort(exclusivity);
  gated.release();
  return gated.port;
}

function coreEnv(port: StoreMaintenancePort) {
  const fixture = sqliteEnv();
  const env = { ...fixture.serverEnv, storeMaintenance: port } as ServerEnv;
  const setLeaf = (leaf: string, value: unknown) => fixture.sqlite
    .query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 0, 'test')`)
    .run(leaf, JSON.stringify(value));
  const setRecord = (check: MaintenanceCheck, record: Partial<MaintenanceOutcome>) => fixture.sqlite
    .query(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)`).run(`maintenance.${check}`, JSON.stringify({ check, trigger: 'owner', state: 'running', claimExpiresAt: null,
      holder: null, finishedAt: null, errorClass: null, findings: [], findingsOmitted: 0, measurements: [], powerState: null, ...record }));
  return { env, setLeaf, setRecord, settle: fixture.deferred.settle };
}

const D1_LIKE: Exclusivity = { kind: 'platform-limit', statementLimitMs: 30_000, statements: { optimize: 1, integrity: 2 } };
/** A platform-limited port that runs both checks, finds nothing and measures the store's size. */
const MEASURED: StoreMaintenancePort = {
  support: { optimize: { supported: true, label: 'test' }, integrity: { supported: true, label: 'test' } },
  exclusivity: D1_LIKE,
  ...UNMEASURED,
  run: async () => ({ findings: [], measurements: [{ name: 'size', state: 'measured', value: 4096, unit: 'bytes' }] }),
};

it('an unset or invalid cadence is stated as such and schedules nothing', async () => {
  const { env, setLeaf } = coreEnv(gatedPort().port);
  expect(await cadenceOf(env, 'optimize')).toEqual({ state: 'not_configured', leaf: 'maintenance.auto_optimize' });
  setLeaf('maintenance.auto_optimize', true);
  expect(await cadenceOf(env, 'optimize')).toEqual({ state: 'not_configured', leaf: 'maintenance.auto_optimize_interval_hours' });
  setLeaf('maintenance.auto_optimize_interval_hours', 5000);
  expect(await cadenceOf(env, 'optimize')).toMatchObject({ state: 'invalid', leaf: 'maintenance.auto_optimize_interval_hours' });
  expect(await maintenanceDue(env, 'optimize', 0)).toBe(false);
  expect(await runMaintenance(env, 'optimize', 'schedule', 0)).toMatchObject({ outcome: 'refused', refusal: 'not_configured' });
});

it('a scheduled run starts once per interval', async () => {
  const { env, setLeaf, settle } = coreEnv(releasedPort());
  setLeaf('maintenance.auto_optimize', true);
  setLeaf('maintenance.auto_optimize_interval_hours', 24);
  const t0 = 1_000 * HOUR;
  expect(await maintenanceDue(env, 'optimize', t0)).toBe(true);
  expect(await runMaintenance(env, 'optimize', 'schedule', t0)).toMatchObject({ outcome: 'started', record: { state: 'running', trigger: 'schedule' } });
  await settle();
  expect(await maintenanceDue(env, 'optimize', t0 + HOUR)).toBe(false);
  expect(await runMaintenance(env, 'optimize', 'schedule', t0 + HOUR)).toMatchObject({ outcome: 'refused', refusal: 'not_due' });
  expect(await maintenanceDue(env, 'optimize', t0 + 24 * HOUR)).toBe(true);
  expect(await runMaintenance(env, 'optimize', 'schedule', t0 + 24 * HOUR)).toMatchObject({ outcome: 'started' });
});

it('the engine runs a due check on its own clock alone, holds an idle Deployment at sleep for it, and lets go once it ran', async () => {
  const gated = gatedPort();
  gated.release();
  const { env, setLeaf } = coreEnv(gated.port);
  setLeaf('maintenance.auto_optimize', true);
  setLeaf('maintenance.auto_optimize_interval_hours', 24);
  const t0 = 1_000 * HOUR;
  const held = (await engineAssertions(env, t0)).map((a) => a.name);
  expect(held).toContain('maintenance:due');
  const requested = await runTick(env, t0, { wake: 'request' });
  expect(requested.jobs.map((j) => j.name)).not.toContain('database-optimize');
  expect(gated.calls).toEqual([]);
  const clocked = await runTick(env, t0, { wake: 'clock' });
  expect(clocked.state).toBe('sleep');
  expect(clocked.jobs.find((j) => j.name === 'database-optimize')).toEqual({ name: 'database-optimize', changed: 1, failed: null, more: false });
  expect(clocked.jobs.find((j) => j.name === 'database-integrity-check')).toEqual({ name: 'database-integrity-check', changed: 0, failed: null, more: false });
  expect((await engineAssertions(env, t0 + HOUR)).map((a) => a.name)).not.toContain('maintenance:due');
  expect((await runTick(env, t0 + HOUR, { wake: 'clock' })).state).toBe('deep_sleep');
  expect(gated.calls).toEqual(['optimize']);
  expect(await latestOutcome(env, 'optimize')).toMatchObject({ state: 'healthy', trigger: 'schedule', powerState: 'sleep' });
});

it('on the serving owner, an owner\'s run answers its running claim, and work in flight refuses a second run however long it has taken', async () => {
  const gated = gatedPort();
  const { env, settle } = coreEnv(gated.port);
  const t0 = 1_000 * HOUR;
  expect(await runMaintenance(env, 'optimize', 'owner', t0)).toMatchObject({ outcome: 'started', record: { state: 'running', trigger: 'owner' } });
  expect(await runMaintenance(env, 'optimize', 'owner', t0 + 48 * HOUR, { clock: () => t0 + 48 * HOUR })).toMatchObject({ outcome: 'refused', refusal: 'already_running' });
  expect(await maintenanceDue(env, 'optimize', t0 + 48 * HOUR)).toBe(false);
  gated.release();
  await settle();
  expect(await latestOutcome(env, 'optimize')).toMatchObject({ state: 'healthy', trigger: 'owner' });
  expect(gated.calls).toEqual(['optimize']);
  expect(await runMaintenance(env, 'optimize', 'owner', t0 + 49 * HOUR)).toMatchObject({ outcome: 'started' });
});

it('on the serving owner, a running record another process left is not a run', async () => {
  const { env, setRecord } = coreEnv(releasedPort());
  setRecord('optimize', { runId: 'dead', startedAt: 0, holder: 'a-process-that-died' });
  expect(await runMaintenance(env, 'optimize', 'owner', HOUR)).toMatchObject({ outcome: 'started', record: { holder: 'this-process' } });
});

it('on a platform-limited store, a run inside its bound refuses another, and past it a stale finish never replaces the newer record', async () => {
  const slow = gatedPort(D1_LIKE, { findings: ['stale'], measurements: [] });
  const { env } = coreEnv(slow.port);
  const t0 = 1_000 * HOUR;
  const stale = runMaintenance(env, 'optimize', 'owner', t0, { clock: () => t0 });
  await Bun.sleep(5);
  const held=await latestOutcome(env,'optimize');
  expect(held?.claimExpiresAt).toBeGreaterThan(t0);
  const bound=held!.claimExpiresAt!-t0;
  expect(await runMaintenance(env, 'optimize', 'owner', t0 + bound - 1, { clock: () => t0 + bound - 1 })).toMatchObject({ outcome: 'refused', refusal: 'already_running' });
  const fresh = await runMaintenance({ ...env, storeMaintenance: releasedPort(D1_LIKE) }, 'optimize', 'owner', t0 + bound, { clock: () => t0 + bound });
  expect(fresh).toMatchObject({ outcome: 'ran', recorded: true, record: { state: 'healthy' } });
  slow.release();
  expect(await stale).toMatchObject({ outcome: 'ran', recorded: false });
  const latest = await latestOutcome(env, 'optimize');
  expect(latest?.runId).toBe(fresh.outcome === 'ran' ? fresh.record.runId : '');
});

it('optimize records the bytes recorded blobs hold beside the port\'s measurements, and integrity adds none', async () => {
  const fixture = sqliteEnv();
  const env = { ...fixture.serverEnv, storeMaintenance: MEASURED } as ServerEnv;
  fixture.sqlite.query(`INSERT INTO blobs (project_id, key, size, media_type, token_id, received_at, generation) VALUES ('proj_1', 'a', 300, 'text/plain', 't', 0, '00000000-0000-4000-8000-000000000001'), ('proj_2', 'b', 45, 'text/plain', 't', 0, '00000000-0000-4000-8000-000000000002')`).run();
  expect(await runMaintenance(env, 'optimize', 'owner', HOUR)).toMatchObject({ outcome: 'ran', record: { measurements: [
    { name: 'size', state: 'measured', value: 4096, unit: 'bytes' }, { name: 'blob_bytes', state: 'measured', value: 345, unit: 'bytes' },
  ] } });
  expect(await runMaintenance(env, 'integrity', 'owner', HOUR)).toMatchObject({ outcome: 'ran', record: { measurements: [{ name: 'size', state: 'measured', value: 4096, unit: 'bytes' }] } });
});

it('serves each measurement from the check that finished last, whichever check that is', async () => {
  const { env, setRecord } = coreEnv(releasedPort());
  const size = (value: number): StoreMeasurement => ({ name: 'size', state: 'measured', value, unit: 'bytes' });
  const blobs: StoreMeasurement = { name: 'blob_bytes', state: 'measured', value: 7, unit: 'bytes' };
  const finished = (check: MaintenanceCheck, finishedAt: number, measurements: StoreMeasurement[]) =>
    setRecord(check, { runId: `${check}-${finishedAt}`, state: 'healthy', startedAt: finishedAt - 1, finishedAt, measurements });
  finished('optimize', 100, [size(1_000), blobs]);
  finished('integrity', 200, [size(2_000)]);
  expect(await latestMeasurements(env)).toEqual([{ ...size(2_000), measuredAt: 200 }, { ...blobs, measuredAt: 100 }]);
  finished('optimize', 300, [size(3_000), blobs]);
  expect(await latestMeasurements(env)).toEqual([{ ...size(3_000), measuredAt: 300 }, { ...blobs, measuredAt: 300 }]);
  setRecord('integrity', { runId: 'running', startedAt: 400 });
  expect(await latestMeasurements(env)).toEqual([{ ...size(3_000), measuredAt: 300 }, { ...blobs, measuredAt: 300 }]);
});

it('an unsupported check is refused with its reason and records nothing', async () => {
  const { env } = coreEnv(gatedPort().port);
  expect(await runMaintenance(env, 'integrity', 'owner', 0)).toEqual({ outcome: 'refused', refusal: 'unsupported', reason: 'not on this target' });
  expect(await latestOutcome(env, 'integrity')).toBeNull();
});

it('a port failure is recorded under its named class', async () => {
  const failing: StoreMaintenancePort = {
    ...releasedPort(),
    run: async () => { throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan"); },
  };
  const { env, settle } = coreEnv(failing);
  expect(await runMaintenance(env, 'optimize', 'owner', 0)).toMatchObject({ outcome: 'started' });
  await settle();
  expect(await latestOutcome(env, 'optimize')).toMatchObject({ state: 'failed', errorClass: 'store_quota' });
  const d1: StoreMaintenancePort = { ...failing, exclusivity: D1_LIKE };
  expect(await runMaintenance({ ...env, storeMaintenance: d1 }, 'optimize', 'owner', 0)).toMatchObject({ outcome: 'ran', record: { state: 'failed', errorClass: 'store_quota' } });
});

it('findings past the kept limit are counted, and the outcome keeps its state', () => {
  const many = Array.from({ length: MAX_FINDINGS + 3 }, (_, i) => `problem ${i}`);
  expect(boundFindings(many)).toMatchObject({ findingsOmitted: 3 });
  expect(boundFindings(many).findings).toHaveLength(MAX_FINDINGS);
});

it('D1\'s documented limit refusals are named apart from other storage errors', () => {
  expect(classifyD1Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow")).toBe('store_quota');
  expect(classifyD1Error('D1_ERROR: Exceeded maximum DB size.')).toBe('store_size');
  expect(classifyD1Error("D1_ERROR: Your account has exceeded D1's maximum account storage limit, please contact Cloudflare")).toBe('store_size');
  expect(classifyD1Error('D1_ERROR: no such table: x')).toBe('db');
});

it('an owner reads every check and runs one through the served routes, on the path the clock takes', async () => {
  const e = sqliteEnv();
  const env = { ...e.env, ...OWNER_ENV };
  const listed = await (await worker.fetch(await asOwner(e.db, '/api/maintenance'), env)).json() as { checks: Array<{ check: string; support: { supported: boolean }; cadence: { state: string }; latest: unknown }> };
  expect(listed.checks.map((c) => [c.check, c.support.supported, c.cadence.state, c.latest])).toEqual([
    ['optimize', true, 'not_configured', null],
    ['integrity', true, 'not_configured', null],
  ]);
  const ran = await worker.fetch(await asOwnerPost(e.db, '/api/maintenance/integrity/run'), env);
  expect(ran.status).toBe(200);
  expect(await ran.json()).toMatchObject({ check: 'integrity', trigger: 'owner', state: 'healthy', findings: [] });
  const again = await (await worker.fetch(await asOwner(e.db, '/api/maintenance'), env)).json() as { checks: Array<{ check: string; latest: { state: string } | null }> };
  expect(again.checks.find((c) => c.check === 'integrity')?.latest?.state).toBe('healthy');
  expect((await worker.fetch(await asOwnerPost(e.db, '/api/maintenance/vacuum/run'), env)).status).toBe(404);
  const signedOut = new Request('https://s/api/maintenance/optimize/run', { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' } });
  expect((await worker.fetch(signedOut, env)).status).toBe(401);
});

/** The same for the integrity check, on the serving-owner exclusivity the self-hosted port declares. */
const pendingIntegrity = (result?: PortResult) => gatedPort(undefined, result, 'integrity');

/** A self-hosted server over a volume of its own whose checks run on `port`, and its owner's requests to it. */
async function servedVolume(port: StoreMaintenancePort) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-maintenance-served-'));
  dirs.push(dir);
  const databasePath = path.join(dir, 'myco.db');
  seedVolume(databasePath);
  const handler = await createBunHandler({ databasePath, blobDir: path.join(dir, 'blobs'), header: 'x-forwarded-for', wakeLoop: false, ...OWNER_ENV });
  handler.env.storeMaintenance = port;
  const owner = async (route: string, method = 'GET') => handler.fetch(new Request(`https://s${route}`, {
    method, headers: { cookie: await ownerCookie(handler.env.db), 'x-forwarded-for': '1.2.3.4', origin: 'https://s' },
  }));
  return { handler, databasePath, owner };
}

function nativeEnv(port: StoreMaintenancePort) {
  const { sqlite } = volume();
  for (const [leaf, value] of [['maintenance.auto_integrity_check', true], ['maintenance.auto_integrity_check_interval_hours', 24]] as const) {
    sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 0, 'test')`).run(leaf, JSON.stringify(value));
  }
  const env = serverEnvFromBunConfig({ sqlite, blobDir: fs.mkdtempSync(path.join(os.tmpdir(), 'myco-maintenance-blobs-')) });
  env.storeMaintenance = port;
  return { env, sqlite };
}

it('on the self-hosted clock, a scheduled integrity check is claimed and handed off; the next tick runs the lease sweep and every other job while it reads', async () => {
  const pending = pendingIntegrity();
  const { env } = nativeEnv(pending.port);
  const t0 = 1_000 * HOUR;
  await stampRequest(env.db, t0 - 31 * 60_000);
  const first = await runTick(env, t0, { wake: 'clock' });
  expect(first.jobs.find((j) => j.name === 'database-integrity-check')).toEqual({ name: 'database-integrity-check', changed: 1, failed: null, more: false });
  expect(pending.calls).toEqual(['integrity']);
  expect(await latestOutcome(env, 'integrity')).toMatchObject({ state: 'running', trigger: 'schedule', holder: 'this-process' });

  const next = await runTick(env, t0 + 60_000, { wake: 'clock' });
  expect(next.jobs.find((j) => j.name === 'worker-lease-sweep')).toEqual({ name: 'worker-lease-sweep', changed: 0, failed: null, more: false });
  expect(next.jobs.every((j) => j.failed === null)).toBe(true);
  expect(next.jobs.find((j) => j.name === 'database-integrity-check')?.changed).toBe(0);
  expect(await runMaintenance(env, 'integrity', 'owner', t0 + 60_000)).toMatchObject({ outcome: 'refused', refusal: 'already_running' });
  expect(pending.calls).toEqual(['integrity']);

  let settled = false;
  const settling = env.settle().then(() => { settled = true; });
  await Bun.sleep(5);
  expect(settled).toBe(false);
  pending.release();
  await settling;
  expect(await latestOutcome(env, 'integrity')).toMatchObject({ state: 'healthy', trigger: 'schedule', powerState: 'sleep' });
  expect(await runMaintenance(env, 'integrity', 'owner', t0 + 2 * 60_000)).toMatchObject({ outcome: 'started' });
});

it('a handed-off check that fails records its named class and releases its in-flight mark', async () => {
  const failing: StoreMaintenancePort = { ...pendingIntegrity().port, run: async () => { throw new Error('SQLITE_CORRUPT: database disk image is malformed'); } };
  const { env } = nativeEnv(failing);
  const t0 = 1_000 * HOUR;
  expect(await runMaintenance(env, 'integrity', 'schedule', t0)).toMatchObject({ outcome: 'started', record: { state: 'running' } });
  await env.settle();
  expect(await latestOutcome(env, 'integrity')).toMatchObject({ state: 'failed', errorClass: expect.any(String), finishedAt: expect.any(Number) });
  expect((await latestOutcome(env, 'integrity'))?.errorClass).not.toBe('none');
  expect(await runMaintenance(env, 'integrity', 'owner', t0 + 1)).toMatchObject({ outcome: 'started' });
});

it('an unreadable maintenance record is reported by name without stopping the tick\'s other jobs', async () => {
  const { env, setLeaf } = coreEnv(releasedPort());
  setLeaf('maintenance.auto_optimize', true);
  setLeaf('maintenance.auto_optimize_interval_hours', 24);
  await env.db.prepare(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('maintenance.optimize', 'not a record')`).run();
  await stampRequest(env.db, 1_000 * HOUR - 31 * 60_000);
  const logged: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  try {
    const report = await runTick(env, 1_000 * HOUR, { wake: 'clock' });
    expect(report.jobs.find((j) => j.name === 'worker-lease-sweep')).toEqual({ name: 'worker-lease-sweep', changed: 0, failed: null, more: false });
    expect(report.jobs.filter((j) => j.failed !== null).map((j) => j.name)).toEqual(['database-optimize']);
  } finally {
    log.mockRestore();
  }
  expect(logged.map((l) => JSON.parse(l) as Record<string, unknown>).find((e) => e.kind === 'maintenance_due_failed'))
    .toMatchObject({ error_class: expect.any(String) });
});

it('on the self-hosted target, close() waits for a handed-off check and records it before the store closes', async () => {
  const pending = pendingIntegrity();
  const { handler, databasePath } = await servedVolume(pending.port);
  await handler.env.db.prepare(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('maintenance.auto_integrity_check', 'true', 0, 't'), ('maintenance.auto_integrity_check_interval_hours', '24', 0, 't')`).run();
  expect(await runMaintenance(handler.env, 'integrity', 'schedule', 1_000 * HOUR)).toMatchObject({ outcome: 'started' });
  let closed = false;
  const closing = handler.close().then(() => { closed = true; });
  await Bun.sleep(5);
  expect(closed).toBe(false);
  pending.release();
  await closing;
  const reopened = new Database(databasePath, { readonly: true });
  const row = reopened.query(`SELECT value FROM schema_meta WHERE key = 'maintenance.integrity'`).get() as { value: string };
  reopened.close();
  expect(JSON.parse(row.value)).toMatchObject({ state: 'healthy', trigger: 'schedule' });
});

it('on the self-hosted target, an owner\'s run is answered at once with its running claim, reads as running, and lands after the answer', async () => {
  const pending = pendingIntegrity();
  const { handler, owner } = await servedVolume(pending.port);
  const ran = await owner('/api/maintenance/integrity/run', 'POST');
  expect(ran.status).toBe(200);
  expect(await ran.json()).toMatchObject({ check: 'integrity', trigger: 'owner', state: 'running', finishedAt: null, holder: 'this-process' });
  const listed = await (await owner('/api/maintenance')).json() as { checks: Array<{ check: string; running: boolean; latest: { state: string } | null }> };
  expect(listed.checks.find((c) => c.check === 'integrity')).toMatchObject({ running: true, latest: { state: 'running' } });
  const again = await owner('/api/maintenance/integrity/run', 'POST');
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ refusal: 'already_running' });
  pending.release();
  await handler.env.settle();
  const after = await (await owner('/api/maintenance')).json() as { checks: Array<{ check: string; running: boolean; latest: { state: string; trigger: string } | null }> };
  expect(after.checks.find((c) => c.check === 'integrity')).toMatchObject({ running: false, latest: { state: 'healthy', trigger: 'owner' } });
  await handler.close();
});

/** A check the owner started over the served route: `settled` lets it checkpoint, finish and answers the record it left. */
async function startedCheck() {
  const pending = pendingIntegrity({ findings: ['row 1 missing from index a'], measurements: [] });
  const { handler, owner } = await servedVolume({ ...pending.port, run: async (check, progress) => {
    const result = await pending.port.run(check);
    await progress!({ completedTables: 1, totalTables: 2, completedStatements: 1, totalStatements: 2, remainingBatches: 1 }, { findings: result.findings, findingsOmitted: 0 });
    return result;
  } });
  const start = () => owner('/api/maintenance/integrity/run', 'POST');
  const latest = () => latestOutcome(handler.env, 'integrity');
  const record = await (await start()).json() as MaintenanceOutcome;
  return { handler, start, latest, record, settled: async () => { pending.release(); await handler.env.settle(); return latest(); } };
}

it('an administrator who loses the role while their check runs keeps its result, and can start no other', async () => {
  const { handler, start, latest, record, settled } = await startedCheck();
  await handler.env.db.prepare(`UPDATE members SET role = 'member' WHERE id = ?`).bind(PRINCIPAL.id).run();
  const kept = await settled();
  expect(kept).toMatchObject({ runId: record.runId, state: 'findings', finishedAt: expect.any(Number), findings: ['row 1 missing from index a'] });
  expect((await start()).status).toBe(403);
  expect(await latest()).toEqual(kept);
  await handler.close();
});

it('a check an administrator started writes nothing once another run holds the record', async () => {
  const { handler, record, settled } = await startedCheck();
  await handler.env.db.prepare(`UPDATE schema_meta SET value = ? WHERE key = 'maintenance.integrity'`).bind(JSON.stringify({ ...record, runId: 'newer' })).run();
  expect(await settled()).toMatchObject({ runId: 'newer', state: 'running', findings: [] });
  await handler.close();
});

it('adds codes beside text in stored and freshly run maintenance outcomes', async () => {
  const fixture = sqliteEnv();
  try {
    const port = {
      support: { optimize: { supported: false as const, reason: 'not supported here' }, integrity: { supported: true as const, label: 'Checks records' } },
      exclusivity: { kind: 'platform-limit' as const, statementLimitMs: 100, statements: { optimize: 1, integrity: 1 } },
      ...UNMEASURED,
    run: async () => ({ findings: ['original store finding'], measurements: [{ name: 'size' as const, state: 'unavailable' as const, reason: 'original measurement reason' }] }),
    };
    const env = { ...fixture.serverEnv, storeMaintenance: port };
    const result = await runMaintenance(env, 'integrity', 'owner', 1);
    expect(result.outcome).toBe('ran');
    if (result.outcome !== 'ran') throw new Error('check did not finish');
    expect(result.record).toMatchObject({ findings: ['original store finding'], findingCodes: ['store_problem'], measurements: [{ reason: 'original measurement reason', reasonCode: 'measurement_unavailable' }] });
    const stored = { ...result.record, findingCodes: undefined, measurements: [{ name: 'size', state: 'unavailable', reason: 'original measurement reason' }] };
    fixture.sqlite.query("UPDATE schema_meta SET value = ? WHERE key = 'maintenance.integrity'").run(JSON.stringify(stored));
    const statuses = await maintenanceStatus(env, 2);
    expect(statuses[0]?.support).toMatchObject({ supported: false, reason: 'not supported here', reasonCode: 'check_unsupported' });
    expect(statuses[1]?.latest).toMatchObject({ findings: ['original store finding'], findingCodes: ['store_problem'], measurements: [{ reasonCode: 'measurement_unavailable' }] });
  } finally { fixture.sqlite.close(); }
});

 it('keeps optimize measurements and outcome when the registered storage counters are unavailable', async () => {
  const fixture = sqliteEnv();
  const prepare = fixture.serverEnv.db.prepare.bind(fixture.serverEnv.db);
  const failing = spyOn(fixture.serverEnv.db, 'prepare').mockImplementation((sql) => {
    if (/storage_usage/.test(sql)) throw new Error('storage usage unavailable');
    return prepare(sql);
  });
  try {
    expect(await runMaintenance({ ...fixture.serverEnv, storeMaintenance: MEASURED }, 'optimize', 'owner', HOUR)).toMatchObject({
      outcome: 'ran', record: { state: 'healthy', errorClass: null, measurements: [
        { name: 'size', state: 'measured', value: 4096, unit: 'bytes' },
        { name: 'blob_bytes', state: 'unavailable', reason: expect.any(String) },
      ] },
    });
  } finally { failing.mockRestore(); }
});

/** The D1 port on a seeded store, with `quick_check` batches failing from the given batch number on. */
function hostedPort(failFromBatch = Number.POSITIVE_INFINITY) {
  const fixture = sqliteEnv();
  const store = fixture.serverEnv.db;
  let batches = 0;
  const db: RelationalStore = new Proxy(store, { get(target, property, receiver) {
    if (property !== 'batch') return Reflect.get(target, property, receiver);
    return async (statements: Parameters<RelationalStore['batch']>[0]) => {
      if (statements.length === QUICK_CHECK_BATCH && ++batches >= failFromBatch) throw new Error('D1_ERROR: the batch stopped');
      return store.batch(statements);
    };
  } });
  const port = d1StoreMaintenance(db);
  return { fixture, port, env: { ...fixture.serverEnv, db, storeMaintenance: port } as ServerEnv };
}

const tableCount = (sqlite: Database) => (sqlite.query(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'`).get() as { n: number }).n;

it('the hosted integrity check reports every table it checked and counts the statements it actually sends', async () => {
  const { fixture, port } = hostedPort();
  const seen: Array<{ completedTables: number; totalTables: number; completedStatements: number; totalStatements: number; remainingBatches: number }> = [];
  const result = await port.run('integrity', async (value) => { seen.push(value); });
  const tables = tableCount(fixture.sqlite);
  expect(tables).toBeGreaterThan(QUICK_CHECK_BATCH);
  expect(result.findings).toEqual([]);
  expect(seen[0]).toEqual({ completedTables: 0, totalTables: tables, completedStatements: 1, totalStatements: tables + 2, remainingBatches: Math.ceil(tables / QUICK_CHECK_BATCH) });
  expect(seen.at(-1)).toEqual({ completedTables: tables, totalTables: tables, completedStatements: tables + 2, totalStatements: tables + 2, remainingBatches: 0 });
  expect(seen.map((value) => value.completedTables)).toEqual([...seen.map((value) => value.completedTables)].sort((a, b) => a - b));
  fixture.sqlite.close();
});

/** A file-backed hosted Deployment holding a real CHECK violation in the first table a walk reaches. `step` governs each full quick-check batch. */
function damagedVolume(step: (batch: number) => 'send' | 'stop' | 'fail') {
  const { sqlite, file } = volume();
  sqlite.exec(`CREATE TABLE aaa_damage (n INTEGER CHECK(n > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO aaa_damage VALUES (-1); PRAGMA ignore_check_constraints = OFF`);
  const store = sqliteRelationalStore(sqlite);
  let batches = 0;
  let reached!: () => void;
  const stopped = new Promise<void>((resolve) => { reached = resolve; });
  const db: RelationalStore = { ...store, batch: ((statements: Parameters<RelationalStore['batch']>[0]) => {
    if (statements.length === QUICK_CHECK_BATCH) {
      const action = step(++batches);
      if (action === 'fail') return Promise.reject(new Error('D1_ERROR: the batch stopped'));
      if (action === 'stop') { reached(); return new Promise(() => {}); }
    }
    return store.batch(statements);
  }) as RelationalStore['batch'] };
  const env = serverEnvFromBunConfig({ sqlite, blobDir: fs.mkdtempSync(path.join(os.tmpdir(), 'myco-maintenance-blobs-')) });
  const port = d1StoreMaintenance(db);
  return { file, stopped, env: { ...env, db, storeMaintenance: port } as ServerEnv, port };
}

it('a hosted check whose process stops at a batch boundary leaves its finding and coverage on the reopened store', async () => {
  const { file, stopped, env, port } = damagedVolume((batch) => batch === 2 ? 'stop' : 'send');
  const t0 = Date.now();
  void runMaintenance(env, 'integrity', 'owner', t0);
  await stopped;
  const reopened = new Database(file);
  const store = sqliteRelationalStore(reopened);
  const held = await latestOutcome({ db: store }, 'integrity');
  expect(held).toMatchObject({ state: 'running', findingsOmitted: 0, progress: { completedTables: QUICK_CHECK_BATCH, remainingBatches: expect.any(Number) } });
  expect(held!.findings).toHaveLength(1);
  expect(held!.findings[0]).toContain('aaa_damage');
  const [status] = (await maintenanceStatus({ ...env, db: store, storeMaintenance: port }, held!.claimExpiresAt! + 1)).filter((one) => one.check === 'integrity');
  expect(status).toMatchObject({ running: false, latest: { state: 'running', findings: [expect.stringContaining('aaa_damage')] } });
  reopened.close();
});

it('a hosted check that fails part-way records its real findings and coverage under the named class, and is never healthy', async () => {
  const { env } = damagedVolume((batch) => batch === 2 ? 'fail' : 'send');
  const answer = await runMaintenance(env, 'integrity', 'owner', HOUR);
  expect(answer).toMatchObject({ outcome: 'ran', recorded: true, record: { state: 'failed', errorClass: expect.any(String), findings: [expect.stringContaining('aaa_damage')], progress: { completedTables: QUICK_CHECK_BATCH } } });
});

it('a walk holds no more findings than an outcome keeps at any checkpoint, and counts the rest', async () => {
  const { fixture, port } = hostedPort();
  fixture.sqlite.exec(`CREATE TABLE aaa_damage (n INTEGER CHECK(n > 0)); PRAGMA ignore_check_constraints = ON; WITH RECURSIVE c(x) AS (SELECT -1 UNION ALL SELECT x - 1 FROM c LIMIT 30) INSERT INTO aaa_damage SELECT x FROM c; PRAGMA ignore_check_constraints = OFF`);
  const sizes: number[] = [];
  const omitted: number[] = [];
  const result = await port.run('integrity', async (_coverage, found) => { sizes.push(found.findings.length); omitted.push(found.findingsOmitted); });
  expect(Math.max(...sizes)).toBe(MAX_FINDINGS);
  expect(omitted.at(-1)).toBe(10);
  expect(result).toMatchObject({ findingsOmitted: 10 });
  expect(result.findings).toHaveLength(MAX_FINDINGS);
  fixture.sqlite.close();
});

it('a finding stays readable beside the run that checks it again, through its checkpoints, and goes when the run finishes', async () => {
  const { db } = sqliteEnv().serverEnv;
  const outcome = (runId: string, state: 'running' | 'findings' | 'healthy', startedAt: number) => ({ runId, check: 'integrity' as const, trigger: 'owner' as const, state, startedAt,
    claimExpiresAt: null, holder: null, finishedAt: state === 'running' ? null : startedAt + 1, errorClass: null, findings: state === 'findings' ? ['A stored record is missing.'] : [],
    findingsOmitted: 0, measurements: [], powerState: null });
  const stored = async () => JSON.parse((await maintenanceOutcomeText(db, 'integrity'))!) as { runId: string; state: string; previous?: { runId: string; state: string } | null };
  const gate = { bounded: false, claimedAt: 10, notBefore: null };
  expect(await claimMaintenanceOutcome(db, outcome('first', 'running', 1), gate)).toBe(true);
  expect(await completeMaintenanceOutcome(db, outcome('first', 'findings', 1))).toBe(true);
  expect(await claimMaintenanceOutcome(db, outcome('second', 'running', 20), gate)).toBe(true);
  expect(await stored()).toMatchObject({ runId: 'second', state: 'running', previous: { runId: 'first', state: 'findings' } });
  await recordMaintenanceProgress(db, { ...outcome('second', 'running', 20), progress: { completedTables: 1, totalTables: 3, completedStatements: 1, totalStatements: 3, remainingBatches: 2 } }, 21);
  expect(await stored()).toMatchObject({ runId: 'second', previous: { runId: 'first', state: 'findings' } });
  // A run that replaces one left running hands on the finding that run had not settled.
  expect(await claimMaintenanceOutcome(db, outcome('third', 'running', 30), gate)).toBe(true);
  expect(await stored()).toMatchObject({ runId: 'third', previous: { runId: 'first', state: 'findings' } });
  expect(await completeMaintenanceOutcome(db, outcome('third', 'healthy', 30))).toBe(true);
  expect((await stored()).previous).toBeUndefined();
});

it('a claim lands once inside its bound and again once the bound has passed', async () => {
  const { env } = coreEnv(releasedPort(D1_LIKE));
  const t0 = 1_000 * HOUR;
  const first = await runMaintenance(env, 'optimize', 'owner', t0, { clock: () => t0 });
  expect(first).toMatchObject({ outcome: 'ran', recorded: true });
  const { env: racing, setRecord } = coreEnv(releasedPort(D1_LIKE));
  setRecord('optimize', { runId: 'held', startedAt: t0, claimExpiresAt: t0 + 10 });
  expect(await runMaintenance(racing, 'optimize', 'owner', t0 + 5, { clock: () => t0 + 5 })).toMatchObject({ outcome: 'refused', refusal: 'already_running' });
  expect(await latestOutcome(racing, 'optimize')).toMatchObject({ runId: 'held' });
  expect(await runMaintenance(racing, 'optimize', 'owner', t0 + 10, { clock: () => t0 + 10 })).toMatchObject({ outcome: 'ran', recorded: true });
});
