/**
 * How full the database is: the size and limit are the ones measured in the read, growth comes from recorded days, the
 * estimate counts what tables hold and not the gaps deletion left, and Needs you says so from thirty days before the
 * limit's date.
 */
import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { prepareRecoveredTenant } from '@myco-server-worker/core/recovered-tenant.js';
import { recordStorageDay } from '@myco-server-worker/core/storage-day.js';
import { readStorage } from '@myco-server-worker/core/storage-report.js';
import type { StoreMeasurement } from '@myco-server-worker/core/store-maintenance.js';
import { effectiveSettings } from '@myco-server-worker/core/settings-policies.js';
import { setupSteps } from '@myco-server-worker/core/setup.js';
import { readSetupProgress } from '@myco-server-worker/db/identity/setup.js';
import type { StorageUnknown } from '@goondocks/myco-shared/vocabulary';
import { sqliteEnv } from './helpers/fixtures.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 30, 12);
const MB = 1_000_000;
const known = (value: number) => ({ state: 'known' as const, value });
const unknown = (reason: StorageUnknown) => ({ state: 'unknown' as const, reason });

/** A server whose database a plan limits, or its disk; `reports` is what its store measures at each read. */
function server(size: number, limitedBy: 'plan' | 'disk' = 'plan', room?: number) {
  const { sqlite, serverEnv } = sqliteEnv();
  const reports: { size: number; room: number | undefined } = { size, room };
  const measured = (name: 'size' | 'size_limit', value: number): StoreMeasurement => ({ name, state: 'measured', value, unit: 'bytes' });
  const env = { ...serverEnv, storeMaintenance: {
    support: { optimize: { supported: false, reason: '' }, integrity: { supported: false, reason: '' } }, exclusivity: { kind: 'serving-owner', holder: 'h' }, limitedBy,
    measure: async () => [measured('size', reports.size), ...(reports.room === undefined ? [] : [measured('size_limit', reports.room)])],
    run: async () => ({ findings: [], measurements: [] }),
  } } as ServerEnv;
  const day = (ago: number, bytes: number) => sqlite.run('INSERT INTO store_size_days (day, measured_at, size_bytes) VALUES (?, ?, ?)',
    [new Date(NOW - ago * DAY).toISOString().slice(0, 10), NOW - ago * DAY, bytes]);
  const plan = (value: string) => sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('storage.plan', ?, 0, 't')`, [JSON.stringify(value)]);
  const notices = async (at = NOW) => (await readAttention(env, at)).items.filter((item) => item.kind === 'storage_filling');
  return { sqlite, env, reports, day, plan, notices };
}

/** Captured events of one Project, enough to weigh in an estimate. */
function capture(sqlite: ReturnType<typeof server>['sqlite']): void {
  sqlite.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 800)
    INSERT INTO event_refs (project_id, event_id, session_id, kind) SELECT 'proj_1', printf('%064d', i), printf('%036d', i), 'prompt' FROM n`);
}

const captured = (space: Awaited<ReturnType<typeof readStorage>>['space']) => space.state === 'known' ? space.kinds.find(({ kind }) => kind === 'capture') : undefined;

/** Every wake a day's estimate takes; `more` is what each asked for. */
async function estimate(env: ServerEnv, now: number): Promise<number> {
  for (let wakes = 1; wakes < 200; wakes += 1) if (!(await recordStorageDay(env, now)).more) return wakes;
  throw new Error('the estimate never finished');
}

it('dates the limit from the size now at the recorded growth, and says it is reached only when the size is there', async () => {
  const s = server(380 * MB);
  for (let ago = 10; ago >= 0; ago--) s.day(ago, (380 - 4 * ago) * MB);
  expect(await readStorage(s.env, NOW)).toMatchObject({ limit: unknown('plan_not_stated'), reachesLimit: unknown('plan_not_stated'), growth: { bytesPerDay: known(4 * MB) } });
  expect(await s.notices()).toEqual([]);
  s.plan('free');
  expect(await readStorage(s.env, NOW)).toMatchObject({ limit: known(500 * MB), reachesLimit: { state: 'estimated', at: NOW + 30 * DAY },
    dailyRows: { read: { limit: known(5 * MB), used: unknown('usage_not_readable') }, written: { limit: known(100_000) } } });
  const filling = { kind: 'storage_filling' as const, tone: 'warn' as const, limitBytes: 500 * MB };
  expect(await s.notices()).toEqual([{ ...filling, sizeBytes: 380 * MB, reachesAt: NOW + 30 * DAY }]);
  s.reports.size = 376 * MB;
  expect(await s.notices()).toEqual([]);
  // A burst since the last recorded day, and then no growth: the date stays ahead of each read.
  s.reports.size = 496 * MB;
  expect(await s.notices(NOW + 2 * DAY)).toEqual([{ ...filling, sizeBytes: 496 * MB, reachesAt: NOW + 3 * DAY }]);
  // A store at its limit stops at its last whole page, short of the limit itself.
  s.reports.size = 500 * MB - 2048;
  expect((await readStorage(s.env, NOW)).reachesLimit).toEqual({ state: 'reached' });
  expect(await s.notices()).toEqual([{ ...filling, tone: 'bad', sizeBytes: 500 * MB - 2048, reachesAt: null }]);
  s.plan('paid');
  const paid = await readStorage(s.env, NOW);
  expect(paid.limit).toEqual(known(10_000 * MB));
  expect(paid).not.toHaveProperty('dailyRows');
});

it('takes a database larger than the free plan allows to be on the paid one when nobody stated a plan', async () => {
  // A little over 500 MB may still be Free, whose limit may be counted in MiB.
  expect(await readStorage(server(510 * MB).env, NOW)).toMatchObject({ plan: null });
  const s = server(3_000 * MB);
  expect(await readStorage(s.env, NOW)).toMatchObject({ plan: 'paid', limit: known(10_000 * MB) });
  expect((await effectiveSettings(s.env)).get('storage.plan')).toMatchObject({ effective: 'paid' });
});

it('reads no rate from under a week of sizes, from a shrinking database, or across space given back', async () => {
  const s = server(300 * MB);
  s.plan('free');
  expect((await readStorage(s.env, NOW)).growth.bytesPerDay).toEqual(unknown('not_recorded_yet'));
  for (let ago = 20; ago >= 5; ago--) s.day(ago, (300 - ago) * MB);
  expect((await readStorage(s.env, NOW)).growth.bytesPerDay).toEqual(known(MB));
  s.reports.size = 100 * MB;
  expect((await readStorage(s.env, NOW)).growth).toEqual({ bytesPerDay: unknown('history_too_short'), since: NOW });
  for (let ago = 4; ago >= 0; ago--) s.day(ago, (104 - ago) * MB);
  expect((await readStorage(s.env, NOW)).growth).toEqual({ bytesPerDay: unknown('history_too_short'), since: NOW - 4 * DAY });
  s.sqlite.run('UPDATE store_size_days SET size_bytes = 120000000 - measured_at / 86400000 * 1000');
  expect((await readStorage(s.env, NOW))).toMatchObject({ growth: { bytesPerDay: known(-1000) }, reachesLimit: unknown('not_growing') });
});

it('takes a self-hosted limit from the disk as it is now, never from an earlier day', async () => {
  const s = server(50 * MB, 'disk', 900 * MB);
  expect((await readStorage(s.env, NOW)).limit).toEqual(known(900 * MB));
  s.day(0, 50 * MB);
  s.reports.room = 60 * MB;
  expect((await readStorage(s.env, NOW)).limit).toEqual(known(60 * MB));
  s.reports.room = undefined;
  expect((await readAttention(s.env, NOW)).storage).toMatchObject({ limit: unknown('disk_not_readable'), reachesLimit: unknown('disk_not_readable') });
});

it('records a day once with an estimate that counts rows and not the gaps between them', async () => {
  const s = server(50 * MB, 'disk', 900 * MB);
  s.sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_big', 'Big', 1), ('proj_small', 'Small', 1) ON CONFLICT DO NOTHING`);
  // The sample draws one id in each 16, so ranges that begin and end on one give the same counts whatever it draws.
  s.sqlite.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8000)
    INSERT INTO event_refs (project_id, event_id, session_id, kind)
    SELECT CASE WHEN i > 6992 THEN 'proj_small' ELSE 'proj_big' END, printf('%064d', i), printf('%036d', i), 'prompt' FROM n`);
  s.sqlite.run('DELETE FROM event_refs WHERE rowid BETWEEN 2001 AND 6000');
  expect(await estimate(s.env, NOW)).toBeGreaterThan(2);
  expect(await recordStorageDay(s.env, NOW + 1)).toEqual({ changed: 0, more: false });
  const { space, ...answer } = await readStorage(s.env, NOW);
  expect(answer).not.toHaveProperty('dailyRows');
  if (space.state !== 'known') throw new Error('nothing recorded');
  const { total } = s.sqlite.query(`SELECT SUM(length(project_id) + length(event_id) + length(session_id) + length(kind)) AS total FROM event_refs`).get() as { total: number };
  const capture = space.kinds.find(({ kind }) => kind === 'capture')!;
  expect(capture.bytes).toBeGreaterThan(total);
  expect(capture.bytes).toBeLessThan(total * 3);
  expect(capture.share).toBeCloseTo(capture.bytes / (50 * MB), 3);
  expect(space.projects.slice(0, 2).map(({ name }) => name)).toEqual(['Big', 'Small']);
  expect(space.projects[0]!.bytes / space.projects[1]!.bytes).toBeWithin(2.8, 3.1);

  // The next day's database is smaller than the estimate: no share of it is given.
  s.reports.size = 1000;
  await recordStorageDay(s.env, NOW + DAY);
  // The earlier estimate answers until the new one is whole.
  expect((await readStorage(s.env, NOW + DAY)).space).toEqual(space);
  await estimate(s.env, NOW + DAY);
  expect((await readStorage(s.env, NOW + DAY)).space).toMatchObject({ reliable: false, sizeBytes: 1000, uncounted: null, withoutProject: { share: null } });
});

it('says an estimate that failed did not finish, and finishes the same day without the table that keeps failing', async () => {
  const s = server(50 * MB), whole = server(50 * MB);
  for (const { sqlite } of [s, whole]) capture(sqlite);
  await estimate(whole.env, NOW);
  expect((await readStorage(s.env, NOW)).space).toEqual(unknown('not_recorded_yet'));
  await recordStorageDay(s.env, NOW);
  expect((await readStorage(s.env, NOW)).space).toEqual(unknown('not_recorded_yet'));
  // Any read of one table fails, whichever tables are read beside it.
  const failing = { ...s.env, db: { ...s.env.db, prepare: (sql: string) => {
    if (sql.includes('FROM "spores"')) throw new Error('interrupted');
    return s.env.db.prepare(sql);
  } } } as ServerEnv;
  let failed = false;
  for (let wakes = 0; ; wakes += 1) {
    if (wakes > 300) throw new Error('the estimate never finished');
    try { if (!(await recordStorageDay(failing, NOW + 1)).more) break; }
    catch { failed = true; expect((await readStorage(s.env, NOW + 1)).space).toEqual(unknown('sample_unfinished')); }
  }
  expect(failed).toBe(true);
  const [{ space, growth }, undisturbed] = [await readStorage(s.env, NOW + 1), (await readStorage(whole.env, NOW)).space];
  if (space.state !== 'known' || undisturbed.state !== 'known') throw new Error('nothing recorded');
  // What was counted before and after the failures is what a server whose estimate never failed says.
  expect(space.projects).toEqual(undisturbed.projects);
  expect(captured(space)).toEqual(captured(undisturbed));
  expect(space.kinds.find(({ kind }) => kind === 'knowledge')).toMatchObject({ partial: true });
  expect(space.measuredAt).toBe(NOW);
  expect(growth.since).toBe(NOW);
});

it('counts the tables as an update left them when it came in the middle of an estimate', async () => {
  const s = server(50 * MB);
  capture(s.sqlite);
  for (let wakes = 0; wakes < 20; wakes += 1) await recordStorageDay(s.env, NOW);
  // The update takes away what the estimate has already counted.
  s.sqlite.run('DELETE FROM event_refs');
  s.sqlite.run("UPDATE store_size_days SET sampling = json_set(sampling, '$.schema', json_extract(sampling, '$.schema') - 1)");
  await estimate(s.env, NOW);
  expect(captured((await readStorage(s.env, NOW)).space)).toMatchObject({ bytes: 0 });
});

it('publishes one estimate when two wakes finish it at once', async () => {
  const s = server(50 * MB);
  const wakes = await estimate(server(50 * MB).env, NOW);
  for (let wake = 1; wake < wakes; wake += 1) await recordStorageDay(s.env, NOW);
  const both = await Promise.all([recordStorageDay(s.env, NOW), recordStorageDay(s.env, NOW)]);
  expect(both.map(({ changed }) => changed).sort()).toEqual([0, 1]);
  expect((await readStorage(s.env, NOW)).space).toMatchObject({ state: 'known' });
  expect(await recordStorageDay(s.env, NOW)).toEqual({ changed: 0, more: false });
});

it('starts a recovered database on its own sizes, whichever way it was recovered', async () => {
  for (const mode of ['replacement', 'fork'] as const) {
    const s = server(380 * MB);
    s.plan('free');
    for (let ago = 10; ago >= 0; ago--) s.day(ago, (380 - 4 * ago) * MB);
    await prepareRecoveredTenant(s.env.db, mode, NOW);
    expect(await readStorage(s.env, NOW)).toMatchObject({ plan: 'free', growth: { bytesPerDay: unknown('not_recorded_yet') }, reachesLimit: unknown('not_recorded_yet'), space: unknown('not_recorded_yet') });
    expect(await recordStorageDay(s.env, NOW)).toEqual({ changed: 1, more: true });
  }
});

it('asks a self-hosted server for no plan', async () => {
  const s = server(MB, 'disk');
  const steps = setupSteps({ ...await readSetupProgress(s.env, { all: true }, { kind: 'unrestricted' }, NOW), ownerLinked: true }, true);
  expect(steps.map(({ id }) => id)).not.toContain('storage-plan');
});
