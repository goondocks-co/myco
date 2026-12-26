import { liveRun, runStatus } from '@goondocks/myco-shared/vocabulary';
/**
 * `GET /api/runners/{runnerId}/runs`: one runner's page of recent runs across Projects, newest claim first, with the
 * runner's name, state and last check-in.
 */
import { deploymentSummary } from '../auth/operation-handler.js';
import type { RunnerAttemptKey, RunnerAttemptRow } from '../db/runners/recent-runs.js';
import { decodeCursor, encodeCursor } from '../read/scope.js';
import { badRequest, notFound, ok } from './scope.js';
import { recordedRunPayer, runAccounting } from '../read/accounting.js';
import { requestedProfile } from '@goondocks/myco-shared/execution-profile';

/** The most runs one page of a runner's history lists, and the page it lists when none is asked for. */
export const RUNNER_RUNS_PAGE = 50;
const RUNNER_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** How one claim by this runner came out: how its run stands where this was the latest claim, else handed on. */
type RunnerRunOutcome = 'waiting' | 'running' | 'worked' | 'changed_nothing' | 'failed' | 'interrupted' | 'cancelled' | 'handed_on' | 'other';

function outcomeOf(row: RunnerAttemptRow): RunnerRunOutcome {
  if (Number(row.latest) !== 1) return 'handed_on';
  if (liveRun(row.status)) return 'running';
  if (row.status === runStatus.key.queued) return 'waiting';
  if (row.result === 'cancelled' || row.result === 'interrupted') return row.result;
  if (row.status === runStatus.key.failed) return 'failed';
  if (row.status === runStatus.key.completed) return row.result === 'unchanged' ? 'changed_nothing' : 'worked';
  return 'other';
}

/** The claim a cursor names: its instant, then its attempt, Project and run; null for text this route never answered. */
function cursorKey(raw: string): RunnerAttemptKey | null {
  const decoded = decodeCursor(raw);
  if (decoded === null) return null;
  try {
    const key: unknown = JSON.parse(decoded.id);
    if (!Array.isArray(key) || key.length !== 3 || !key.every((part) => typeof part === 'string')) return null;
    return { claimedAt: decoded.createdAt, attemptId: key[0], projectId: key[1], runId: key[2] };
  } catch { return null; }
}

export const handleRunnerRuns = deploymentSummary('runnerRuns', ({ runnerId, searchParams }) => {
  if (!RUNNER_ID.test(runnerId)) return notFound();
  const rawLimit = searchParams.get('limit');
  const limit = rawLimit === null ? RUNNER_RUNS_PAGE : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > RUNNER_RUNS_PAGE)
    return badRequest(`limit must be a whole number from 1 to ${RUNNER_RUNS_PAGE}, not ${JSON.stringify(rawLimit)}; omit it for a page of ${RUNNER_RUNS_PAGE}`);
  const rawCursor = searchParams.get('cursor');
  const cursor = rawCursor === null ? undefined : cursorKey(rawCursor);
  if (cursor === null) return badRequest('cursor is not one this route answered; pass the cursor of the previous page, or omit it for the newest page');
  return { runnerId, limit, cursor };
}, ({ runner, rows, retiredHarnessNotices }, { admin: includeSignIn, input: { limit } }) => {
  if (runner === null) return notFound();
  const listed = rows.slice(0, limit);
  const last = listed.at(-1);
  const runs = listed.map((row) => ({
    attemptId: row.attempt_id, claimedAt: Number(row.claimed_at), projectId: row.project_id, projectName: row.project_name, runId: row.run_id,
    task: row.task, completedAt: row.completed_at === null ? null : Number(row.completed_at), outcome: outcomeOf(row),
    ...(!includeSignIn || row.runner_payer === null ? {} : { payment: recordedRunPayer(includeSignIn, row) }),
    runnerVersion: row.runner_version, agentVersion: row.agent_version, harness: row.harness,
    requested: requestedProfile(row.requested_profile), identity: runAccounting(row.usage_data).identity,
  }));
  return ok({
    runner: { id: runner.id, name: runner.name, state: runner.state, lastSeenAt: runner.last_seen_at === null ? null : Number(runner.last_seen_at), version: runner.version,
      ...(retiredHarnessNotices.length === 0 ? {} : { retiredHarnessNotices }) },
    rows: runs,
    cursor: rows.length > limit && last !== undefined ? encodeCursor(last.claimed_at, JSON.stringify([last.attempt_id, last.project_id, last.run_id])) : null,
  });
});
