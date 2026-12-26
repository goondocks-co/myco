/** One row a day of the store's size, and on the newest one that has it, what held the space. */
import type { RelationalStore } from '../../core/adapters.js';
import { commit, first, read, rows, write } from '../index.js';

export interface SizeDay {
  day: string;
  measured_at: number;
  size_bytes: number;
  /** The sampled breakdown as JSON; null on every row but the newest one whose sample finished. */
  space: string | null;
  /** The part of the day's breakdown that is done, as JSON; null once it is whole. */
  sampling: string | null;
}

const held = read<[day: string], SizeDay>({ name: 'maintenance.sizeDay',
  sql: 'SELECT day, measured_at, size_bytes, space, sampling FROM store_size_days WHERE day = ?1' });
const between = read<[since: string, until: string], SizeDay>({ name: 'maintenance.sizeDaysBetween',
  sql: 'SELECT day, measured_at, size_bytes, space, sampling FROM store_size_days WHERE day >= ?1 AND day <= ?2 ORDER BY day' });
const insert = write<[day: string, at: number, size: number, sampling: string], { day: string }>({ name: 'maintenance.recordSizeDay',
  sql: 'INSERT INTO store_size_days (day, measured_at, size_bytes, sampling) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (day) DO NOTHING RETURNING day' });
/** Only the day before the newest can hold a part, since each new day drops it. */
const dropEarlierSampling = write<[day: string]>({ name: 'maintenance.dropEarlierSampling',
  sql: 'UPDATE store_size_days SET sampling = NULL WHERE day = (SELECT max(day) FROM store_size_days WHERE day < ?1) AND sampling IS NOT NULL' });
const keepSampling = write<[day: string, was: string | null, sampling: string]>({ name: 'maintenance.keepSizeDaySampling',
  sql: 'UPDATE store_size_days SET sampling = ?3 WHERE day = ?1 AND sampling IS ?2 AND space IS NULL' });
const keepSpace = write<[day: string, was: string | null, space: string], { day: string }>({ name: 'maintenance.recordSizeDaySpace',
  sql: 'UPDATE store_size_days SET space = ?3, sampling = NULL WHERE day = ?1 AND sampling IS ?2 AND space IS NULL RETURNING day' });
/** Once the day has its own. Seeks the partial index, which holds only the one earlier row that still has a breakdown. */
const dropEarlierSpace = write<[day: string]>({ name: 'maintenance.dropEarlierSpace',
  sql: `UPDATE store_size_days INDEXED BY idx_store_size_days_space SET space = NULL WHERE day < ?1 AND space IS NOT NULL
    AND EXISTS (SELECT 1 FROM store_size_days whole WHERE whole.day = ?1 AND whole.space IS NOT NULL)` });

export const sizeDay = (db: RelationalStore, day: string): Promise<SizeDay | null> => first(db, held.bind(day));

/** The recorded days from `since` to `until`, oldest first; a day past `until` was recorded by a clock since set back. */
export const sizeDaysBetween = (db: RelationalStore, since: string, until: string): Promise<SizeDay[]> => rows(db, between.bind(since, until));

/** Records the day's size once, with its breakdown still to sample; false when another wake already had. */
export async function recordSizeDay(db: RelationalStore, day: { day: string; at: number; size: number; sampling: string }): Promise<boolean> {
  const [recorded] = await commit(db, insert.bind(day.day, day.at, day.size, day.sampling), dropEarlierSampling.bind(day.day));
  return recorded.results.length > 0;
}

/** Keeps the part of the breakdown that is done, unless another wake has moved it on since `was` was read. */
export async function keepSizeDaySampling(db: RelationalStore, day: string, was: string | null, sampling: string): Promise<void> {
  await commit(db, keepSampling.bind(day, was, sampling));
}

/** Puts the whole breakdown on its day and takes it off the earlier one, which keeps its size; false when another wake has moved the day on since `was` was read. */
export async function recordSizeDaySpace(db: RelationalStore, day: string, was: string | null, space: string): Promise<boolean> {
  const [recorded] = await commit(db, keepSpace.bind(day, was, space), dropEarlierSpace.bind(day));
  return recorded.results.length > 0;
}
