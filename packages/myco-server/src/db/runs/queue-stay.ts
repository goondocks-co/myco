import { contextValue, STOPPED_FOR_UPDATE_KEYS } from '../run-context.js';

/**
 * When a run's current stay in the queue began: `queue_entered_at`, which every write that puts a run back in the queue
 * after it ran sets, else `queued_at` for its first stay. A refused launch returns the run to the stay it was in.
 * Null for a run that was never queued.
 */
export const queueEnteredSql = (row: string) => `COALESCE(${row}.queue_entered_at,${row}.queued_at)`;

/**
 * Why the run went back to the queue for the stay that began at `since`, for a statement whose row is the run's: the
 * update its context names for that instant, else `silence`, a runner that stopped renewing its hold. An update keeps
 * only its latest stop, so a stay from before it has no reason; the first stay has none either.
 */
export const queuedAgainSql = (since: string): string => {
  const stops = Object.entries(STOPPED_FOR_UPDATE_KEYS).map(([update, key]) => [update, contextValue(key)] as const);
  return `CASE WHEN ${since} IS NULL OR queue_entered_at IS NULL OR ${since}=queued_at THEN NULL ${stops.map(([update, at]) => `WHEN ${since}=${at} THEN '${update}'`).join(' ')}
    WHEN ${stops.map(([, at]) => `${since}>COALESCE(${at},-1)`).join(' AND ')} THEN 'silence' END`;
};
