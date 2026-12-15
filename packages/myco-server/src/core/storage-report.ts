/**
 * How full the database is: the one read behind Settings › Storage, Health and the `storage` operation of
 * `myco_cortex`, and the daily job that records what that read cannot work out while a page loads.
 *
 * The job records the day's size and what held the space, sampled. The read measures the size now and reads the rest
 * back, so every surface shows the same figures and says when they were worked out. A figure this server has no source
 * for is unknown with its reason. Nothing here deletes, moves or refuses anything.
 */
import type { StorageAnswer, StorageFigure } from '@goondocks/myco-shared/storage-contract';
import {
  STORAGE_GROWTH_DAYS, STORAGE_GROWTH_MIN_DAYS, STORAGE_NOTICE_DAYS, STORAGE_PLAN_LIMITS, STORAGE_PROJECTS_NAMED,
} from '@goondocks/myco-shared/storage-terms';
import { storageKind, storagePlan, storageUnknown, type StoragePlan, type StorageUnknown } from '@goondocks/myco-shared/vocabulary';
import { latestSizeDay, recordSizeDay, recordSizeDaySpace, sizeDaysSince, type SizeDay } from '../db/maintenance/size-days.js';
import { SAMPLE_ROWS, sampleSpace, type SpaceShare } from '../db/maintenance/space-sample.js';
import { projectNames } from '../db/storage/project-names.js';
import type { ServerEnv } from './adapters.js';
import { storedSettings } from './settings.js';
import type { MeasurementName, StoreMeasurement } from './store-maintenance.js';

/** The hosted plan, as an administrator states it. */
export const STORAGE_PLAN_SETTING = 'storage.plan';
const DAY_MS = 86_400_000;
/** A fall this large is space given back or another database, so growth is counted from after it. */
const FRESH_START_FALL = 0.05;
/** A date further off than this says nothing a person can plan by. */
const FORESEEABLE_MS = 3_653 * DAY_MS;

const known = (value: number): StorageFigure => ({ state: 'known', value });
const unknown = (reason: StorageUnknown): { state: 'unknown'; reason: StorageUnknown } => ({ state: 'unknown', reason });
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

const measuredValue = (measurements: readonly StoreMeasurement[], name: MeasurementName): number | null => {
  const found = measurements.find((measurement) => measurement.name === name);
  return found?.state === 'measured' ? found.value : null;
};

/** What the sample found, as the day's row holds it: every share but the names, which are read when it is. */
interface RecordedSpace {
  measuredAt: number;
  kinds: { kind: string; bytes: number }[];
  projects: { projectId: string; bytes: number }[];
  otherProjects: { count: number; bytes: number };
  withoutProject: number;
  uncounted: number;
}

const total = (rows: readonly { bytes: number }[]): number => rows.reduce((sum, { bytes }) => sum + bytes, 0);
const largestFirst = <T extends { bytes: number }>(rows: T[]): T[] => rows.sort((a, b) => b.bytes - a.bytes);

function recordedSpace(shares: readonly SpaceShare[], size: number, measuredAt: number): RecordedSpace {
  const byProject = new Map<string, number>();
  for (const { projectId, bytes } of shares) if (projectId !== null) byProject.set(projectId, (byProject.get(projectId) ?? 0) + bytes);
  const projects = largestFirst([...byProject].map(([projectId, bytes]) => ({ projectId, bytes })));
  const others = projects.slice(STORAGE_PROJECTS_NAMED);
  return {
    measuredAt,
    kinds: largestFirst(storageKind.values.map((kind) => ({ kind, bytes: total(shares.filter((share) => share.kind === kind)) }))),
    projects: projects.slice(0, STORAGE_PROJECTS_NAMED),
    otherProjects: { count: others.length, bytes: total(others) },
    withoutProject: total(shares.filter((share) => share.projectId === null)),
    uncounted: Math.max(0, size - total(shares)),
  };
}

/** Records today's size once, then what held the space. Answers 1 for the wake that did it. */
export async function recordStorageDay(env: ServerEnv, now: number): Promise<number> {
  const port = env.storeMaintenance;
  const day = dayOf(now);
  if (port === undefined || await latestSizeDay(env.db) === day) return 0;
  const measurements = await port.measure();
  const size = measuredValue(measurements, 'size');
  // A store that reports no size has nothing to record; the read says so on every surface.
  if (size === null || !(await recordSizeDay(env.db, day, now, size, measuredValue(measurements, 'size_limit')))) return 0;
  await recordSizeDaySpace(env.db, day, JSON.stringify(recordedSpace(await sampleSpace(env.db), size, now)));
  return 1;
}

/** The days growth is read over: the last ones recorded, from after any large fall in size. */
function growthDays(days: readonly SizeDay[]): readonly SizeDay[] {
  let start = 0;
  for (let i = 1; i < days.length; i++) if (days[i]!.size_bytes < days[i - 1]!.size_bytes * (1 - FRESH_START_FALL)) start = i;
  return days.slice(start);
}

function growthOf(days: readonly SizeDay[]): { bytesPerDay: StorageFigure; since: number | null } {
  const window = growthDays(days);
  const [first, last] = [window[0], window.at(-1)];
  if (first === undefined || last === undefined) return { bytesPerDay: unknown('not_recorded_yet'), since: null };
  const elapsed = (last.measured_at - first.measured_at) / DAY_MS;
  // A day is recorded by its date, so a week of them can be some hours short of seven days.
  if (Math.round(elapsed) < STORAGE_GROWTH_MIN_DAYS) return { bytesPerDay: unknown('history_too_short'), since: first.measured_at };
  return { bytesPerDay: known(Math.round((last.size_bytes - first.size_bytes) / elapsed)), since: first.measured_at };
}

function reachedAt(size: StorageFigure, limit: StorageFigure, bytesPerDay: StorageFigure, last: SizeDay | undefined, now: number): StorageFigure {
  if (limit.state === 'unknown') return limit;
  if (size.state === 'unknown') return size;
  if (size.value >= limit.value) return known(last?.measured_at ?? now);
  if (bytesPerDay.state === 'unknown') return bytesPerDay;
  if (last === undefined) return unknown('not_recorded_yet');
  if (bytesPerDay.value <= 0) return unknown('not_growing');
  // From the last recorded size, so the date stands still between one day's record and the next.
  const away = Math.max(0, limit.value - last.size_bytes) / bytesPerDay.value * DAY_MS;
  return away > FORESEEABLE_MS ? unknown('years_away') : known(Math.round(last.measured_at + away));
}

async function spaceOf(env: ServerEnv, days: readonly SizeDay[]): Promise<StorageAnswer['space']> {
  const text = days.filter((day) => day.space !== null).at(-1)?.space ?? null;
  if (text === null) return unknown('not_recorded_yet');
  // This module is the only writer of the column.
  const { kinds, projects, ...held } = JSON.parse(text) as RecordedSpace;
  const names = await projectNames(env.db, projects.map(({ projectId }) => projectId));
  return { state: 'known', estimate: true, sampleRows: SAMPLE_ROWS, ...held,
    kinds: kinds.flatMap(({ kind, bytes }) => storageKind.has(kind) ? [{ kind, bytes }] : []),
    projects: projects.map(({ projectId, bytes }) => ({ projectId, name: names.get(projectId) ?? null, bytes })) };
}

/** The plan the administrator stated, or null while none that this server knows is stored. */
export async function statedStoragePlan(env: Pick<ServerEnv, 'db'>): Promise<StoragePlan | null> {
  const held = (await storedSettings(env.db, [STORAGE_PLAN_SETTING])).get(STORAGE_PLAN_SETTING);
  return held !== undefined && held.violation === null && storagePlan.has(held.value) ? held.value : null;
}

/** The plan's daily row limits; null where no daily limit applies. */
function dailyRowsOf(plan: StoragePlan | null): StorageAnswer['dailyRows'] | null {
  const limits = plan === null ? null : STORAGE_PLAN_LIMITS[plan].dailyRows;
  if (plan !== null && limits === null) return null;
  const used = unknown('usage_not_readable');
  const limit = (kind: 'read' | 'written') => limits === null ? unknown('plan_not_stated') : known(limits[kind]);
  return { read: { limit: limit('read'), used }, written: { limit: limit('written'), used } };
}

/** Every figure, from a statement that reads no table, at most a month of daily rows, one setting and the named Projects. */
export async function readStorage(env: ServerEnv, now: number): Promise<StorageAnswer> {
  const port = env.storeMaintenance;
  const limitedBy = port?.limitedBy ?? 'disk';
  const [measurements, days, plan] = await Promise.all([
    port?.measure() ?? [], sizeDaysSince(env.db, dayOf(now - STORAGE_GROWTH_DAYS * DAY_MS)), limitedBy === 'plan' ? statedStoragePlan(env) : null,
  ]);
  const last = days.at(-1);
  const bytes = measuredValue(measurements, 'size');
  const size = bytes === null ? unknown('size_not_reported') : known(bytes);
  const reusable = measuredValue(measurements, 'reclaimable');
  const limit = limitedBy === 'plan' ? plan === null ? unknown('plan_not_stated') : known(STORAGE_PLAN_LIMITS[plan].databaseBytes)
    : last === undefined ? unknown('not_recorded_yet') : last.limit_bytes === null ? unknown('disk_not_readable') : known(last.limit_bytes);
  const growth = growthOf(days);
  const dailyRows = limitedBy === 'plan' ? dailyRowsOf(plan) : null;
  return {
    asOf: now, size, ...(reusable === null ? {} : { reusable: known(reusable) }), limitedBy, plan, limit, growth,
    limitReachedAt: reachedAt(size, limit, growth.bytesPerDay, last, now),
    ...(dailyRows === null ? {} : { dailyRows }),
    space: await spaceOf(env, days),
  };
}

/** The limit's date once it is inside the notice, with whether it has come; null while there is nothing to say. */
export function storageNotice({ size, limit, limitReachedAt }: StorageAnswer, now: number): { sizeBytes: number; limitBytes: number; reachedAt: number; reached: boolean } | null {
  if (size.state === 'unknown' || limit.state === 'unknown' || limitReachedAt.state === 'unknown') return null;
  if (limitReachedAt.value > now + STORAGE_NOTICE_DAYS * DAY_MS) return null;
  return { sizeBytes: size.value, limitBytes: limit.value, reachedAt: limitReachedAt.value, reached: size.value >= limit.value };
}
