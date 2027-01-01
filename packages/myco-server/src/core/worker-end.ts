import { runStatus, type FinishedRunStatus } from '@goondocks/myco-shared/vocabulary';
import { parseWorkerAccounting, type WorkerUsage, type ExecutionIdentity } from '@goondocks/myco-shared/worker-usage';
import { MAX_RUN_ERROR_CHARS, RUN_ID_PREFIX } from '../constants.js';
import { resolveWorkerCost } from './cost/worker.js';
import { decideRunEnd, runEndingContext } from './run-postconditions.js';
import { getWorkerExecution, type RunUpdate } from '../db/runs/lifecycle.js';
import { withLeasedRun, type WorkerRunIdentity } from './worker-run.js';
import { profileModelVerdict, MODEL_MISMATCH, MODEL_UNCONFIRMED, type ProfileRefusal } from '@goondocks/myco-shared/execution-profile';
import { FAILURE_REASON_KEY, REPOSITORY_FAILURE_CODE_KEY, REPOSITORY_FAILURE_SUMMARY_KEY } from '../db/run-context.js';
import { loginFailed, modelRefusedHere } from '@goondocks/myco-shared/run-holds';
import { entrySettlement } from './entry-settlement.js';
import type { TriedEntry } from './agents/list.js';
import { closeErrorCode, diagnosticErrorCode, type RunErrorCode } from './reader-codes.js';
import { REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { parseRepositoryFailure, parseRunError, runErrorDiagnostic, shapeRunError, type HarnessStop } from '@goondocks/myco-shared/run-text';
import { isStoredKeyFailure, loginFailureOf, STORED_KEY_READER_CODES } from '@goondocks/myco-shared/run-diagnostic';

interface WorkerEnd extends WorkerRunIdentity {
  status: FinishedRunStatus;
  error?: string | null;
  usage?: WorkerUsage | null;
  identity?: ExecutionIdentity;
  accountingVersion?: number;
  /** Set where the worker ended the run on its agent's refusal of the claimed profile. */
  refusal?: ProfileRefusal | null;
  repositoryFailure?: unknown;
  harnessStop?: HarnessStop | null;
}

/**
 * What a run's record says went wrong, or null where nothing did.
 *
 * A worker reporting a completed run may add what it saw along the way, such
 * as calls that failed or were refused before the harness ended its turn. That
 * is kept only where the run then fails to close, beside why it failed, so a
 * run that ended without its artifact says what cut it short. A run that
 * closed keeps no error. What the worker reported is kept only in a shape
 * `shapeRunError` writes: a coded reason, never a harness's or a worker's words.
 */
function runError(status: FinishedRunStatus, unmet: string | null, reported: string | null): string | null {
  const error = unmet === null
    ? (status === runStatus.key.failed ? reported : null)
    : (reported === null ? unmet : `${unmet}: ${reported}`);
  return error === null ? null : error.slice(0, MAX_RUN_ERROR_CHARS);
}

/** Close evidence and accounting are prepared under the same dispatched attempt. */
export const prepareWorkerEnd = withLeasedRun(async (env, _worker, run: WorkerEnd, row) => {
  const { usage = null, attemptId, accountingVersion, identity: reportedIdentity } = parseWorkerAccounting(run);
  const { profile: requested, entry } = await getWorkerExecution(env.db, { projectId: run.projectId }, run.runId, row.dispatchedBy);
  const verdict = requested !== null && reportedIdentity !== undefined && reportedIdentity.status !== 'unknown'
    ? profileModelVerdict(row.harness ?? '', requested, reportedIdentity.primary) : 'match';
  const warning = verdict === 'mismatch' ? MODEL_MISMATCH : verdict === 'unconfirmed' ? MODEL_UNCONFIRMED : null;
  const identity = warning !== null && reportedIdentity !== undefined && reportedIdentity.status !== 'unknown'
    ? { ...reportedIdentity, warnings: [...new Set([...(reportedIdentity.warnings ?? []), warning])] } : reportedIdentity;
  const reported = shapeRunError(run.error ?? null, row.harness ?? null);
  const { unmet, status, endedNote } = await decideRunEnd(env.db, { projectId: run.projectId }, row, run.status, reported);
  const error = runError(status, unmet, reported);
  const cost = await resolveWorkerCost(row.harness ?? '', usage, identity);
  const primary = identity === undefined || identity.status === 'unknown' ? null : identity.primary;
  const accounting: RunUpdate = attemptId === undefined ? {} : {
    ...(identity === undefined ? (usage?.model === undefined ? {} : { model: usage.model }) : { model: primary?.model ?? null }),
    ...(identity === undefined ? (usage?.provider === undefined ? {} : { provider: usage.provider }) : { provider: primary?.provider ?? null }),
    usage_data: identity === undefined ? (usage === null ? null : JSON.stringify(usage)) : JSON.stringify({ ...usage, accountingVersion, identity }),
    tokens_used: usage?.tokenScope !== undefined || usage?.inputTokens == null || usage.outputTokens == null ? null : usage.inputTokens + usage.outputTokens,
    cost_usd: cost.costUsd, actual_cost_usd: cost.actualCostUsd,
    estimated_cost_usd: cost.estimatedCostUsd, cost_source: cost.source,
    cost_data: JSON.stringify(cost),
  };
  const update: RunUpdate = { status, error, ...accounting };
  // A worker's profile refusal is a failure the Deployment did not overrule: its code, and its reason for the run's page.
  const refused = run.refusal != null && status === runStatus.key.failed && unmet === null;
  const diagnostic = runErrorDiagnostic(reported);
  const failed = run.status === runStatus.key.failed;
  const sealed = entry !== null && entry.login.runner === '';
  const loginFailure = entry !== null && failed ? loginFailureOf(diagnostic, sealed) : null;
  const modelRefused = entry !== null && failed && (refused || diagnostic === 'model_refused');
  const keyFailure = sealed && isStoredKeyFailure(loginFailure) ? loginFailure : null;
  const errorCode: RunErrorCode = keyFailure !== null ? STORED_KEY_READER_CODES[keyFailure]
    : refused ? 'model_not_applied' : unmet === null ? diagnosticErrorCode(reported) : closeErrorCode(unmet);
  const repositoryFailed = status === runStatus.key.failed && REPOSITORY_TASKS.includes(row.task ?? '') && parseRunError(reported ?? '')?.code === 'repository_unprepared';
  const repositoryFailure = repositoryFailed ? parseRepositoryFailure(run.repositoryFailure) : null;
  // Work whose entry failed goes on to the next one; a result already accepted ends the run instead.
  const fallbackRunId = status === runStatus.key.failed && (loginFailure !== null || modelRefused) ? `${RUN_ID_PREFIX}${crypto.randomUUID()}` : undefined;
  const context: Record<string, string> = {
    ...(fallbackRunId === undefined ? {} : { fallbackRunId }),
    ...runEndingContext(endedNote, reported, run.harnessStop),
    ...(refused && run.refusal!.reason !== null ? { [FAILURE_REASON_KEY]: run.refusal!.reason } : {}),
    ...(repositoryFailure === null ? {} : {
      [REPOSITORY_FAILURE_CODE_KEY]: repositoryFailure.code,
      ...(repositoryFailure.summary === undefined ? {} : { [REPOSITORY_FAILURE_SUMMARY_KEY]: repositoryFailure.summary }),
    }),
  };
  const settled = entry === null || row.harness === null || requested === null ? null : entrySettlement({ ...entry, agent: row.harness, holder: row.dispatchedBy }, requested,
    { worked: run.status === runStatus.key.completed, failure: loginFailure, modelRefused, resetsAt: run.harnessStop?.resetsAt });
  const tried = (at: number): TriedEntry | null => entry === null || row.harness === null ? null : { entry: entry.id, at, version: entry.login.version,
    reason: loginFailure === null ? modelRefusedHere(row.harness, requested?.model ?? '') : loginFailed(row.harness, entry.kind, loginFailure) };
  return { row, unmet, status, update, errorCode, context, settled, fallbackRunId, tried };
});
