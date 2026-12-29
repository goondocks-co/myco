/**
 * The Runs page's hourly history is kept for `RUN_HOUR_RETENTION_MS`: the finished-run facts and counts, each runner's
 * check-ins, the runs that waited, and what decision models used. Decisions nobody answered are kept for less, and the daily totals of a Project's search check for longer. The wake drops what is older a bounded page at a time, in one commit, all cut at
 * the same whole hour, so a kept hour keeps every count it had.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { commit } from '../index.js';
import { pruneDecisionHours } from '../decision/hours.js';
import { pruneDecisionRecords } from '../decision/records.js';
import { pruneContactHours } from '../runners/contact-hours.js';
import { HOUR_MS, pruneRunHourStatements, RUN_HOUR_RETENTION_MS } from './run-hours.js';
import { pruneSearchCheckDays } from '../search/questions.js';
import { pruneWaitHours } from './wait-hours.js';

/**
 * Drop up to `limit` rows of each table past their retention at `now`, hours whole, oldest first: how many went,
 * and whether more wait.
 */
export async function pruneRunHours(db: RelationalStore, now: number, limit: number): Promise<{ changed: number; more: boolean }> {
  const before = now - RUN_HOUR_RETENTION_MS;
  const boundary = before - (before % HOUR_MS);
  const results = await commit(db, ...pruneRunHourStatements(boundary, limit), pruneContactHours(boundary, limit), pruneWaitHours(boundary, limit), pruneDecisionHours(boundary, limit), pruneDecisionRecords(now, limit), pruneSearchCheckDays(now, limit));
  return { changed: results.reduce((n, result) => n + result.results.length, 0), more: results.some((result) => result.results.length === limit) };
}
