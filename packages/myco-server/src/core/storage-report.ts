/**
 * How full the database is: the one read behind Settings › Storage, Health and the `storage` operation of
 * `myco_cortex`, and the daily job that records what that read cannot work out while a page loads.
 *
 * The job records the day's size and what held the space, sampled. The read measures the size now and reads the rest
 * back, so every surface shows the same figures and says when they were worked out. The limit's date is worked out from
 * the size and limit just measured; the recorded days give only the rate. A figure this server has no source
 * for is unknown with its reason. Nothing here deletes, moves or refuses anything.
 */
import type { StorageAnswer, StorageFigure, StorageNotice, StorageSummary } from '@goondocks/myco-shared/storage-contract';
import {
  STORAGE_GROWTH_DAYS, STORAGE_GROWTH_MIN_DAYS, STORAGE_NOTICE_DAYS, STORAGE_PLAN_LIMITS, STORAGE_PROJECTS_NAMED,
} from '@goondocks/myco-shared/storage-terms';
import { storageKind, storagePlan, storageUnknown, type StorageKind, type StoragePlan, type StorageUnknown } from '@goondocks/myco-shared/vocabulary';
import { recordSizeDay, recordSizeDaySpace, sizeDayRecorded, sizeDaysBetween, type SizeDay } from '../db/maintenance/size-days.js';
import { SAMPLE_ROWS, sampleSpace, type SpaceSample } from '../db/maintenance/space-sample.js';
import { projectNames } from '../db/storage/project-names.js';
import { MAX_BODY_BYTES } from '../ingest/body.js';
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

export const measuredValue = (measurements: readonly StoreMeasurement[], name: MeasurementName): number | null => {
  const found = measurements.find((measurement) => measurement.name === name);
  return found?.state === 'measured' ? found.value : null;
};

/** What the sample found, as the day's row holds it: every byte count, with the shares and names worked out when it is read. */
interface RecordedSpace {
  measuredAt: number;
  sampleRows: number;
  kinds: { kind: string; bytes: number; partial: boolean }[];
  projects: { projectId: string; bytes: number }[];
  otherProjects: { count: number; bytes: number };
  withoutProject: number;
}

const total = (rows: readonly { bytes: number }[]): number => rows.reduce((sum, { bytes }) => sum + bytes, 0);
const largestFirst = <T extends { bytes: number }>(rows: T[]): T[] => rows.sort((a, b) => b.bytes - a.bytes);

function recordedSpace({ shares, partial }: SpaceSample, measuredAt: number): RecordedSpace {
  const byProject = new Map<string, number>();
  for (const { projectId, bytes } of shares) if (projectId !== null) byProject.set(projectId, (byProject.get(projectId) ?? 0) + bytes);
  const projects = largestFirst([...byProject].map(([projectId, bytes]) => ({ projectId, bytes })));
  const others = projects.slice(STORAGE_PROJECTS_NAMED);
  return {
    measuredAt, sampleRows: SAMPLE_ROWS,
    kinds: storageKind.values.map((kind) => ({ kind, bytes: total(shares.filter((share) => share.kind === kind)), partial: partial.has(kind) })),
    projects: projects.slice(0, STORAGE_PROJECTS_NAMED),
    otherProjects: { count: others.length, bytes: total(others) },
    withoutProject: total(shares.filter((share) => share.projectId === null)),
  };
}

/**
 * Records today's size once, then what held the space. Answers 1 for the wake that did it. A sample that fails leaves
 * the size on its day, which the read tells apart from a day with no record; the next day samples again.
 */
export async function recordStorageDay(env: ServerEnv, now: number): Promise<number> {
  const port = env.storeMaintenance;
  const day = dayOf(now);
  if (port === undefined || await sizeDayRecorded(env.db, day)) return 0;
  const size = measuredValue(await port.measure(), 'size');
  // A store that reports no size has nothing to record; the read says so on every surface.
  if (size === null || !(await recordSizeDay(env.db, day, now, size))) return 0;
  await recordSizeDaySpace(env.db, day, JSON.stringify(recordedSpace(await sampleSpace(env.db), now)));
  return 1;
}

const fellFrom = (earlier: number, later: number): boolean => later < earlier * (1 - FRESH_START_FALL);

/** The days growth is read over: the last ones recorded, from after any large fall in size. */
function growthDays(days: readonly SizeDay[]): readonly SizeDay[] {
  let start = 0;
  for (let i = 1; i < days.length; i++) if (fellFrom(days[i - 1]!.size_bytes, days[i]!.size_bytes)) start = i;
  return days.slice(start);
}

/** The recorded rate. A large fall since the last recorded day ends that history as one between two days does. */
function growthOf(days: readonly SizeDay[], size: StorageFigure, now: number): StorageAnswer['growth'] {
  const window = growthDays(days);
  const [first, last] = [window[0], window.at(-1)];
  if (first === undefined || last === undefined) return { bytesPerDay: unknown('not_recorded_yet'), since: null };
  if (size.state === 'known' && fellFrom(last.size_bytes, size.value)) return { bytesPerDay: unknown('history_too_short'), since: now };
  const elapsed = (last.measured_at - first.measured_at) / DAY_MS;
  if (elapsed < STORAGE_GROWTH_MIN_DAYS) return { bytesPerDay: unknown('history_too_short'), since: first.measured_at };
  return { bytesPerDay: known(Math.round((last.size_bytes - first.size_bytes) / elapsed)), since: first.measured_at };
}

/**
 * Whether the size just measured is at its limit, or when it would be from now at the recorded rate. It is there once
 * the largest event no longer fits: a store refuses the write that would pass its limit, so its size stops short of it.
 */
function reachesLimitOf(size: StorageFigure, limit: StorageFigure, bytesPerDay: StorageFigure, now: number): StorageAnswer['reachesLimit'] {
  if (limit.state === 'unknown') return limit;
  if (size.state === 'unknown') return size;
  if (size.value + MAX_BODY_BYTES > limit.value) return { state: 'reached' };
  if (bytesPerDay.state === 'unknown') return bytesPerDay;
  if (bytesPerDay.value <= 0) return unknown('not_growing');
  const away = (limit.value - size.value) / bytesPerDay.value * DAY_MS;
  return away > FORESEEABLE_MS ? unknown('years_away') : { state: 'estimated', at: now + Math.ceil(away) };
}

async function spaceOf(env: ServerEnv, days: readonly SizeDay[], now: number): Promise<StorageAnswer['space']> {
  const newest = days.at(-1);
  if (newest === undefined) return unknown('not_recorded_yet');
  // Every wake of a recorded day leaves it alone, so the next sample is the next day's.
  const retry = newest.space === null ? { retryAt: Math.max(now, Date.parse(newest.day) + DAY_MS) } : {};
  const sampled = days.filter((day) => day.space !== null).at(-1);
  if (sampled === undefined) return { ...unknown('sample_unfinished'), ...retry };
  // This module is the only writer of the column.
  const held = JSON.parse(sampled.space!) as RecordedSpace;
  const sizeBytes = sampled.size_bytes;
  const countedBytes = total(held.kinds);
  const reliable = countedBytes <= sizeBytes;
  const part = (bytes: number) => ({ bytes, share: reliable && sizeBytes > 0 ? Math.round(bytes / sizeBytes * 10_000) / 10_000 : null });
  const kinds = new Map<StorageKind, { bytes: number; partial: boolean }>();
  for (const { kind: named, bytes, partial } of held.kinds) {
    // A kind this version does not name keeps its bytes, under Other.
    const kind = storageKind.has(named) ? named : storageKind.key.other;
    const earlier = kinds.get(kind);
    kinds.set(kind, { bytes: bytes + (earlier?.bytes ?? 0), partial: partial || earlier?.partial === true });
  }
  const names = await projectNames(env.db, held.projects.map(({ projectId }) => projectId));
  return {
    state: 'known', estimate: true, measuredAt: held.measuredAt, sizeBytes, countedBytes, reliable, sampleRows: held.sampleRows,
    kinds: largestFirst([...kinds].map(([kind, { bytes, partial }]) => ({ kind, ...part(bytes), partial }))),
    projects: held.projects.map(({ projectId, bytes }) => ({ projectId, name: names.get(projectId) ?? null, ...part(bytes) })),
    otherProjects: { count: held.otherProjects.count, ...part(held.otherProjects.bytes) },
    withoutProject: part(held.withoutProject),
    uncounted: reliable ? part(sizeBytes - countedBytes) : null,
    ...retry,
  };
}

/** The plan the administrator stated, or null while none that this server knows is stored. */
async function statedStoragePlan(env: Pick<ServerEnv, 'db'>): Promise<StoragePlan | null> {
  const held = (await storedSettings(env.db, [STORAGE_PLAN_SETTING])).get(STORAGE_PLAN_SETTING);
  return held !== undefined && held.violation === null && storagePlan.has(held.value) ? held.value : null;
}

/** Free's limit is given as "500 MB", which may mean as many MiB: only a size past both says the plan. */
const MIB_OVER_MB = 1.048576;

/** The plan a database is on: the one stated, else Paid for one larger than Free allows; null while its size leaves both open. */
const planFor = (stated: StoragePlan | null, size: number | null): StoragePlan | null =>
  stated ?? (size !== null && size > STORAGE_PLAN_LIMITS.free.databaseBytes * MIB_OVER_MB ? storagePlan.key.paid : null);

/** The plan this server's database is on, as far as anything says, and whether it was stated; the database is measured only where it was not. */
export async function knownStoragePlan(env: Pick<ServerEnv, 'db' | 'storeMaintenance'>): Promise<{ plan: StoragePlan | null; stated: boolean }> {
  const stated = await statedStoragePlan(env);
  if (stated !== null) return { plan: stated, stated: true };
  return { plan: planFor(null, measuredValue(await env.storeMaintenance?.measure() ?? [], 'size')), stated: false };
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
  const [measurements, days, stated] = await Promise.all([
    port?.measure() ?? [], sizeDaysBetween(env.db, dayOf(now - STORAGE_GROWTH_DAYS * DAY_MS), dayOf(now)), limitedBy === 'plan' ? statedStoragePlan(env) : null,
  ]);
  const measured = (name: MeasurementName, otherwise: StorageUnknown): StorageFigure => {
    const value = measuredValue(measurements, name);
    return value === null ? unknown(otherwise) : known(value);
  };
  const size = measured('size', 'size_not_reported');
  const plan = limitedBy === 'plan' ? planFor(stated, measuredValue(measurements, 'size')) : null;
  const reusable = measuredValue(measurements, 'reclaimable');
  const limit = limitedBy === 'disk' ? measured('size_limit', 'disk_not_readable')
    : plan === null ? unknown('plan_not_stated') : known(STORAGE_PLAN_LIMITS[plan].databaseBytes);
  const growth = growthOf(days, size, now);
  const dailyRows = limitedBy === 'plan' ? dailyRowsOf(plan) : null;
  return {
    asOf: now, size, ...(reusable === null ? {} : { reusable: known(reusable) }), limitedBy, plan, limit, growth,
    reachesLimit: reachesLimitOf(size, limit, growth.bytesPerDay, now),
    ...(dailyRows === null ? {} : { dailyRows }),
    space: await spaceOf(env, days, now),
  };
}

export const storageSummary = ({ size, limitedBy, limit, reachesLimit }: StorageAnswer): StorageSummary => ({ size, limitedBy, limit, reachesLimit });

/** The limit once it is reached or its date is inside the notice; null while there is nothing to say. */
export function storageNotice({ size, limit, reachesLimit }: StorageSummary, now: number): StorageNotice | null {
  if (size.state === 'unknown' || limit.state === 'unknown' || reachesLimit.state === 'unknown') return null;
  if (reachesLimit.state === 'estimated' && reachesLimit.at > now + STORAGE_NOTICE_DAYS * DAY_MS) return null;
  return { sizeBytes: size.value, limitBytes: limit.value, reachesAt: reachesLimit.state === 'reached' ? null : reachesLimit.at };
}
