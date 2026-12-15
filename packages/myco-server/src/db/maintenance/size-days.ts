/** One row a day of the store's size, and on the newest one that has it, what held the space. */
import type { RelationalStore } from '../../core/adapters.js';
import { commit, first, read, rows, write } from '../index.js';

export interface SizeDay {
  day: string;
  measured_at: number;
  size_bytes: number;
  /** The size the store could grow to when measured, where the server can read it; null where it cannot. */
  limit_bytes: number | null;
  /** The sampled breakdown as JSON; null on every row but one. */
  space: string | null;
}

const latest = read<[], { day: string }>({ name: 'maintenance.latestSizeDay',
  sql: 'SELECT day FROM store_size_days ORDER BY day DESC LIMIT 1' });
const recent = read<[since: string], SizeDay>({ name: 'maintenance.recentSizeDays',
  sql: 'SELECT day, measured_at, size_bytes, limit_bytes, space FROM store_size_days WHERE day >= ?1 ORDER BY day' });
const insert = write<[day: string, at: number, size: number, limit: number | null], { day: string }>({ name: 'maintenance.recordSizeDay',
  sql: `INSERT INTO store_size_days (day, measured_at, size_bytes, limit_bytes) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT (day) DO NOTHING RETURNING day` });
const keepSpace = write<[day: string, space: string]>({ name: 'maintenance.recordSizeDaySpace',
  sql: 'UPDATE store_size_days SET space = ?2 WHERE day = ?1' });
const dropEarlierSpace = write<[day: string]>({ name: 'maintenance.dropEarlierSpace',
  sql: 'UPDATE store_size_days SET space = NULL WHERE day < ?1 AND space IS NOT NULL' });

export async function latestSizeDay(db: RelationalStore): Promise<string | null> {
  return (await first(db, latest.bind()))?.day ?? null;
}

/** The recorded days from `since` on, oldest first. */
export const sizeDaysSince = (db: RelationalStore, since: string): Promise<SizeDay[]> => rows(db, recent.bind(since));

/** Records the day's size once; false when another wake already had. */
export async function recordSizeDay(db: RelationalStore, day: string, at: number, size: number, limit: number | null): Promise<boolean> {
  return (await first(db, insert.bind(day, at, size, limit))) !== null;
}

/** Puts the breakdown on its day and takes it off the earlier one, which keeps its size. */
export async function recordSizeDaySpace(db: RelationalStore, day: string, space: string): Promise<void> {
  await commit(db, keepSpace.bind(day, space), dropEarlierSpace.bind(day));
}
