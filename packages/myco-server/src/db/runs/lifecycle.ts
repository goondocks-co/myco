import type { LoginKind } from '@goondocks/myco-shared/agents-list';
import { HARNESS_MEMBER_ID } from '../../constants.js';
import { emit } from '../../telemetry.js';
import { CANCELLABLE_RUN_STATUSES, LIVE_RUN_STATUSES } from '../run-statuses.js';
import type { LoginVersion } from '../agents/health.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { RunControlRefusalCode } from '@goondocks/myco-shared/run-control';
import { requestedProfile, type ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import type { RelationalStore } from '../../core/adapters.js';
import type { MaterialRead } from '../../core/material-pages.js';
import type { RunErrorCode } from '../../core/reader-codes.js';
import type { ProjectKey } from '../../read/scope.js';
import { RUN_COLUMNS } from './run-columns.js';
import { runDeadlineSql, SQL_NOW_MS } from '../../core/run-deadline.js';
import { contextValue, DISPATCH_ACTOR_SQL } from '../run-context.js';
import { RUN_CONTEXT_OBJECT_SQL } from './queue.js';
import { commit, first, read, readSet, write, type BindValue, type Statement } from '../index.js';
import { shapedStatements } from './statement-shapes.js';
import { runNotRetiring } from './evidence-schema.js';

/** Where a run's context keeps how far its attempt has read its paged material. */
export const RUN_MATERIAL_READ_KEY = 'materialRead';

const materialReadWrite = write<[read: string, project: string, run: string, token: string]>({ name: 'runs.materialRead', sql:
  `UPDATE agent_runs SET run_context = json_set(${RUN_CONTEXT_OBJECT_SQL}, '$.${RUN_MATERIAL_READ_KEY}', json(?1))
   WHERE project_id = ?2 AND id = ?3 AND dispatched_by = ?4` });

/** Record how far the attempt has read, in the one place the run keeps it; a later read replaces it, so it stays one small value. */
export async function recordMaterialRead(db: RelationalStore, projectId: string, runId: string, read: MaterialRead): Promise<void> {
  await commit(db, materialReadWrite.bind(JSON.stringify(read), projectId, runId, read.tokenId));
}

export const RUN_UPDATE_COLUMNS = [
  'status', 'task', 'instruction', 'harness', 'provider', 'model', 'session_ref',
  'resumable', 'resume_status', 'resume_mode', 'resumed_at', 'resume_attempts',
  'checkpoints', 'usage_data', 'completed_at', 'tokens_used', 'cost_usd',
  'actual_cost_usd', 'estimated_cost_usd', 'cost_source', 'cost_data',
  'actions_taken', 'error', 'run_context', 'dry_run', 'reasoning_level',
  'execution_overrides',
] as const;
type RunUpdateColumn = (typeof RUN_UPDATE_COLUMNS)[number];

/** Columns a run update may never set, named so the gate reads the same list the code does. */
export const RUN_IMMUTABLE_COLUMNS = ['project_id', 'id', 'agent_id', 'dispatched_by'] as const;

export type RunUpdate = Partial<Record<RunUpdateColumn, string | number | null>>;

export interface RunRow {
  harness: string | null;
  id: string;
  agentId: string;
  task: string | null;
  status: string;
  /** The parameters the run's dispatch named, as the runtime's claim recorded them; the run routes that serve one task read the session it names from here. */
  runContext: string | null;
  startedAt: number | null;
  resumedAt: number | null;
  completedAt: number | null;
  error: string | null;
  checkpoints: string | null;
  resumable: number;
  resumeStatus: string | null;
  resumeAttempts: number;
  dryRun: number;
  /** The model the run's claim named, or null. */
  model: string | null;
  dispatchedBy: string | null;
  /** When the worker holding this run stops holding it, or null for a run no worker claimed. */
  leaseExpiresAt: number | null;
}

const RUN_SELECT = `SELECT ${RUN_COLUMNS} FROM agent_runs WHERE project_id = ?1 AND id = ?2 AND ${runNotRetiring('?1', '?2')}`;

const runRead = read<[project: string, run: string], RunRow>({ name: 'runs.getRun', sql: RUN_SELECT });

/** One run a reader may reach: a run being retired is not found. */
export async function getRun(db: RelationalStore, scope: ProjectKey, runId: string): Promise<RunRow | null> {
  const [rows] = await readSet(db, runRead.bind(scope.projectId, runId));
  return rows[0] ?? null;
}

interface ClaimedLoginRow { entryId: string | null; loginId: string | null; loginVersion: string | null; sealed: number; runnerId: string | null; kind: LoginKind | null; sealedName: string | null; agentVersion: string | null }
const workerExecution = read<[project: string, run: string, attempt: string], ClaimedLoginRow & { execution_overrides: string | null }>({ name: 'runs.workerExecution', sql:
  `SELECT r.execution_overrides,r.entry_id AS entryId,r.login_id AS loginId,r.login_version AS loginVersion,r.runner_payer='stored' AS sealed,r.leased_runner_id AS runnerId,r.login_kind AS kind,
      l.sealed_name AS sealedName,(SELECT a.agent_version FROM agent_run_attempts a WHERE a.project_id=r.project_id AND a.run_id=r.id AND a.attempt_id=r.dispatched_by) AS agentVersion
    FROM agent_runs r LEFT JOIN logins l ON l.id=r.login_id WHERE r.project_id = ?1 AND r.id = ?2 AND r.status = '${runStatus.key.running}' AND r.dispatched_by = ?3` });

/** The entry an attempt was taken on: null for one taken before entries were recorded. */
export interface AttemptEntry { id: string; kind: LoginKind | null; login: LoginVersion; runner: string; agentVersion: string | null }

/** Read the requested profile and the entry only for the dispatched attempt ending its lease. */
export async function getWorkerExecution(db: RelationalStore, scope: ProjectKey, runId: string, dispatchedBy: string): Promise<{ profile: ExecutionProfile | null; entry: AttemptEntry | null }> {
  const [[row]] = await readSet(db, workerExecution.bind(scope.projectId, runId, dispatchedBy));
  const entry = row === undefined || row.entryId === null || row.loginId === null || row.runnerId === null ? null
    : { id: row.entryId, kind: row.kind, runner: row.runnerId, agentVersion: row.agentVersion,
      login: { login: row.loginId, runner: row.sealed === 1 ? '' : row.runnerId, version: row.loginVersion ?? '', sealedName: row.sealedName } };
  return { profile: requestedProfile(row?.execution_overrides), entry };
}

/** A run row with the Project it belongs to: what a read keyed by credential answers; a credential spans every Project of its Deployment. */
export type HeldRun = RunRow & { projectId: string };

const controlRefusalReceipt = shapedStatements<Statement<BindValue[], { refusalId: string }, 'write'>>();
const openCredentialRuns = read<[token: string], { projectId: string; id: string }>({ name: 'runs.openOfCredential', sql: `SELECT project_id AS projectId, id FROM agent_runs WHERE dispatched_by = ?1 AND ${LIVE_RUN_STATUSES}` });

/** Record a server refusal receipt for the unique open run dispatched under this credential, and only where that is `admitted` once a request was admitted to one. */
export async function recordRunControlRefusal(db: RelationalStore, tokenId: string, code: RunControlRefusalCode, admitted?: ProjectKey & { id: string }): Promise<string | null> {
  const key = `runControlRefusals.${code}`;
  // A non-object context is retained verbatim under unparsedRunContext.
  // One receipt per code bounds the record; repeated refusals of that code share it.
  const receipt = controlRefusalReceipt(code.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase()), shape => write<BindValue[], { refusalId: string }>({ name: `runs.controlRefusal.${shape}`, sql: `UPDATE agent_runs SET run_context = json_set(${RUN_CONTEXT_OBJECT_SQL}, '$.${key}',
      CASE WHEN ${contextValue(`${key}.tokenId`)} = ? THEN ${contextValue(key)} ELSE json(?) END)
    WHERE project_id = ? AND id = ? AND dispatched_by = ? AND ${LIVE_RUN_STATUSES}
      AND (SELECT COUNT(*) FROM agent_runs WHERE dispatched_by = ? AND ${LIVE_RUN_STATUSES}) = 1
    RETURNING ${contextValue(`${key}.id`)} AS refusalId` }));
  const [open] = await readSet(db, openCredentialRuns.bind(tokenId));
  if (open.length !== 1) return null;
  const run = open[0]!;
  if (admitted !== undefined && (run.projectId !== admitted.projectId || run.id !== admitted.id)) return null;
  const row = await first(db, receipt.bind(tokenId, JSON.stringify({ tokenId, code, id: crypto.randomUUID() }), run.projectId, run.id, tokenId, tokenId));
  return row?.refusalId ?? null;
}

/** The session a run's recorded context names, or null when it names none. */
export function sessionNamedByRun(run: RunRow): string | null {
  if (run.runContext === null) return null;
  try {
    const parsed: unknown = JSON.parse(run.runContext);
    const value = typeof parsed === 'object' && parsed !== null ? (parsed as { session_id?: unknown }).session_id : undefined;
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** The dispatch credential and admission clock carried into an atomic runtime write. */
export interface RunCaller { tokenId: string; now: number; deadline: number; clock?: () => number; refusalId?: string; /** The attempt admitted (`attemptOf`), where the caller was admitted to one. */ attempt?: number }

const remainingRead = read<[project: string, run: string], { remaining: number }>({ name: 'runs.remainingMs', sql: `SELECT MAX(0, ${runDeadlineSql()} - ${SQL_NOW_MS}) AS remaining FROM agent_runs WHERE project_id = ?1 AND id = ?2` });

/** The current attempt's remaining authority, measured by the database clock. */
export async function runRemainingMs(db: RelationalStore, scope: ProjectKey, runId: string): Promise<number> {
  const [[row]] = await readSet(db, remainingRead.bind(scope.projectId, runId));
  if (row === undefined) throw new Error('launch holds no run');
  return row.remaining;
}

interface LiveRunRef {
  projectId: string;
  id: string;
  task: string | null;
  status: string;
  startedAt: number | null;
  runContext: string | null;
  dispatchedBy: string | null;
}

const liveRuns = read<[limit: number], LiveRunRef>({ name: 'runs.liveAcrossProjects', sql: `SELECT project_id AS projectId, id, task, status, started_at AS startedAt,
    run_context AS runContext, dispatched_by AS dispatchedBy
  FROM agent_runs WHERE ${LIVE_RUN_STATUSES}
  ORDER BY started_at ASC, id ASC LIMIT ?1` });

export async function listLiveRunsAcrossProjects(db: RelationalStore, limit: number): Promise<LiveRunRef[]> {
  const [rows] = await readSet(db, liveRuns.bind(limit));
  return rows;
}

/** A live run whose runtime went away is failed exactly once; a run that landed terminal on its own in the meantime is left as it landed. */
const failStale = write<[now: number, error: string, code: string, project: string, run: string], { id: string }>({ name: 'runs.failStale', sql:
  `UPDATE agent_runs SET status = '${runStatus.key.failed}', completed_at = ?1, error = ?2, error_code = ?3
   WHERE project_id = ?4 AND id = ?5 AND ${LIVE_RUN_STATUSES} RETURNING id` });

export async function failStaleRun(db: RelationalStore, scope: ProjectKey, runId: string, now: number, error: string, errorCode: RunErrorCode): Promise<boolean> {
  const [result] = await commit(db, failStale.bind(now, error, errorCode, scope.projectId, runId));
  return result.results.length === 1;
}

/** The code and message on a run stopped by a signed-in member. */
export const RUN_CANCELLED = 'run_cancelled';

type Cancellation = [project: string, run: string, member: string, admin: number, now: number];
const cancellable = `project_id = ?1 AND id = ?2 AND ${CANCELLABLE_RUN_STATUSES}
   AND EXISTS (SELECT 1 FROM members m WHERE m.id = ?3 AND m.revoked_at IS NULL)
   AND (${DISPATCH_ACTOR_SQL} = ?3 OR (?4 = 1 AND EXISTS (SELECT 1 FROM members m WHERE m.id = ?3 AND m.role = 'admin' AND m.revoked_at IS NULL)))`;

/** The credential a cancellable run holds. It runs before the cancel in the same commit, while the run still matches. */
const retireCancellation = write<[...Cancellation, harness: string], { id: string }>({ name: 'runs.retireCancellation', sql:
  `UPDATE member_credentials SET revoked_at = ?5, revoked_by = ?6
   WHERE member_id = ?6 AND revoked_at IS NULL AND id = (SELECT dispatched_by FROM agent_runs WHERE ${cancellable})
   RETURNING id` });

const cancelWrite = write<[...Cancellation, error: string, code: string], { displaced: string | null }>({ name: 'runs.cancel', sql:
  `UPDATE agent_runs SET status = '${runStatus.key.failed}', completed_at = ?5, error = ?6, error_code = ?7, lease_expires_at = NULL, held_by = NULL
   WHERE ${cancellable}
   RETURNING dispatched_by AS displaced` });

/**
 * End one in-flight run at the writer. A member may end only a request whose
 * persisted dispatch names them; an administrator may end any request. The
 * actor, live membership, Project and live status are checked by the update,
 * and the run's credential is retired in the same commit.
 */
export async function cancelRun(
  db: RelationalStore, scope: ProjectKey, runId: string,
  actor: { memberId: string; admin: boolean }, now: number,
): Promise<{ displaced: string | null } | null> {
  const target: Cancellation = [scope.projectId, runId, actor.memberId, actor.admin ? 1 : 0, now];
  const [retired, result] = await commit(db, retireCancellation.bind(...target, HARNESS_MEMBER_ID),
    cancelWrite.bind(...target, 'Cancelled by a member', RUN_CANCELLED));
  const cancelled = result.results[0] ?? null;
  if (cancelled?.displaced) emit({ kind: 'credential_revoked', tokenId: cancelled.displaced, revokedBy: HARNESS_MEMBER_ID, revoked: retired.results.length === 1 });
  return cancelled;
}
