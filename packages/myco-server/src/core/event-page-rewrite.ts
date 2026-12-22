import { STORAGE_PLAN_LIMITS } from '@goondocks/myco-shared/storage-terms';
import type { ServerEnv } from './adapters.js';
import { remainingContentBudget } from './content-budget.js';
import { EVENT_PAGE_COMMIT_STATEMENTS, EVENT_PAGE_ROWS, nextEventPage, rewriteEventPage } from '../db/storage/event-page-rewrite.js';
import { observeTranscriptRetention } from '../ingest/retention.js';
import { measuredValue } from './storage-report.js';
import { emit } from '../telemetry.js';

const ARCHIVE_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;
const PAGES_PER_WAKE = 2;
export const EVENT_PAGE_REWRITE_CONTINUE_MS = 45_000;
const PAGE_WALL_HEADROOM_MS = 150;

/**
 * Whether the server's plan may limit the rows it writes a day, which this job would use up. No plan can be read, but a
 * database past the free plan's size is on one that has no such limit.
 */
async function writesMayBeLimited(port: ServerEnv['storeMaintenance']): Promise<boolean> {
  if (port?.limitedBy !== 'plan') return false;
  return (measuredValue(await port.measure(), 'size') ?? 0) <= STORAGE_PLAN_LIMITS.free.databaseBytes;
}

export async function compactEventPages({ db, storeMaintenance }: Pick<ServerEnv, 'db' | 'storeMaintenance'>, now: number) {
  let changed = 0;
  let ranges = 0;
  let more = true;
  const started = Date.now();
  const wallLimit = remainingContentBudget(db).wallMs;
  const canStart = (statements: number) => remainingContentBudget(db).statements >= statements
    && wallLimit - (Date.now() - started) >= PAGE_WALL_HEADROOM_MS;

  if (!canStart(3 + EVENT_PAGE_COMMIT_STATEMENTS)) return { changed, more, continueAfterMs: EVENT_PAGE_REWRITE_CONTINUE_MS };
  if (await writesMayBeLimited(storeMaintenance)) return { changed, more: false };
  const { fact, guard } = await observeTranscriptRetention(db);
  if (fact.state !== 'days') return { changed, more: false };
  const cutoff = now - (fact.days + ARCHIVE_GRACE_DAYS) * DAY_MS;

  for (let i = 0; i < PAGES_PER_WAKE && canStart(1 + EVENT_PAGE_COMMIT_STATEMENTS); i++) {
    const page = await nextEventPage(db, cutoff);
    if (page === null) {
      more = false;
      break;
    }
    if (!canStart(EVENT_PAGE_COMMIT_STATEMENTS)) break;
    const rewritten = await rewriteEventPage(db, page, cutoff, guard.assertion);
    if (rewritten === null) break;
    if (rewritten > 0) ranges++;
    changed += rewritten;
    if (page.size < EVENT_PAGE_ROWS) {
      more = false;
      break;
    }
  }

  if (ranges > 0) emit({ kind: 'event_page_rewrite_pass', rows: changed, ranges });
  return { changed, more, ...(more ? { continueAfterMs: EVENT_PAGE_REWRITE_CONTINUE_MS } : {}) };
}
