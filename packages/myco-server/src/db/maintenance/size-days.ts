/** One row a day of the store's size, and on the newest one that has it, what held the space. */
import type { RelationalStore } from '../../core/adapters.js';
import { commit, first, read, rows, write } from '../index.js';

export interface SizeDay {
  day: string;
  measured_at: number;
  size_bytes: number;
  /** The sampled breakdown as JSON; null on every row but the newest one whose sample finished. */
  space: string | null;
}

const held = read<[day: string], { day: string }>({ name: 'maintenance.sizeDay', sql: 'SELECT day FROM store_size_days WHERE day = ?1' });
const between = read<[since: string, until: string], SizeDay>({ name: 'maintenance.sizeDaysBetween',
  sql: 'SELECT day, measured_at, size_bytes, space FROM store_size_days WHERE day >= ?1 AND day <= ?2 ORDER BY day' });
const insert = write<[day: string, at: number, size: number], { day: string }>({ name: 'maintenance.recordSizeDay',
  sql: 'INSERT INTO store_size_days (day, measured_at, size_bytes) VALUES (?1, ?2, ?3) ON CONFLICT (day) DO NOTHING RETURNING day' });
const keepSpace = write<[day: string, space: string]>({ name: 'maintenance.recordSizeDaySpace',
  sql: 'UPDATE store_size_days SET space = ?2 WHERE day = ?1' });
/** Seeks the partial index, which holds only the one earlier row that still has a breakdown. */
const dropEarlierSpace = write<[day: string]>({ name: 'maintenance.dropEarlierSpace',
  sql: 'UPDATE store_size_days INDEXED BY idx_store_size_days_space SET space = NULL WHERE day < ?1 AND space IS NOT NULL' });

export async function sizeDayRecorded(db: RelationalStore, day: string): Promise<boolean> {
  return (await first(db, held.bind(day))) !== null;
}

/** The recorded days from `since` to `until`, oldest first; a day past `until` was recorded by a clock since set back. */
export const sizeDaysBetween = (db: RelationalStore, since: string, until: string): Promise<SizeDay[]> => rows(db, between.bind(since, until));

/** Records the day's size once; false when another wake already had. */
export async function recordSizeDay(db: RelationalStore, day: string, at: number, size: number): Promise<boolean> {
  return (await first(db, insert.bind(day, at, size))) !== null;
}

/** Puts the breakdown on its day and takes it off the earlier one, which keeps its size. */
export async function recordSizeDaySpace(db: RelationalStore, day: string, space: string): Promise<void> {
  await commit(db, keepSpace.bind(day, space), dropEarlierSpace.bind(day));
}
