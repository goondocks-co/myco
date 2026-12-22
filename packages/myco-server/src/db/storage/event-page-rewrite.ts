import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commitNamed, first, read, refusalCode, refused, write, type Bound } from '../index.js';
import { SETTINGS_REVISION_CONFLICT } from '../meta/settings-observation.js';
import { HOLD_OPEN } from './release-queue.js';

export const EVENT_PAGE_ROWS = 500;
const RANGE_CHANGED = refusalCode('event_page_range_changed');
const LOWEST_ROWID = '(-9223372036854775808)';
const HIGHEST_ROWID = '9223372036854775807';
const position = '(SELECT after_rowid FROM event_page_rewrite_state WHERE slot=1)';

interface EventPage { lo: string; hi: string; size: number }

const within = (lo: string, hi: string) => `rowid>${lo} AND rowid<=${hi}`;
const range = within('CAST(?1 AS INTEGER)', 'CAST(?2 AS INTEGER)');
// The archive's cursor walks inline events by receipt age and starts over at -1 once it has passed them all.
const ARCHIVE_PASSED = `(SELECT CASE WHEN cursor_received=-1 THEN ${HIGHEST_ROWID} ELSE cursor_received END FROM raw_event_archive_state WHERE id=1)`;
const page = (lo: string, hi: string, limit: number) =>
  `SELECT rowid,received_at FROM events WHERE ${within(lo, hi)} ORDER BY rowid LIMIT ${limit}`;

const candidate = read<[cutoff: number], EventPage>({
  name: 'eventPageRewrite.candidate',
  sql: `WITH candidate AS (
      ${page(position, HIGHEST_ROWID, EVENT_PAGE_ROWS)}
    )
    SELECT CAST(${position} AS TEXT) lo, CAST(MAX(rowid) AS TEXT) hi, COUNT(*) size
    FROM candidate HAVING size>0 AND MAX(received_at)<?1 AND MAX(received_at)<=${ARCHIVE_PASSED} AND NOT ${HOLD_OPEN}`,
});

const admit = assertion<[lo: string, hi: string, cutoff: number]>({
  name: 'eventPageRewrite.admit',
  when: `${position}=CAST(?1 AS INTEGER) AND CAST(?2 AS INTEGER)>CAST(?1 AS INTEGER)
    AND NOT ${HOLD_OPEN}
    AND NOT EXISTS (SELECT 1 FROM events WHERE rowid<=0)
    AND (SELECT COUNT(*)<=${EVENT_PAGE_ROWS} AND COALESCE(MAX(received_at)<?3,1)
      FROM (${page('CAST(?1 AS INTEGER)', 'CAST(?2 AS INTEGER)', EVENT_PAGE_ROWS + 1)}))`,
  refusal: RANGE_CHANGED,
});

// The signed minimum maps every positive rowid to a negative one, preserving order.
const shift = write<[lo: string, hi: string]>({
  name: 'eventPageRewrite.shift',
  sql: `UPDATE events SET rowid=rowid+${LOWEST_ROWID} WHERE ${range}`,
});

const returnRows = write<[lo: string, hi: string], { moved: number }>({
  name: 'eventPageRewrite.returnRows',
  sql: `UPDATE events SET rowid=rowid-${LOWEST_ROWID}
    WHERE ${within(`CAST(?1 AS INTEGER)+${LOWEST_ROWID}`, `CAST(?2 AS INTEGER)+${LOWEST_ROWID}`)} RETURNING 1 AS moved`,
});

const advance = write<[hi: string]>({
  name: 'eventPageRewrite.advance',
  sql: 'UPDATE event_page_rewrite_state SET after_rowid=CAST(?1 AS INTEGER) WHERE slot=1',
});

/** The next page whose every event is older than `cutoff` and behind the archive: an event archived later would leave its page half empty again. */
export const nextEventPage = (db: RelationalStore, cutoff: number) => first(db, candidate.bind(cutoff));

/** One admitted page uses two reads in the transaction, two rowid updates and a cursor write. */
export const EVENT_PAGE_COMMIT_STATEMENTS = 5;

export async function rewriteEventPage(db: RelationalStore, page: EventPage, cutoff: number, policy: Bound): Promise<number | null> {
  const { lo, hi } = page;
  try {
    const result = await commitNamed(db, {
      policy, admit: admit.bind(lo, hi, cutoff),
      shifted: shift.bind(lo, hi), returned: returnRows.bind(lo, hi), advance: advance.bind(hi),
    });
    return result.returned.results.length;
  } catch (error) {
    if (refused(error, RANGE_CHANGED) || refused(error, SETTINGS_REVISION_CONFLICT)) return null;
    throw error;
  }
}
