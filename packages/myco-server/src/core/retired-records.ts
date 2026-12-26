import { retiredRecordsPending, retireRecordsPage } from '../db/storage/retired-records.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { remainingContentBudget } from './content-budget.js';
import { releaseBlobs } from './object-release.js';

const PAGES_PER_PASS = 8;
/** What one page and the release of its objects may take from the wake's shared allowance. */
const PAGE_STATEMENTS = 20;
/** A pass with more to retire is followed this long after, so the backlog stays a small share of the database's work. */
export const RETIRED_RECORDS_CONTINUE_MS = 30_000;

/** Retires records of storage forms nothing writes any more, a bounded number of pages at a time. */
export async function retireRecords({ db }: ServerEnv, now: number): Promise<{ changed: number; more: boolean; continueAfterMs?: number }> {
  if (!await retiredRecordsPending(db)) return { changed: 0, more: false };
  const total = { pieces: 0, repeats: 0, views: 0, released: 0 };
  for (let page = 0; page < PAGES_PER_PASS; page++) {
    const left = remainingContentBudget(db);
    if (left.statements <= PAGE_STATEMENTS || left.wallMs <= 0) break;
    const retired = await retireRecordsPage(db, now);
    if (retired === null) break;
    total.pieces += retired.pieces;
    total.repeats += retired.repeats;
    total.views += retired.views;
    total.released += (await releaseBlobs(db, retired.released, now)).released;
  }
  const more = await retiredRecordsPending(db);
  emit({ kind: 'retired_records', ...total, more });
  return { changed: total.pieces + total.repeats + total.views, more, ...(more ? { continueAfterMs: RETIRED_RECORDS_CONTINUE_MS } : {}) };
}
