/** The last failure of each background job, and of storing files, that has not worked since: one row each, and none for what works. */
import type { RelationalStore } from '../../core/adapters.js';
import { commit, read, rows, write } from '../index.js';

export interface JobFailureRow {
  job: string;
  /** Failures in a row. */
  failures: number;
  since: number;
  latestAt: number;
  /** A code or an error class, never the error's own text. */
  reason: string;
}

const REASON_CHARS = 64;

const held = read<[], JobFailureRow>({ name: 'maintenance.jobFailures',
  sql: 'SELECT job, failures, first_failed_at AS since, last_failed_at AS latestAt, reason FROM job_failures ORDER BY job' });
const record = write<[failed: string, now: number]>({ name: 'maintenance.recordJobFailures',
  sql: `INSERT INTO job_failures (job, failures, first_failed_at, last_failed_at, reason)
    SELECT json_extract(value, '$.job'), 1, ?2, ?2, substr(json_extract(value, '$.reason'), 1, ${REASON_CHARS}) FROM json_each(?1) WHERE true
    ON CONFLICT (job) DO UPDATE SET failures = failures + 1, last_failed_at = MAX(last_failed_at, excluded.last_failed_at),
      reason = CASE WHEN excluded.last_failed_at >= last_failed_at THEN excluded.reason ELSE reason END` });
const NEW_RUN = '(failures < ?6 AND excluded.last_failed_at > last_failed_at + ?5)';
const recordSpaced = write<[job: string, now: number, reason: string, apartMs: number, joinsWithinMs: number | null, noticed: number]>({ name: 'maintenance.recordSpacedFailure',
  sql: `INSERT INTO job_failures (job, failures, first_failed_at, last_failed_at, reason) VALUES (?1, 1, ?2, ?2, substr(?3, 1, ${REASON_CHARS}))
    ON CONFLICT (job) DO UPDATE SET failures = CASE WHEN ${NEW_RUN} THEN 1 ELSE failures + 1 END,
      first_failed_at = CASE WHEN ${NEW_RUN} THEN excluded.first_failed_at ELSE first_failed_at END, last_failed_at = excluded.last_failed_at, reason = excluded.reason
      WHERE excluded.last_failed_at >= last_failed_at + ?4` });
const clear = write<[held: string]>({ name: 'maintenance.clearJobFailures',
  sql: `DELETE FROM job_failures WHERE (job, last_failed_at, failures) IN
    (SELECT json_extract(value, '$.job'), json_extract(value, '$.latestAt'), json_extract(value, '$.failures') FROM json_each(?1))` });

export const jobFailures = (db: RelationalStore): Promise<JobFailureRow[]> => rows(db, held.bind());

/**
 * Counts a failure that many requests may meet at once: one within `apartMs` of the last one counted changes nothing.
 * One later than `joinsWithinMs` after it starts the count again; with null it always continues the count. A count that
 * has reached `noticed` has been told of, so only `settleJobFailures` ends it, however long the gap.
 */
export async function recordSpacedFailure(db: RelationalStore, failure: { job: string; reason: string }, now: number, spacing: { apartMs: number; joinsWithinMs: number | null; noticed: number }): Promise<void> {
  await commit(db, recordSpaced.bind(failure.job, now, failure.reason, spacing.apartMs, spacing.joinsWithinMs, spacing.noticed));
}

/**
 * Records each failure and clears each row in `ended`, which its caller read before the jobs ran: a row another wake has
 * counted since then stays. A wake with neither writes nothing.
 */
export async function settleJobFailures(db: RelationalStore, now: number, failed: ReadonlyArray<{ job: string; reason: string }>, ended: readonly JobFailureRow[]): Promise<void> {
  if (failed.length + ended.length === 0) return;
  await commit(db,
    ...(failed.length === 0 ? [] : [record.bind(JSON.stringify(failed), now)]),
    ...(ended.length === 0 ? [] : [clear.bind(JSON.stringify(ended))]));
}
