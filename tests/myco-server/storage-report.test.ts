/**
 * How full the database is: the size and limit are the ones measured in the read, growth comes from recorded days, the
 * estimate counts what tables hold and not the gaps deletion left, and Needs you says so from thirty days before the
 * limit's date.
 */
import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { readStorage } from '@myco-server-worker/core/storage-report.js';
import type { StoreMeasurement } from '@myco-server-worker/core/store-maintenance.js';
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
