import { REPOSITORY_PREPARATION_TIMEOUT_MS } from '@goondocks/myco-shared/repository';
import type { RunRow } from '../db/runs/lifecycle.js';

/** Millisecond UTC time evaluated by SQLite at statement execution. */
export const SQL_NOW_MS = "(CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))";

/** The dispatch bound when its caller supplies none. */
export const DEFAULT_DISPATCH_TIMEOUT_SECONDS = 300;
/** The Deployment margin between a run's dispatch bound and terminal runtime expiry. */
export const RUN_OVERRUN_MARGIN_MS = 120_000;

/** The bound a run's context states, or null where it states none. */
export function statedTimeoutSeconds(runContext: string | null): number | null {
  if (runContext === null) return null;
  try {
    const parsed: unknown = JSON.parse(runContext);
    const value = typeof parsed === 'object' && parsed !== null ? (parsed as { timeoutSeconds?: unknown }).timeoutSeconds : undefined;
    return typeof value === 'number' && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** The bound a dispatched run carries, or the dispatcher's default when it carries none. */
export const timeoutSecondsOf = (runContext: string | null): number => statedTimeoutSeconds(runContext) ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS;

/** The instant past which a runtime has outlived its bound and the Deployment's margin. */
export function staleAfter(startedAt: number, runContext: string | null): number {
  let context: unknown = null;
  try { context = runContext === null ? null : JSON.parse(runContext); } catch { /* A malformed context carries no preparation allowance. */ }
  if (context !== null && typeof context === 'object' && 'execution' in context && context.execution === 'direct') return startedAt + timeoutSecondsOf(runContext) * 1000;
  const preparation = context !== null && typeof context === 'object' && 'preparationTimeoutMs' in context && typeof context.preparationTimeoutMs === 'number' && context.preparationTimeoutMs >= 1 && context.preparationTimeoutMs <= REPOSITORY_PREPARATION_TIMEOUT_MS ? context.preparationTimeoutMs : 0;
  return startedAt + timeoutSecondsOf(runContext) * 1000 + preparation + RUN_OVERRUN_MARGIN_MS;
}

/** When a run's current attempt began, which tells it from every attempt the same run made before it. */
export const attemptOf = (run: Pick<RunRow, 'resumedAt' | 'startedAt'>): number => run.resumedAt ?? run.startedAt ?? 0;
export const ATTEMPT_SQL = 'COALESCE(resumed_at, started_at, 0)';

/** The deadline of the dispatch's current attempt. */
export function runDeadline(run: Pick<RunRow, 'resumedAt' | 'startedAt' | 'runContext'>): number {
  const attemptAt = run.resumedAt ?? run.startedAt;
  return attemptAt === null ? 0 : staleAfter(attemptAt, run.runContext);
}

/** The same deadline evaluated against the row a guarded write changes. */
export function runDeadlineSql(): string {
  const timeout = `CASE WHEN json_valid(run_context) THEN
    CASE WHEN json_type(run_context, '$.timeoutSeconds') IN ('integer', 'real') AND json_extract(run_context, '$.timeoutSeconds') > 0
      THEN json_extract(run_context, '$.timeoutSeconds') ELSE ${DEFAULT_DISPATCH_TIMEOUT_SECONDS} END
    ELSE ${DEFAULT_DISPATCH_TIMEOUT_SECONDS} END`;
  return `(CASE WHEN COALESCE(resumed_at, started_at) IS NULL THEN 0
    ELSE COALESCE(resumed_at, started_at) + (${timeout}) * 1000 + ${preparationAllowanceSql()} + ${RUN_OVERRUN_MARGIN_MS} END)`;
}

/** Only the claim-authored preparation bound extends an attempt's deadline. */
export function preparationAllowanceSql(): string {
  return `CASE WHEN json_valid(run_context) THEN CASE WHEN json_type(run_context,'$.preparationTimeoutMs') IN ('integer','real') AND json_extract(run_context,'$.preparationTimeoutMs') BETWEEN 1 AND ${REPOSITORY_PREPARATION_TIMEOUT_MS}
    THEN json_extract(run_context,'$.preparationTimeoutMs') ELSE 0 END ELSE 0 END`;
}


/** The execution owner recorded by a direct model call. */
export function isDirectRunContext(runContext: string | null): boolean {
  try { return JSON.parse(runContext ?? 'null')?.execution === 'direct'; } catch { return false; }
}
