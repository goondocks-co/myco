import { LEARN_AT_WORK_MS } from '../../constants.js';

/** Maximum source interval used to clamp an idle close, which leaves an hour inside it. */
const SOURCE_INTERVAL_MS = 86_400_000;
const SOURCE_MARGIN_MS = 3_600_000;

/**
 * When a session's turns may be summarized and learned from: at its end, once it has been quiet, or, for one still at
 * work, once what it holds has waited long enough, whichever comes first.
 */
export const quietAtSql = (session: string, minutes: string): string => {
  const quiet = `${session}.last_received_at+60000*${minutes}`;
  const idle = `CASE WHEN learning_sessions.source_activity_at+${SOURCE_INTERVAL_MS}>${session}.last_received_at
    THEN MIN(${quiet},learning_sessions.source_activity_at+${SOURCE_INTERVAL_MS - SOURCE_MARGIN_MS}) ELSE ${quiet} END`;
  return `CASE WHEN ${session}.ended_at IS NOT NULL THEN 0 ELSE MIN(${idle},COALESCE(learning_sessions.waiting_since+${LEARN_AT_WORK_MS},${Number.MAX_SAFE_INTEGER})) END`;
};

/** What the session holds has waited so long that the turn still at work is not waited for. */
const waited = (now: string) => `waiting_since+${LEARN_AT_WORK_MS}<=${now}`;
/** Every finished turn has its summary: the one turn without is the turn still at work. A turn that has just finished is a second one until it falls due. */
const ONLY_OPEN_TURN = '(pending_cards=1 AND next_model_due_at IS NULL)';

/** No turn without a summary holds learning back. `mayPass` is whether the turn still at work may be passed over. */
export const turnsSummarizedSql = (now: string, mayPass = 'TRUE'): string =>
  `(pending_cards=0 OR (${mayPass} AND ${ONLY_OPEN_TURN} AND ${waited(now)}))`;

/**
 * Since when the session holds something not learned. It begins with the first turn that waits, and ends when none does.
 * It begins again once `learned` says a run took all there was, or once what was summarized after a full wait held nothing
 * to learn. A turn that is itself the whole wait keeps it, so it is learned from as soon as it ends.
 */
export const waitingSinceSql = (now: string, learned = 'FALSE'): string => `CASE WHEN pending_cards=0 AND due_cards=0 THEN NULL
    WHEN waiting_since IS NULL OR ${learned} OR (due_cards=0 AND ${ONLY_OPEN_TURN} AND ${waited(now)} AND last_carded_at>waiting_since) THEN ${now} ELSE waiting_since END`;
