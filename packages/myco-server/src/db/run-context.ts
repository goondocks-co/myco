/**
 * A run's context, as SQL.
 *
 * `agent_runs.run_context` is the dispatch's JSON; every statement that reads one key off it, and the index that
 * serves reading `session_id`, renders the key from here, so an index and the statements it serves share one
 * expression. A key is a value a WHERE clause can compare, and null where the context holds no such key; a context
 * the store did not write is not read as JSON at all, so a caller's own string cannot fail the query.
 */
import { STARTED_BY_MYCO } from '@goondocks/myco-shared/run-control';

/** The key under which a failed run's context holds its worker's words on why it failed, for the run's page (`ProfileRefusal.reason`). */
export const FAILURE_REASON_KEY = 'failureReason';
/** A repository preparation failure's closed reason and sanitized Git summary. */
export const REPOSITORY_FAILURE_CODE_KEY = 'repositoryFailureCode';
export const REPOSITORY_FAILURE_SUMMARY_KEY = 'repositoryFailureSummary';

export const contextValue = (key: string): string => `CASE WHEN json_valid(run_context) THEN json_extract(run_context, '$.${key}') END`;

/**
 * The member or process a run's dispatch names as its actor: the text `actor` of `dispatch_spec`, null where the spec
 * holds none or an empty one. The statements that count an actor's entries and the index that serves them
 * (`idx_agent_runs_actor_entry`) render it from here, so they read one expression.
 */
export const DISPATCH_ACTOR_SQL = `CASE WHEN json_valid(dispatch_spec) THEN CASE WHEN json_type(dispatch_spec, '$.actor') = 'text' THEN NULLIF(json_extract(dispatch_spec, '$.actor'), '') END END`;

/** A run origin is fixed by its dispatch actor; absent attribution remains manual. */
export const runOriginSql = (alias = ''): string => {
  const prefix = alias ? `${alias}.` : '';
  const actor = DISPATCH_ACTOR_SQL.replace(/\bdispatch_spec\b/g, `${prefix}dispatch_spec`);
  return `COALESCE(${prefix}origin,CASE WHEN ${actor} IN (${Object.keys(STARTED_BY_MYCO).map(name => `'${name}'`).join(',')}) THEN 'automatic' ELSE 'manual' END)`;
};

/** A harness ending retained independently of the task outcome. */
export const HARNESS_STOP_KEY = 'harnessStop';
export const ENDED_NOTE_KEY = 'endedNote';
export const BUDGET_QUOTE_USD_KEY = 'budgetEstimateUsd';
export const BUDGET_QUOTE_AT_KEY = 'budgetQuotedAt';

/** The session and typed assignment recorded by a run dispatch, or null when absent. */
export function assignmentOf<T extends { kind: string }>(runContext: string | null, kind: T['kind']): { sessionId: string; assignment: T } | null {
  try {
    const context = JSON.parse(runContext ?? 'null') as { session_id?: unknown; assignment?: T } | null;
    return typeof context?.session_id === 'string' && context.assignment?.kind === kind ? { sessionId: context.session_id, assignment: context.assignment } : null;
  } catch { return null; }
}

/** The retry state reserved by a card or learning claim, bound to its dispatched attempt. */
export const LEARNING_RETRY_KEY = 'learningRetry';

/** When an update stopped the run and queued it to start again, under the kind of update it was: it tells of the stay in the queue that began then. */
export const STOPPED_FOR_UPDATE_KEYS = { server: 'stoppedForUpdate', machine: 'stoppedForMachineUpdate' } as const;
