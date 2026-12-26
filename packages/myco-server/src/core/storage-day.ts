/**
 * The daily record of the database's size and, sampled, what held the space.
 *
 * The first wake of a day records its size. Each wake after it samples a few more tables and keeps what it found on the
 * day's row, so no wake carries the whole of a large database and none repeats another's work. The tables of a step that
 * failed are tried again the same day one by one, and a table that keeps failing alone is left out, which marks its kind as
 * the least it holds. An update that changes the tables starts the day's sample again. The earlier estimate stays readable
 * until the new one is whole.
 */
import { STORAGE_PROJECTS_NAMED } from '@goondocks/myco-shared/storage-terms';
import { storageKind, type StorageKind } from '@goondocks/myco-shared/vocabulary';
import { keepSizeDaySampling, recordSizeDay, recordSizeDaySpace, sizeDay, type SizeDay } from '../db/maintenance/size-days.js';
import { INDEXED_KINDS, kindOfTable, SAMPLE_ROWS, sampleTables, tablesAfter, TABLES_PER_STEP, type SpaceSample, type SpaceShare } from '../db/maintenance/space-sample.js';
import { SERVER_SCHEMA_VERSION } from '../constants.js';
import type { ServerEnv } from './adapters.js';
import type { MeasurementName, StoreMeasurement } from './store-maintenance.js';

/** The times one table is tried by itself before the estimate goes on without it. */
const TABLE_ATTEMPTS = 3;

export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

export const measuredValue = (measurements: readonly StoreMeasurement[], name: MeasurementName): number | null => {
  const found = measurements.find((measurement) => measurement.name === name);
  return found?.state === 'measured' ? found.value : null;
};

/** What the sample found, as the day's row holds it: every byte count, with the shares and names worked out when it is read. */
export interface RecordedSpace {
  measuredAt: number;
  sampleRows: number;
  kinds: { kind: string; bytes: number; partial: boolean }[];
  projects: { projectId: string; bytes: number }[];
  otherProjects: { count: number; bytes: number };
  withoutProject: number;
}

/** The part of a day's sample that is done. */
interface Sampling extends SpaceSample {
  /** The schema whose tables it walks. */
  schema: number;
  /** The last table sampled, in name order. */
  after: string;
  /** The last table of a step that failed: up to it, a step takes one table. */
  singlyTo: string;
  /** The failures in a row of a step of one table. */
  failures: number;
  /** Whether the last step failed. */
  stopped: boolean;
}

const START: Sampling = { schema: SERVER_SCHEMA_VERSION, after: '', singlyTo: '', failures: 0, stopped: false, shares: [], partial: [...INDEXED_KINDS] };

const total = (rows: readonly { bytes: number }[]): number => rows.reduce((sum, { bytes }) => sum + bytes, 0);
export const largestFirst = <T extends { bytes: number }>(rows: T[]): T[] => rows.sort((a, b) => b.bytes - a.bytes);

/** One share for each kind and Project. */
function summed(shares: readonly SpaceShare[]): SpaceShare[] {
  const byKey = new Map<string, SpaceShare>();
  for (const share of shares) {
    const key = `${share.kind} ${share.projectId ?? ''}`;
    byKey.set(key, { ...share, bytes: share.bytes + (byKey.get(key)?.bytes ?? 0) });
  }
  return [...byKey.values()];
}

function recordedSpace({ shares, partial }: SpaceSample, measuredAt: number): RecordedSpace {
  const byProject = new Map<string, number>();
  for (const { projectId, bytes } of shares) if (projectId !== null) byProject.set(projectId, (byProject.get(projectId) ?? 0) + bytes);
  const projects = largestFirst([...byProject].map(([projectId, bytes]) => ({ projectId, bytes })));
  const others = projects.slice(STORAGE_PROJECTS_NAMED);
  return {
    measuredAt, sampleRows: SAMPLE_ROWS,
    kinds: storageKind.values.map((kind) => ({ kind, bytes: total(shares.filter((share) => share.kind === kind)), partial: partial.includes(kind) })),
    projects: projects.slice(0, STORAGE_PROJECTS_NAMED),
    otherProjects: { count: others.length, bytes: total(others) },
    withoutProject: total(shares.filter((share) => share.projectId === null)),
  };
}

const withPartial = (held: readonly StorageKind[], more: readonly StorageKind[]): StorageKind[] => [...new Set([...held, ...more])];

function afterFailure(held: Sampling, tables: readonly string[]): Sampling {
  if (tables.length > 1) return { ...held, singlyTo: tables.at(-1)!, failures: 0, stopped: true };
  const failures = held.failures + 1;
  if (failures < TABLE_ATTEMPTS) return { ...held, failures, stopped: true };
  return { ...held, after: tables[0]!, failures: 0, stopped: true, partial: withPartial(held.partial, tables.map(kindOfTable)) };
}

/**
 * The part of a day's sample that is done. This module is the only writer of the column. A day with neither was left by a
 * sample that failed as one piece. A part of another schema's tables counts some this one lacks and misses others, so the
 * day starts again.
 */
function samplingOf(day: SizeDay): Sampling {
  if (day.sampling === null) return { ...START, stopped: true };
  const held = JSON.parse(day.sampling) as Sampling;
  return held.schema === SERVER_SCHEMA_VERSION ? held : START;
}

/** Whether the newest day's sample failed, or was left unfinished when its day ended. */
export const samplingStopped = (newest: SizeDay, now: number): boolean =>
  newest.space === null && (newest.day !== dayOf(now) || samplingOf(newest).stopped);

async function sampleStep(env: ServerEnv, day: SizeDay): Promise<{ changed: number; more: boolean }> {
  const held = samplingOf(day);
  const tables = tablesAfter(held.after, held.after < held.singlyTo ? 1 : TABLES_PER_STEP);
  let found: SpaceSample;
  try {
    found = tables.length === 0 ? { shares: [], partial: [] } : await sampleTables(env.db, tables);
  } catch (error) {
    await keepSizeDaySampling(env.db, day.day, day.sampling, JSON.stringify(afterFailure(held, tables)));
    throw error;
  }
  const after = tables.at(-1) ?? held.after;
  const sample = { shares: summed([...held.shares, ...found.shares]), partial: withPartial(held.partial, found.partial) };
  if (tablesAfter(after, 1).length === 0) {
    const published = await recordSizeDaySpace(env.db, day.day, day.sampling, JSON.stringify(recordedSpace(sample, day.measured_at)));
    // Another wake moved the day on meanwhile, so its row says whether steps remain.
    return { changed: published ? 1 : 0, more: !published };
  }
  const next: Sampling = { ...sample, schema: held.schema, after, singlyTo: held.singlyTo, failures: 0, stopped: false };
  await keepSizeDaySampling(env.db, day.day, day.sampling, JSON.stringify(next));
  return { changed: 0, more: true };
}

/** Records today's size once, then one step of what held the space, and says whether steps remain. */
export async function recordStorageDay(env: ServerEnv, now: number): Promise<{ changed: number; more: boolean }> {
  const port = env.storeMaintenance;
  if (port === undefined) return { changed: 0, more: false };
  const day = dayOf(now);
  const held = await sizeDay(env.db, day);
  if (held !== null) return held.space === null ? sampleStep(env, held) : { changed: 0, more: false };
  const size = measuredValue(await port.measure(), 'size');
  // A store that reports no size has nothing to record; the read says so on every surface.
  const recorded = size !== null && await recordSizeDay(env.db, { day, at: now, size, sampling: JSON.stringify(START) });
  return { changed: recorded ? 1 : 0, more: recorded };
}
