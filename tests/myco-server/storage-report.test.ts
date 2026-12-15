/**
 * How full the database is: growth and the date its limit is reached come from recorded days, the estimate counts what
 * tables hold and not the gaps deletion left, and Needs you says so from thirty days before that date.
 */
import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { readStorage, recordStorageDay } from '@myco-server-worker/core/storage-report.js';
import type { StoreMeasurement } from '@myco-server-worker/core/store-maintenance.js';
import { setupSteps } from '@myco-server-worker/api/setup.js';
import { readSetupProgress } from '@myco-server-worker/db/identity/setup.js';
import type { StorageUnknown } from '@goondocks/myco-shared/vocabulary';
import { sqliteEnv } from './helpers/fixtures.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 30, 12);
const MB = 1_000_000;
const known = (value: number) => ({ state: 'known' as const, value });
const unknown = (reason: StorageUnknown) => ({ state: 'unknown' as const, reason });

/** A server whose database a plan limits, or its disk, with the size its store reports. */
function server(size: number, limitedBy: 'plan' | 'disk' = 'plan', limit?: number) {
  const { sqlite, serverEnv } = sqliteEnv();
  const measured = (name: 'size' | 'size_limit', value: number): StoreMeasurement => ({ name, state: 'measured', value, unit: 'bytes' });
  const env = { ...serverEnv, storeMaintenance: {
    support: { optimize: { supported: false, reason: '' }, integrity: { supported: false, reason: '' } }, exclusivity: { kind: 'serving-owner', holder: 'h' }, limitedBy,
    measure: async () => [measured('size', size), ...(limit === undefined ? [] : [measured('size_limit', limit)])],
    run: async () => ({ findings: [], measurements: [] }),
  } } as ServerEnv;
  const day = (ago: number, bytes: number) => sqlite.run('INSERT INTO store_size_days (day, measured_at, size_bytes) VALUES (?, ?, ?)',
    [new Date(NOW - ago * DAY).toISOString().slice(0, 10), NOW - ago * DAY, bytes]);
  const plan = (value: string) => sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('storage.plan', ?, 0, 't')`, [JSON.stringify(value)]);
  const notices = async () => (await readAttention(env, NOW)).items.filter((item) => item.kind === 'storage_filling');
  return { sqlite, env, day, plan, notices };
}

it('tells the date the stated plan\'s limit is reached, and Needs you from thirty days before', async () => {
  const s = server(380 * MB);
  for (let ago = 10; ago >= 0; ago--) s.day(ago, (380 - 4 * ago) * MB);
  expect(await readStorage(s.env, NOW)).toMatchObject({ limit: unknown('plan_not_stated'), limitReachedAt: unknown('plan_not_stated'), growth: { bytesPerDay: known(4 * MB) } });
  expect(await s.notices()).toEqual([]);
  s.plan('free');
  expect(await readStorage(s.env, NOW)).toMatchObject({ limit: known(500 * MB), limitReachedAt: known(NOW + 30 * DAY),
    dailyRows: { read: { limit: known(5 * MB), used: unknown('usage_not_readable') }, written: { limit: known(100_000) } } });
  expect(await s.notices()).toEqual([{ kind: 'storage_filling', tone: 'warn', sizeBytes: 380 * MB, limitBytes: 500 * MB, reachedAt: NOW + 30 * DAY, reached: false }]);
  s.sqlite.run('UPDATE store_size_days SET size_bytes = size_bytes - 5000000');
  expect(await s.notices()).toEqual([]);
  s.plan('paid');
  const paid = await readStorage(s.env, NOW);
  expect(paid.limit).toEqual(known(10_000 * MB));
  expect(paid).not.toHaveProperty('dailyRows');
});

it('reads no rate from under a week of sizes, from a shrinking database, or across space given back', async () => {
  const s = server(100 * MB);
  s.plan('free');
  expect((await readStorage(s.env, NOW)).growth.bytesPerDay).toEqual(unknown('not_recorded_yet'));
  for (let ago = 20; ago >= 5; ago--) s.day(ago, (300 - ago) * MB);
  expect((await readStorage(s.env, NOW)).growth.bytesPerDay).toEqual(known(MB));
  for (let ago = 4; ago >= 0; ago--) s.day(ago, (104 - ago) * MB);
  expect((await readStorage(s.env, NOW)).growth).toEqual({ bytesPerDay: unknown('history_too_short'), since: NOW - 4 * DAY });
  s.sqlite.run('UPDATE store_size_days SET size_bytes = 100000000');
  expect((await readStorage(s.env, NOW)).limitReachedAt).toEqual(unknown('not_growing'));
});

it('records a day once with an estimate that counts rows and not the gaps between them', async () => {
  const s = server(50 * MB, 'disk', 900 * MB);
  s.sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_big', 'Big', 1), ('proj_small', 'Small', 1) ON CONFLICT DO NOTHING`);
  s.sqlite.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8000)
    INSERT INTO event_refs (project_id, event_id, session_id, kind)
    SELECT CASE WHEN i % 4 = 0 THEN 'proj_small' ELSE 'proj_big' END, printf('%064d', i), printf('%036d', i), 'prompt' FROM n`);
  s.sqlite.run('DELETE FROM event_refs WHERE rowid BETWEEN 2001 AND 6000');
  expect(await recordStorageDay(s.env, NOW)).toBe(1);
  expect(await recordStorageDay(s.env, NOW + 1)).toBe(0);
  const { space, limit, ...answer } = await readStorage(s.env, NOW);
  expect(answer).not.toHaveProperty('dailyRows');
  expect(limit).toEqual(known(900 * MB));
  if (space.state !== 'known') throw new Error('nothing recorded');
  const { total } = s.sqlite.query(`SELECT SUM(length(project_id) + length(event_id) + length(session_id) + length(kind)) AS total FROM event_refs`).get() as { total: number };
  const capture = space.kinds.find(({ kind }) => kind === 'capture')!.bytes;
  expect(capture).toBeGreaterThan(total);
  expect(capture).toBeLessThan(total * 3);
  expect(space.projects.slice(0, 2).map(({ name }) => name)).toEqual(['Big', 'Small']);
  expect(space.projects[0]!.bytes / space.projects[1]!.bytes).toBeWithin(2.2, 4.2);
});

it('asks for the plan in setup only where a plan limits the database', async () => {
  const asked = async (s: ReturnType<typeof server>) => setupSteps({ ...await readSetupProgress(s.env, { all: true }, NOW), ownerLinked: true, viewerIsOwner: true }, true)
    .filter(({ id }) => id === 'storage-plan');
  const hosted = server(MB);
  expect(await asked(hosted)).toEqual([{ id: 'storage-plan', done: false }]);
  hosted.plan('paid');
  expect(await asked(hosted)).toEqual([{ id: 'storage-plan', done: true }]);
  expect(await asked(server(MB, 'disk'))).toEqual([]);
});
