import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { interruptionWords, runFailureWords, storedRunFailureWords } from '@goondocks/myco-shared/run-control';
import { cancelledRunSql, producedSql } from './run-output.js';
import { contextValue, FAILURE_REASON_KEY } from '../run-context.js';
import { FAILED_CALL_INDEX, FAILED_CALL_SQL } from '../schema-v701.js';
import { read, readSet } from '../index.js';
import { rowTaskAcceptedSql } from './task-acceptance.js';
import { runErrorCode, runErrorReason, visibleRunErrorCode } from '../../core/reader-codes.js';

const FAILURE_STREAK_SHOWN = 5;
interface OutcomePair { projectId: string; task: string }

/** When the task's latest completed run started; a failure before it is recovered. */
export const failureThreshold = (projectId: string, task: string) => `COALESCE((SELECT s.started_at FROM agent_runs s INDEXED BY idx_agent_runs_task
    WHERE s.project_id=${projectId} AND s.task=${task} AND s.status='${runStatus.key.completed}' AND s.dry_run=0 ORDER BY s.started_at DESC LIMIT 1),-1)`;
const startedAfter = (run: string, threshold: string) => `${run}.started_at>${threshold}`;
const admissionAfter = (run: string, threshold: string) => `${run}.started_at IS NULL AND ${run}.completed_at>${threshold}`;
export const failureHandedOn = (run: string): string =>
  `CASE WHEN json_valid(${run}.run_context) THEN json_extract(${run}.run_context,'$.fallbackRunId') END IS NOT NULL`;

/** Whether a run stored as failed is a failure to a reader: not one a member cancelled, nor one handed to a fallback run. */
export const countsAsFailure = (run: string, handedOn = failureHandedOn(run)): string => `NOT (${handedOn}) AND NOT (${cancelledRunSql(run)})`;

/** Failed starts and failed queued admissions both remain unresolved until a later run starts and completes. */
export const unresolvedFailure = (run: string, threshold: string, handedOn = failureHandedOn(run)) => `(${run}.dry_run=0 AND ${countsAsFailure(run, handedOn)} AND (${startedAfter(run, threshold)} OR (${admissionAfter(run, threshold)})))`;
/**
 * A task's failures since the instant `since` with no completed run after them, while its Project accepts the task:
 * turning a feature off leaves its earlier failures with nothing to act on. That is asked once, where there is a
 * failure to ask it of, and decides the key the failures are sought by: a task turned off seeks none.
 */
export function unresolvedFailureRows(projectId: string, task: string, since: string): string {
  const threshold = failureThreshold(projectId, task);
  const branch = (range: string, order: string) => {
    const failed = (key: string) => `FROM agent_runs r INDEXED BY idx_agent_runs_task
    WHERE r.project_id=${projectId} AND r.task=${key} AND r.status='${runStatus.key.failed}' AND r.dry_run=0 AND ${range}`;
    return `SELECT r.id,COALESCE(r.completed_at,r.started_at) AS at,COALESCE(r.started_at,r.completed_at) AS failed_at
    ${failed(`CASE WHEN EXISTS(SELECT 1 ${failed(task)}) THEN CASE WHEN ${rowTaskAcceptedSql(projectId, task)} THEN ${task} END END`)}
    AND ${countsAsFailure('r')} AND NOT ${producedSql('r')} ORDER BY ${order} DESC LIMIT ${FAILURE_STREAK_SHOWN + 1}`;
  };
  return `SELECT * FROM (${branch(`${startedAfter('r', threshold)} AND r.started_at>=${since}`, 'r.started_at')})
    UNION ALL SELECT * FROM (${branch(`${admissionAfter('r', threshold)} AND COALESCE(r.queued_at,r.completed_at)>=${since}`, 'r.completed_at')})`;
}
const unresolved = read<[project: string, task: string, since: number], { id: string; at: number }>({
  name: 'runs.unresolvedFailures', sql: `SELECT id,at FROM (${unresolvedFailureRows('?1', '?2', '?3')})
    ORDER BY failed_at DESC,id LIMIT ${FAILURE_STREAK_SHOWN + 1}`,
});
export async function unresolvedFailures(db: RelationalStore, pairs: readonly OutcomePair[], since: number) {
  const answers = await readSet(db, ...pairs.map(pair => unresolved.bind(pair.projectId, pair.task, since)));
  return pairs.flatMap((pair, i) => {
    const rows = answers[i]!;
    const latest = rows[0];
    return latest ? [{ ...pair, runId: latest.id, at: latest.at, failures: Math.min(rows.length, FAILURE_STREAK_SHOWN), hasMore: rows.length > FAILURE_STREAK_SHOWN }] : [];
  });
}
const reasons = read<[string], { projectId: string; runId: string; harness: string | null; error_code: string | null; error: string | null; reason: string | null; refusal: string | null; fallbackRunId: string | null }>({
  name: 'runs.failureReasons', sql: `SELECT r.project_id AS projectId,r.id AS runId,r.harness,r.error_code,r.error,${contextValue(FAILURE_REASON_KEY)} AS reason,${contextValue('fallbackRunId')} AS fallbackRunId,
    (SELECT CASE WHEN json_valid(e.payload) THEN CASE WHEN json_type(e.payload,'$.failure.message')='text'
      THEN json_extract(e.payload,'$.failure.message') END END FROM agent_run_events e INDEXED BY ${FAILED_CALL_INDEX}
      WHERE e.project_id=r.project_id AND e.run_id=r.id AND ${FAILED_CALL_SQL} ORDER BY e.recorded_at DESC LIMIT 1) AS refusal
    FROM json_each(?) k JOIN agent_runs r ON r.project_id=json_extract(k.value,'$.projectId') AND r.id=json_extract(k.value,'$.runId')`,
});
export async function failureReasons(db: RelationalStore, runs: ReadonlyArray<{ projectId: string; runId: string }>, includeSignIn: boolean): Promise<Map<string, string>> {
  const [rows] = await readSet(db, reasons.bind(JSON.stringify(runs)));
  return new Map(rows.map(row => {
    const code = visibleRunErrorCode(runErrorCode(row.error, row.error_code), includeSignIn);
    const words = storedRunFailureWords(code, row.harness, row.fallbackRunId != null)
      ?? (row.refusal?.trim() ? row.refusal : code === null ? 'Myco didn’t record why.' : interruptionWords(code) !== null && row.error !== null ? `${row.error}.` : runFailureWords(code, runErrorReason(row.error, row.reason)));
    return [`${row.projectId}\0${row.runId}`, words];
  }));
}
