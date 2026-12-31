/**
 * Store maintenance: the native port against a real volume, the claim and cadence every run goes through, and
 * the hosted target's named limit failures.
 *
 * The native checks run over a file on disk: the integrity check reads it from a thread of its own. What
 * they find is SQLite's own answer for a store this test damaged, never a stand-in.
 */
import { afterEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seededSqlite } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, PRINCIPAL, ownerCookie } from './helpers/owner.js';
import { sqliteStoreMaintenance, checkIntegrityOffThread } from '@myco-server-worker/platform/bun/store-maintenance.js';
import {
  latestOutcome, maintenanceDue, maintenanceStatus, runMaintenance,
  type Exclusivity, type MaintenanceCheck, type MaintenanceOutcome, type PortResult, type StoreMaintenancePort,
} from '@myco-server-worker/core/store-maintenance.js';
import type { SignalFacts } from '@goondocks/myco-shared/signals';
import { SIGNALS } from '@myco-server-worker/core/signals/registry.js';
import { outcomesOf } from '@myco-server-worker/core/signals/repairs.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { todayMarks } from '@myco-server-worker/db/meta/marks.js';
import { IntegrityWalkInterrupted } from '@myco-server-worker/db/maintenance/store-checks.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { createBunHandler } from '@myco-server-worker/entry/bun.js';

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
  return { env, sqlite: fixture.sqlite, setLeaf, setRecord, settle: fixture.deferred.settle };
}

const D1_LIKE: Exclusivity = { kind: 'platform-limit', statementLimitMs: 30_000, statements: { optimize: 1, integrity: 2 } };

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

it('says how a check a person approved went: under way, worked, found something, or stopped before its end', async () => {
  const { env, setRecord } = coreEnv(releasedPort(D1_LIKE)), now = 1_000 * HOUR;
  const wentAs = async (record: Partial<MaintenanceOutcome>) => {
    setRecord('integrity', { runId: 'check_1', startedAt: now - HOUR, ...record });
    return (await outcomesOf(env, [{ id: 'd1', choice: 'approve', ref: 'check:integrity/check_1', at: now - HOUR }], now)).get('d1');
  };
  expect([await wentAs({ state: 'running', claimExpiresAt: now + 1 }), await wentAs({ state: 'healthy' }), await wentAs({ state: 'findings' }), await wentAs({ state: 'running', claimExpiresAt: now - 1 })])
    .toEqual(['running', 'worked', 'failed', 'failed']);
});

it('finds the check and the update a decision started under the reference it was given before', async () => {
  const { env, sqlite } = coreEnv(releasedPort(D1_LIKE)), now = Date.now(), by = { env, scope: null, memberId: 'mem_machine_2', origin: 'https://s', now };
  sqlite.run("INSERT INTO server_operator(id,machine_id,member_id,bound_at,generation,fingerprint,serving_version,serving_release) VALUES(1,'machine_a','mem_a',0,'first','proof_a','v1','2.0.0')");
  sqlite.run(`INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,policy_revision,state,attempt,predecessor,accepted_at,result,reason,next_step)
    VALUES('u1',1,'2.0.1','stable',1,0,'settled','a1','v1',1,'failed','it stopped','Try again.')`);
  const { store_check, server_update } = SIGNALS, check = { check: 'optimize' } as SignalFacts['store_check'], update = {} as SignalFacts['server_update'];
  expect([await store_check.approve!.repair.run(by, check, 'd1'), await server_update.approve!.repair.run(by, update, 'd2')]).toEqual([null, null]);
  const started = [store_check.approve!.repair.ref!(check, 'd1'), server_update.approve!.repair.ref!(update, 'd2')];
  expect([...(await outcomesOf(env, started.map((ref) => ({ id: ref, choice: 'approve', ref, at: now - HOUR })), now)).values()]).toEqual(['worked', 'running']);
});

it('asks a person about a check that runs by itself only once it has stopped before its end three times in a row', async () => {
  const { env, setLeaf } = coreEnv(releasedPort());
  setLeaf('maintenance.auto_optimize', true);
  setLeaf('maintenance.auto_optimize_interval_hours', 24);
  let hours = 1_000;
  const ran = async (run: StoreMaintenancePort['run']) => {
    const now = (hours += 25) * HOUR, storeMaintenance = { ...releasedPort(), exclusivity: D1_LIKE, run };
    await runMaintenance({ ...env, storeMaintenance }, 'optimize', 'schedule', now, { clock: () => now });
    return (await readSignals({ ...env, storeMaintenance }, now)).items.find((item) => item.kind === 'store_check')?.standing;
  };
  const stops = async () => { throw new Error('stopped'); };
  const ends = async () => ({ findings: [], measurements: [] });
  expect([await ran(stops), await ran(stops), await ran(stops), await ran(ends), await ran(stops)]).toEqual(['repairing', 'repairing', 'needs_person', undefined, 'repairing']);
});

it('counts a check the server stopped with as one that did not end, both once its claim runs out and once the next begins', async () => {
  const { env, setLeaf } = coreEnv(releasedPort());
  setLeaf('maintenance.auto_optimize', true);
  setLeaf('maintenance.auto_optimize_interval_hours', 24);
  let now = 1_000 * HOUR;
  const told = async (at: number, storeMaintenance: StoreMaintenancePort) => {
    const item = (await readSignals({ ...env, storeMaintenance }, at)).items.find((each) => each.kind === 'store_check');
    return { unfinished: item?.unfinished, rerunning: item?.rerunning, standing: item?.standing };
  };
  const cutOff = async (): Promise<unknown[]> => {
    now += 25 * HOUR;
    const at = now, begun = Promise.withResolvers<void>();
    const storeMaintenance = { ...releasedPort(), exclusivity: D1_LIKE, run: () => { begun.resolve(); return new Promise<never>(() => {}); } };
    void runMaintenance({ ...env, storeMaintenance }, 'optimize', 'schedule', at, { clock: () => at });
    await begun.promise;
    return [await told(at, storeMaintenance), await told(at + HOUR, storeMaintenance)];
  };
  const ended = (unfinished: number, standing: string) => ({ unfinished, rerunning: false, standing });
  expect(await cutOff()).toEqual([{ unfinished: undefined, rerunning: undefined, standing: undefined }, ended(1, 'repairing')]);
  expect(await cutOff()).toEqual([{ ...ended(1, 'repairing'), rerunning: true }, ended(2, 'repairing')]);
  expect(await cutOff()).toEqual([{ ...ended(2, 'repairing'), rerunning: true }, ended(3, 'needs_person')]);
});

it('keeps asking about a problem a check found until one reaches its end without it, however often the next ones stop', async () => {
  const { env, setLeaf } = coreEnv(releasedPort());
  setLeaf('maintenance.auto_integrity_check', true);
  setLeaf('maintenance.auto_integrity_check_interval_hours', 24);
  let hours = 1_000;
  const ran = async (run: StoreMaintenancePort['run']) => {
    const now = (hours += 25) * HOUR, storeMaintenance = { ...pendingIntegrity().port, exclusivity: D1_LIKE, run };
    await runMaintenance({ ...env, storeMaintenance }, 'integrity', 'schedule', now, { clock: () => now });
    const status = (await maintenanceStatus({ ...env, storeMaintenance }, now)).find(({ check }) => check === 'integrity')!;
    return [(await readSignals({ ...env, storeMaintenance }, now)).items.find((item) => item.kind === 'store_check')?.standing, status.standing?.findings.length];
  };
  const finds = async () => ({ findings: ['row 1 missing from index a'], measurements: [] });
  const stops = async () => { throw new Error('stopped'); };
  const ends = async () => ({ findings: [], measurements: [] });
  // One that stops after it found another problem settles neither.
  const findsAndStops = async () => { throw new IntegrityWalkInterrupted({ findings: ['row 2 missing from index b'], findingsOmitted: 0 }, new Error('stopped')); };
  expect([await ran(finds), await ran(stops), await ran(findsAndStops), await ran(stops), await ran(ends)])
    .toEqual([['needs_person', 1], ['needs_person', 1], ['needs_person', 2], ['needs_person', 2], [undefined, 0]]);
});

it('asks a person about a problem a check found before it stopped, and tells an open page as the check starts and ends', async () => {
  const { env, setLeaf } = coreEnv(releasedPort());
  setLeaf('maintenance.auto_integrity_check', true);
  setLeaf('maintenance.auto_integrity_check_interval_hours', 24);
  const mark = async () => (await todayMarks(env.db, { kind: 'unrestricted' })).attention;
  const seen = [await mark()];
  const found = { findings: ['row 1 missing from index a'], findingsOmitted: 0 };
  const told = async (storeMaintenance: StoreMaintenancePort) => (await readSignals({ ...env, storeMaintenance }, 1_000 * HOUR)).items.filter((item) => item.kind === 'store_check');
  let underWay: unknown;
  const port = { ...pendingIntegrity().port, run: async (_check, progress) => {
    seen.push(await mark());
    await progress!({ completedTables: 1, totalTables: 2, completedStatements: 1, totalStatements: 2, remainingBatches: 1 }, found);
    underWay = await told({ ...pendingIntegrity().port, exclusivity: D1_LIKE });
    throw new IntegrityWalkInterrupted(found, new Error('stopped'));
  } } satisfies StoreMaintenancePort;
  await runMaintenance({ ...env, storeMaintenance: { ...port, exclusivity: D1_LIKE } }, 'integrity', 'schedule', 1_000 * HOUR, { clock: () => 1_000 * HOUR });
  seen.push(await mark());
  expect(new Set(seen).size).toBe(3);
  expect(underWay).toEqual([expect.objectContaining({ state: 'findings', rerunning: true, standing: 'needs_person' })]);
  expect(await told(port)).toEqual([expect.objectContaining({ state: 'findings', scheduled: true, standing: 'needs_person' })]);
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

it('an administrator who loses the role while their check runs keeps its result, and can start no other', async () => {
  const { handler, start, latest, record, settled } = await startedCheck();
  await handler.env.db.prepare(`UPDATE members SET role = 'member' WHERE id = ?`).bind(PRINCIPAL.id).run();
  const kept = await settled();
  expect(kept).toMatchObject({ runId: record.runId, state: 'findings', finishedAt: expect.any(Number), findings: ['row 1 missing from index a'] });
  expect((await start()).status).toBe(403);
  expect(await latest()).toEqual(kept);
  await handler.close();
});
