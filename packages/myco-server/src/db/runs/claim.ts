import { IMPORTED_AGENT_SOURCE } from '../../constants.js';
import { IN_FLIGHT_RUN_STATUSES, LIVE_RUN_STATUSES, UNCLAIMED_RUN_STATUSES } from '../run-statuses.js';
import { admitClaimedEntry, type LoginVersion } from '../agents/health.js';
import { RUNNER_TAKES_WORK } from '../runners/registration.js';
import { healthRunner, loginPays, signInSource } from '../../core/agent-list.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { runFallbackText } from '@goondocks/myco-shared/runner-fleet';
import { PLAN_ASSIGNMENT_CHANGED, planAssignmentTombstoned } from '../sessions/deletion-plan-assignments.js';
import { DELETED_RUN_CONTEXT_SQL, DELETED_RUN_SKIP, referenceValue, runTargetDeletedSql } from '../sessions/deletion-references.js';
import { learningClaimAdmission, cardClaimAdmission } from '../learning/admission.js';
import { storedQueueHold } from './queue.js';
import { CREDENTIAL_INSERT_SQL } from './claim-companions.js';
import { observedRevisionPredicate } from '../settings/leaves.js';
import type { ClaimForm, WorkerClaim } from '../../core/worker-claim.js';
import { liveCountSql, RUN_ADMISSION_READY_SQL } from './live.js';
import { resolvedConcurrency, type DispatchLimits } from '../../core/limits.js';

/** One resolved Deployment limit and one task limit, re-read from maintained counts inside each admitted write. */
const CONCURRENCY_ADMISSION_SQL = `AND ${RUN_ADMISSION_READY_SQL}
  AND (? IS NULL OR ${liveCountSql('fleet', "''", '?', '?')} < ?)
  AND (? IS NULL OR ${liveCountSql('task', '?', '?', '?')} < ?)`;

const QUEUED_CLAIM_HEAD_SQL = `EXISTS(SELECT 1 FROM task_due d WHERE d.project_id=agent_runs.project_id AND d.run_id=agent_runs.id AND d.claimable=1)`;

function concurrencyParams(projectId: string, task: string | null, runId: string, limits: DispatchLimits) {
  const { value } = resolvedConcurrency(limits);
  return [value, projectId, runId, value, limits.task_concurrent_runs, task, projectId, runId, task, limits.task_concurrent_runs];
}

import { assertion, commit, read, readSet, refusalCode, refused, write, type Bound } from '../index.js';
import { CLAIM_SELECTION_REFUSED } from './claim-refusals.js';
import { claimedMembersCurrent, type CurationMember } from '../spores/curation-work.js';
import { prepareBound } from '../kernel/statement.js';
import type { RelationalStore, PreparedStatement } from '../../core/adapters.js';
import type { ProjectKey } from '../../read/scope.js';
import { memberWriteStore, type MemberWriteActor } from '../../auth/member-write-store.js';
import { runOriginSql, DISPATCH_ACTOR_SQL } from '../run-context.js';
import { admissionForTask, CURATION_TASK, isCurationPreview } from '../../core/task-catalogue.js';
import { settingsWriter } from '../../core/settings.js';
import { PROJECT_WORK_SQL, CAPABILITY_ON_SQL } from '../../db/settings/admission.js';
import { budgetClaimPredicate } from './budget-policy.js';
import { runDeadlineSql, preparationAllowanceSql, SQL_NOW_MS } from '../../core/run-deadline.js';
import { runnerWriteRefusal } from '../../auth/write-authority-store.js';
import { runnerCredentialAuthority, RUNNER_WRITE_REFUSED } from '../runners/credentials.js';
import { runParentLive } from './run-parent.js';
import type { WorkerPrincipal } from '../../core/worker-lease.js';
import { REPOSITORY_PREPARATION_TIMEOUT_MS } from '@goondocks/myco-shared/repository';
import { INPUT_UNCHANGED, SCHEDULE_ACTOR_SQL, SCHEDULE_ENTRY_SQL } from '../schedule-entry.js';
import { UNATTRIBUTED_DISPATCH_ACTOR, skipContext, type RunInsert, type RunningRunRef, type RunAdmissionGate, type ClaimOutcome, type ActorCeiling, type WriteAdmission, type DispatchRecord, type QueuedRecord, type QueuedRunEnd, type ClaimCandidate, type ClaimedRunRow, type PulledCandidate, type ClaimedInput } from '../../core/runs.js';
import { type RunCaller } from './lifecycle.js';
import { type AgentIdentity } from './state.js';
const CLAIM_SQL = `INSERT INTO agent_runs
    (project_id, id, agent_id, task, instruction, harness, provider, model, status, dry_run, started_at, run_context, dispatched_by,origin)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, '${runStatus.key.running}', ?, ?, ?, ?,'manual'
   WHERE NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND id = ?)`;

// The legacy caller launches with its dispatch-time context, and claim returns no replacement context.
const CLAIM_DISPATCHED_SQL = `UPDATE agent_runs
   SET status = '${runStatus.key.running}', harness = ?, instruction = COALESCE(?, instruction), provider = COALESCE(provider, ?), model = COALESCE(model, ?),
       started_at = COALESCE(started_at, ?), held_by = NULL
 WHERE project_id = ? AND id = ? AND ${UNCLAIMED_RUN_STATUSES} AND dispatched_by = ? AND task IS ? AND NOT ${runTargetDeletedSql('agent_runs')}
   AND NOT (${planAssignmentTombstoned('agent_runs')}) AND ${referenceValue({ column: 'dispatch_spec', path: PLAN_ASSIGNMENT_CHANGED })} IS NOT 1`;

const NOT_THE_RUN_ADMITTED = '(? IS NULL OR id != ?)';

const ACTOR_ENTRY_SQL = `task = ? AND status != '${runStatus.key.skipped}'
       AND COALESCE(queued_at, started_at) >= ? AND ${DISPATCH_ACTOR_SQL} = ?`;

const ACTOR_PROJECT_SQL = '(? IS NULL OR project_id = ?)';

const ACTOR_CEILING_WHERE = `
   AND (? IS NULL OR (SELECT COUNT(*) FROM agent_runs WHERE ${ACTOR_ENTRY_SQL} AND ${ACTOR_PROJECT_SQL} AND ${NOT_THE_RUN_ADMITTED}) < ?)`;

function actorCeilingParams(runId: string, ceiling: ActorCeiling | undefined): (string | number | null)[] {
  return ceiling === undefined ? [null, null, null, null, null, null, runId, runId, null] : [ceiling.perDay, ceiling.task, ceiling.sinceMs, ceiling.actor, ceiling.projectId ?? null, ceiling.projectId ?? null, runId, runId, ceiling.perDay];
}

const projectAdmissionWhereSql = (preview = '0'): string => ` AND ${PROJECT_WORK_SQL} AND (? IS NULL OR ${preview} OR ${CAPABILITY_ON_SQL})`;
const PROJECT_ADMISSION_WHERE = projectAdmissionWhereSql();

function projectAdmissionParams(scope: ProjectKey, capability?: string | null): (string | null)[] {
  return [scope.projectId, capability ?? null, scope.projectId, capability ?? null];
}

const admissionWhereSql = (preview?: string): string => `
   ${CONCURRENCY_ADMISSION_SQL}
   AND (? IS NULL OR (SELECT COUNT(*) FROM agent_runs INDEXED BY idx_agent_runs_task_started WHERE task = ? AND provider IS NOT 'direct' AND ${NOT_THE_RUN_ADMITTED} AND started_at IS NOT NULL AND started_at >= ?) < ?)
   AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND task = ? AND ${IN_FLIGHT_RUN_STATUSES} AND id != ?))${ACTOR_CEILING_WHERE}
${projectAdmissionWhereSql(preview)}`;
const ADMISSION_WHERE = admissionWhereSql();

export const RUN_SESSION_TOMBSTONED = refusalCode('run_session_tombstoned');
const isRefusedSession = (error: unknown) => refused(error, RUN_SESSION_TOMBSTONED);

const inputSessionAvailable = assertion<[project: string, task: string | null, context: string | null, dispatch: string | null]>({
  name: 'runs.inputSessionAvailable', refusal: RUN_SESSION_TOMBSTONED,
  when: `NOT EXISTS (SELECT 1 FROM (SELECT ?1 AS project_id, ?2 AS task, ?3 AS run_context, ?4 AS dispatch_spec,
    NULL AS subject, NULL AS session_ref) target WHERE (${runTargetDeletedSql('target')} OR ${planAssignmentTombstoned('target')}))`,
});
export const runInputSessionAvailable = (project: string, task: string | null, context: string | null, dispatch: string | null = null) =>
  inputSessionAvailable.bind(project, task, context, dispatch);

const queuedSessionAvailable = assertion<[project: string, run: string]>({
  name: 'runs.queuedSessionAvailable', refusal: RUN_SESSION_TOMBSTONED,
  when: `NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id=?1 AND id=?2 AND ${runTargetDeletedSql('agent_runs')})`,
});
const queuedSessionDeleted = read<[project: string, run: string], { id: string }>({
  name: 'runs.queuedSessionDeleted', sql: `SELECT id FROM agent_runs WHERE project_id=?1 AND id=?2 AND status='${runStatus.key.queued}'
    AND ${runTargetDeletedSql('agent_runs')}`,
});
export async function queuedRunSessionDeleted(db: RelationalStore, project: string, run: string): Promise<boolean> {
  return (await readSet(db, queuedSessionDeleted.bind(project, run)))[0].length > 0;
}

async function writeDispatchRecord(db: RelationalStore, statement: Bound, admission?: { actor?: MemberWriteActor; setup?: Bound[] }, guards: Bound[] = []): Promise<boolean> {
  const statements = [...guards, ...(admission?.setup ?? []), statement];
  const store = admission?.actor === undefined ? db : memberWriteStore(db, admission.actor.memberId, admission.actor.authority);
  const results = await commit(store, ...statements);
  return results[results.length - 1]!.results.length === 1;
}

export const NO_LIMITS: DispatchLimits = { concurrent_runs: null, task_concurrent_runs: null, task_runs_per_hour: null, fleet: null };

function admissionParams(scope: ProjectKey, task: string | null, runId: string, admission: WriteAdmission | undefined): (string | number | null)[] {
  const l = admission?.limits ?? NO_LIMITS;
  const hourStart = (admission?.now ?? 0) - 3_600_000;
  const single = admission?.singleFlight === true ? task : null;
  const gate = task === null ? null : admissionForTask(task);
  const capability = gate === null ? admission?.capability : gate.kind === 'capability' ? gate.capability : null;
  return [
    ...concurrencyParams(scope.projectId, task, runId, l),
    l.task_runs_per_hour, task, runId, runId, hourStart, l.task_runs_per_hour,
    single, scope.projectId, task, runId,
    ...actorCeilingParams(runId, admission?.ceiling),
    ...projectAdmissionParams(scope, capability),
  ];
}

const RECORD_DISPATCH_SQL = `INSERT INTO agent_runs
    (project_id, id, agent_id, task, instruction, provider, model, status, dry_run, started_at, run_context, dispatched_by, dispatch_spec,origin)
  SELECT ?, ?, ?, ?, ?, ?, ?, '${runStatus.key.pending}', ?, ?, ?, ?, ?, (SELECT ${runOriginSql()} FROM (SELECT NULL AS origin,? AS dispatch_spec))
   WHERE NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND id = ?)${ADMISSION_WHERE} RETURNING id`;

const RUN_REF_SQL = `SELECT id, task, started_at AS startedAt, resumed_at AS resumedAt FROM agent_runs
   WHERE project_id = ? AND id = ?`;

const RUNNING_SQL = `SELECT id, task, started_at AS startedAt, resumed_at AS resumedAt FROM agent_runs
   WHERE project_id = ? AND task = ? AND status = '${runStatus.key.running}'
     AND COALESCE(resumed_at, started_at) > ?
   ORDER BY COALESCE(resumed_at, started_at) DESC LIMIT 1`;

export async function recordDispatch(db: RelationalStore, scope: ProjectKey, record: DispatchRecord, admission?: WriteAdmission): Promise<boolean> {
  const statement = recordDispatchWrite.bind(scope.projectId, record.id, record.agentId, record.task, record.instruction ?? null, record.provider, record.model, record.dryRun === true ? 1 : 0, record.startedAt, record.runContext, record.dispatchedBy, record.dispatchSpec ?? null, record.dispatchSpec ?? null, scope.projectId, record.id, ...admissionParams(scope, record.task, record.id, admission));
  return writeDispatchRecord(db, statement, admission, [runInputSessionAvailable(scope.projectId, record.task, record.runContext, record.dispatchSpec ?? null)]);
}

/** The run as one that did not take it is told of it, or null where the Project holds none by that id. */
export async function runReference(db: RelationalStore, scope: ProjectKey, runId: string): Promise<RunningRunRef | null> {
  return (await readSet(db, runReferenceRead.bind(scope.projectId, runId)))[0][0] ?? null;
}

export async function claimRun(
  db: RelationalStore,
  scope: ProjectKey,
  row: RunInsert,
  guard: { taskName: string; admission: RunAdmissionGate; dispatchedOnly?: boolean; embeddingConfigured?: boolean; caller?: RunCaller },
  _now: number,
): Promise<ClaimOutcome> {
  const admission = admissionForTask(row.task ?? guard.taskName) ?? guard.admission;
  const capability = admission.kind === 'capability' ? admission.capability : null;
  const admissionRefusal = async (): Promise<ClaimOutcome | null> =>
    capability !== null && !(await settingsWriter(db).capabilityEnabled(scope.projectId, capability))
      ? { claimed: false, notAdmitted: capability } : null;
  const refused = await admissionRefusal();
  if (refused !== null) return refused;
  if (admission.kind === 'embedding' && guard.embeddingConfigured !== true) {
    return { claimed: false, noProvider: true };
  }
  const admissionValues = projectAdmissionParams(scope, capability);
  const failedClaim = async (): Promise<ClaimOutcome> => {
    const denied = await admissionRefusal();
    if (denied !== null) return denied;
    return { claimed: false, running: await runReference(db, scope, row.id) };
  };
  if (row.dispatchedBy !== null) {
    const caller = runCallerGuard(guard.caller, UNCLAIMED_RUN_STATUSES);
    const dispatched = (await commit(db, dispatchedClaims[Number(guard.caller !== undefined)]!.bind(row.harness, row.instruction, row.provider, row.model, row.startedAt, scope.projectId, row.id, row.dispatchedBy, row.task, ...caller.params, ...admissionValues)))[0];
    if (dispatched.results.length === 1) return { claimed: true };
  }
  if (guard.dispatchedOnly === true) return failedClaim();
  let result;
  try { [, result] = await commit(db, runInputSessionAvailable(scope.projectId, row.task, row.runContext), directClaimWrite.bind(scope.projectId, row.id, row.agentId, row.task, row.instruction, row.harness, row.provider, row.model, row.dryRun ? 1 : 0, row.startedAt, row.runContext, row.dispatchedBy, scope.projectId, row.id, ...admissionValues)); }
  catch (error) {
    if (!isRefusedSession(error)) throw error;
    return failedClaim();
  }

  if (result.results.length === 1) return { claimed: true };
  return failedClaim();
}

export async function getRunningRunForTask(db: RelationalStore, scope: ProjectKey, taskName: string, maxAgeSeconds: number, now: number): Promise<RunningRunRef | null> {
  const floor = now - maxAgeSeconds * 1000;
  const [rows] = await readSet(db, runningTaskRead.bind(scope.projectId, taskName, floor));
  return rows[0] ?? null;
}

export function ensureAgentWrite(agent: AgentIdentity, now: number): Bound {
  return agentIdentityWrite.bind(agent.id, agent.name, agent.provider, agent.model, agent.enabled ? 1 : 0, now, now);
}

/** The run is still its caller's to write, and the caller's credential unexpired by the later of the server's clock and the store's. */
export function runCallerGuard(caller: RunCaller | undefined, statuses = LIVE_RUN_STATUSES): { sql: string; params: (string | number)[] } {
  if (caller === undefined) return { sql: '', params: [] };
  return {
    sql: ` AND dispatched_by = ? AND ${statuses} AND (lease_expires_at IS NULL OR lease_expires_at > ${SQL_NOW_MS}) AND ? > ${SQL_NOW_MS}
      AND ${runDeadlineSql()} > ${SQL_NOW_MS} AND ${runParentLive()}
      AND EXISTS (SELECT 1 FROM member_credentials c JOIN members m ON m.id = c.member_id
        WHERE c.id = ? AND c.revoked_at IS NULL AND c.expires_at > MAX(?, ${SQL_NOW_MS}) AND m.revoked_at IS NULL)`,
    params: [caller.tokenId, caller.deadline, caller.tokenId, caller.clock?.() ?? caller.now],
  };
}

const RUN_INSIDE_BOUND_SQL = `SELECT 1 AS one FROM agent_runs
  WHERE ${LIVE_RUN_STATUSES} AND started_at IS NOT NULL
    AND ? < started_at + COALESCE(json_extract(run_context, '$.timeoutSeconds'), ?) * 1000 + ${preparationAllowanceSql()} + ?
  LIMIT 1`;

export async function hasRunInsideBound(db: RelationalStore, now: number, defaultTimeoutSeconds: number, marginMs: number): Promise<boolean> {
  return (((await readSet(db, insideBoundRead.bind(now, defaultTimeoutSeconds, marginMs)))[0][0] ?? null)) !== null;
}

const RECORD_QUEUED_SQL = `INSERT INTO agent_runs
    (project_id, id, agent_id, task, instruction, provider, model, status, dry_run, queued_at, held_by, dispatch_spec, run_context,origin)
  SELECT ?, ?, ?, ?, ?, ?, ?, '${runStatus.key.queued}', ?, ?, ?, ?, ?, (SELECT ${runOriginSql()} FROM (SELECT NULL AS origin,? AS dispatch_spec))
   WHERE NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND id = ?)
   AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND task = ? AND ${IN_FLIGHT_RUN_STATUSES}))${ACTOR_CEILING_WHERE}${PROJECT_ADMISSION_WHERE} RETURNING id`;

export async function recordQueued(db: RelationalStore, scope: ProjectKey, record: QueuedRecord, options: { singleFlight?: boolean; ceiling?: ActorCeiling; actor?: MemberWriteActor; setup?: Bound[] } = {}): Promise<boolean> {
  const gate = admissionForTask(record.task);
  const statement = queueRecordWrite.bind(scope.projectId, record.id, record.agentId, record.task, record.instruction ?? null, record.provider, record.model, record.dryRun === true ? 1 : 0, record.queuedAt, storedQueueHold(record.heldBy), record.dispatchSpec, record.runContext ?? null, record.dispatchSpec, scope.projectId, record.id, options.singleFlight === true ? record.task : null, scope.projectId, record.task, ...actorCeilingParams(record.id, options.ceiling), ...projectAdmissionParams(scope, gate?.kind === 'capability' && !(isCurationPreview(record.task, { dryRun: record.dryRun }) && options.actor?.authority === 'admin') ? gate.capability : null));
  return writeDispatchRecord(db, statement, options, [runInputSessionAvailable(scope.projectId, record.task, record.runContext ?? null, record.dispatchSpec)]);
}

const LAUNCH_QUEUED_SQL = `UPDATE agent_runs
   SET status = '${runStatus.key.pending}', dispatched_by = ?, started_at = ?, run_context = ?, instruction = COALESCE(?, instruction),
       provider = COALESCE(?, provider), model = COALESCE(?, model), held_by = NULL
 WHERE project_id = ? AND id = ? AND status = '${runStatus.key.queued}' AND task = ?${ADMISSION_WHERE} RETURNING id`;

export async function launchQueued(db: RelationalStore, scope: ProjectKey, runId: string, launch: { task: string; dispatchedBy: string; startedAt: number; runContext: string | null; instruction?: string | null; provider: string | null; model: string | null }, admission?: WriteAdmission): Promise<boolean> {
  const statement = launchQueuedWrite.bind(launch.dispatchedBy, launch.startedAt, launch.runContext, launch.instruction ?? null, launch.provider, launch.model, scope.projectId, runId, launch.task, ...admissionParams(scope, launch.task, runId, admission));
  return writeDispatchRecord(db, statement, admission, [queuedSessionAvailable.bind(scope.projectId, runId), runInputSessionAvailable(scope.projectId, launch.task, launch.runContext)]);
}

const RETURN_TO_QUEUE_SQL = `UPDATE agent_runs
   SET status = '${runStatus.key.queued}', held_by = ?, dispatch_spec = ?, dispatched_by = ?,
       queued_at = COALESCE(queued_at, started_at, ?)
 WHERE project_id = ? AND id = ? AND status = '${runStatus.key.pending}' RETURNING id`;

export async function returnToQueue(
  db: RelationalStore, scope: ProjectKey, runId: string,
  hold: { heldBy: string; dispatchSpec: string; credential: string | null; now: number },
): Promise<boolean> {
  const result = (await commit(db, returnQueuedWrite.bind(storedQueueHold(hold.heldBy), hold.dispatchSpec, hold.credential, hold.now, scope.projectId, runId)))[0];
  return result.results.length === 1;
}

export async function restoreDispatchCredential(db: RelationalStore, scope: ProjectKey, runId: string, tokenId: string): Promise<boolean> {
  const result = (await commit(db, dispatchCredentialWrite.bind(tokenId, scope.projectId, runId)))[0];
  return result.results.length === 1;
}

export async function skipQueued(db: RelationalStore, scope: ProjectKey, runId: string, now: number, reason: string): Promise<QueuedRunEnd> {
  const row = ((await commit(db, skipQueuedWrite.bind(now, skipContext(reason), scope.projectId, runId, reason === DELETED_RUN_SKIP ? 1 : 0)))[0].results[0] ?? null);
  return { applied: row !== null, displaced: row?.displaced ?? null };
}

function pulledClaimPredicate(pull: PulledCandidate, admission: WriteAdmission): { sql: string; params: unknown[] } {
  const money = admission.budget===undefined ? {sql:'1',params:[]} : budgetClaimPredicate(admission.budget,admission.now);
  return {
    sql: `EXISTS (SELECT 1 FROM (SELECT ? AS project_id, ? AS id, ? AS task, 'automatic' AS origin) agent_runs
      WHERE NOT EXISTS (SELECT 1 FROM agent_runs existing WHERE existing.project_id = ? AND existing.id = ?)
        AND NOT EXISTS (SELECT 1 FROM agent_runs flight INDEXED BY idx_agent_runs_task_live
          WHERE flight.task = ? AND flight.${IN_FLIGHT_RUN_STATUSES} AND flight.subject = ?)
       ${ADMISSION_WHERE} AND ${money.sql} AND (${admission.settingsGuard === undefined ? '1' : observedRevisionPredicate({}, true).sql}))`,
    params: [pull.projectId, pull.id, pull.task, pull.projectId, pull.id, pull.task, pull.subject,
      ...admissionParams({ projectId: pull.projectId }, pull.task, pull.id, admission), ...money.params, ...(admission.settingsGuard === undefined ? [] : [JSON.stringify(admission.settingsGuard)])],
  };
}

export function workerClaimPredicate(candidate: ClaimCandidate, admission: WriteAdmission): { sql: string; params: unknown[] } {
  const money = admission.budget===undefined ? {sql:'1',params:[]} : budgetClaimPredicate(admission.budget,admission.now);
  return {
    sql: `EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND id = ? AND status = '${runStatus.key.queued}' AND task = ? AND dispatched_by IS NULL AND NOT ${runTargetDeletedSql('agent_runs')} AND ${QUEUED_CLAIM_HEAD_SQL}${admissionWhereSql(`(task='${CURATION_TASK}' AND dry_run=1)`)} AND ${money.sql} AND (${admission.settingsGuard === undefined ? '1' : observedRevisionPredicate({}, true).sql}))`,
    params: [candidate.projectId, candidate.id, candidate.task, ...admissionParams({ projectId: candidate.projectId }, candidate.task, candidate.id, admission), ...money.params, ...(admission.settingsGuard === undefined ? [] : [JSON.stringify(admission.settingsGuard)])],
  };
}

export function workerClaimAdmission(candidate: ClaimCandidate, admission: WriteAdmission, worker: WorkerPrincipal, now: number): { sql: string; params: unknown[] } {
  const authority = workerClaimPredicate(candidate, admission);
  const gate = runnerClaimGate(worker, now);
  return { sql: `${authority.sql} AND ${gate.sql}`, params: [...authority.params, ...gate.params] };
}

function runnerClaimGate(worker: WorkerPrincipal, now: number): { sql: string; params: unknown[] } {
  return {
    sql: `${RUNNER_TAKES_WORK('?')}
      AND NOT EXISTS (SELECT 1 FROM agent_runs held INDEXED BY idx_agent_runs_runner_lease
        WHERE held.leased_runner_id = ? AND held.status = '${runStatus.key.running}' AND held.lease_expires_at > ?)`,
    params: [worker.runnerId, worker.runnerId, now],
  };
}

export function claimedInputWrite(
  scope: ProjectKey, runId: string, dispatchedBy: string, input: ClaimedInput, timeoutSeconds: number,
): Bound {
  return claimInputWrite.bind(input.instruction, timeoutSeconds, JSON.stringify({ ...input.context, input_hash: input.inputHash, counts: input.counts, checkout: input.repository ?? null, preparationTimeoutMs: input.repository === undefined ? 0 : REPOSITORY_PREPARATION_TIMEOUT_MS }), scope.projectId, runId, dispatchedBy);
}

export async function markRecordedLaunch(db: RelationalStore, runId: string): Promise<void> {
  (await commit(db, recordLaunchWrite.bind(runId)))[0];
}

export async function lastTaskEntryAt(db: RelationalStore, scope: ProjectKey, task: string, actor?: string): Promise<number | null> {
  const queries = actor === undefined
    ? [lastTaskEntries[0]!.bind(scope.projectId, task), lastTaskEntries[1]!.bind(scope.projectId, task, skipContext(INPUT_UNCHANGED))]
    : [...new Set([actor, UNATTRIBUTED_DISPATCH_ACTOR])].map(held => actorTaskEntry.bind(scope.projectId, task, held));
  const times = await Promise.all(queries.map(async query => (await readSet(db, query))[0][0]?.at ?? null));
  const entries = times.filter((at): at is number => at !== null);
  return entries.length === 0 ? null : Math.max(...entries);
}

export function lastTaskEntryQueries(
  scope: ProjectKey,
  task: string,
  actor?: string,
  columns?: { project: string; task: string },
): Array<{ sql: string; binds: unknown[] }> {
  const project = columns?.project ?? '?',
    taskColumn = columns?.task ?? '?';
  const identity = columns === undefined ? [scope.projectId, task] : [];
  if (actor !== undefined)
    return [...new Set([actor, UNATTRIBUTED_DISPATCH_ACTOR])].map((held) => ({
      sql: `SELECT COALESCE(queued_at, started_at) AS at FROM agent_runs INDEXED BY idx_agent_runs_schedule_entry
      WHERE project_id=${project} AND task=${taskColumn} AND ${SCHEDULE_ENTRY_SQL} AND ${SCHEDULE_ACTOR_SQL}=?
      ORDER BY COALESCE(queued_at,started_at) DESC LIMIT 1`,
      binds: [...identity, held],
    }));
  return [
    { predicate: `status != '${runStatus.key.skipped}'`, values: [] },
    { predicate: `status = '${runStatus.key.skipped}' AND run_context = ?`, values: [skipContext(INPUT_UNCHANGED)] },
  ].map(({ predicate, values }) => ({
    sql: `SELECT COALESCE(queued_at, started_at) AS at FROM agent_runs
      WHERE project_id = ${project} AND task = ${taskColumn} AND ${predicate} ${ACTOR_FILTER_SQL}
      ORDER BY COALESCE(queued_at, started_at) DESC LIMIT 1`,
    binds: [...identity, ...values, ...actorParams(actor)],
  }));
}

export async function deploymentTaskEntriesSince(db: RelationalStore, task: string, sinceMs: number, actor: string, projectId?: string): Promise<number> {
  const row = ((await readSet(db, taskEntriesRead.bind(task, sinceMs, actor, projectId ?? null, projectId ?? null)))[0][0] ?? null);
  return row?.c ?? 0;
}

export async function deploymentTaskCeilingWindow(db: RelationalStore, task: string, sinceMs: number, actor: string, perDay: number): Promise<{ used: number; pivotAt: number | null }> {
  const row = ((await readSet(db, ceilingWindowRead.bind(task, sinceMs, actor, Math.max(0, perDay))))[0][0] ?? null);
  const used = row?.used ?? 0;
  return { used, pivotAt: perDay > 0 && used >= perDay ? row?.pivot ?? null : null };
}

export async function deploymentLastTaskEntryAt(db: RelationalStore, task: string, actor: string): Promise<number | null> {
  const row = ((await readSet(db, lastDeploymentEntryRead.bind(task, actor)))[0][0] ?? null);
  return row?.at ?? null;
}

export async function deploymentLatestTaskRun(db: RelationalStore, task: string, sinceMs: number): Promise<{ status: string; error: string | null; at: number } | null> {
  const [rows] = await readSet(db, latestTaskRunRead.bind(task, sinceMs));
  return rows[0] ?? null;
}

export async function deploymentTaskRunTally(db: RelationalStore, task: string, sinceMs: number, actor: string): Promise<{ inFlight: number; completed: number; failed: number }> {
  const row = ((await readSet(db, taskTallyRead.bind(task, sinceMs, actor)))[0][0] ?? null);
  return row ?? { inFlight: 0, completed: 0, failed: 0 };
}

export function taskEntriesSql(project = '?', task = '?', actor?: string): string {
  return `SELECT COUNT(*) AS c FROM agent_runs ${actor === undefined ? '' : 'INDEXED BY idx_agent_runs_schedule_entry'} WHERE project_id = ${project} AND task = ${task} AND status != '${runStatus.key.skipped}'
    AND COALESCE(queued_at,started_at)>=? ${actor === undefined ? '' : `AND ${SCHEDULE_ACTOR_SQL} IN (?, '')`}`;
}

export async function taskEntriesSince(db: RelationalStore, scope: ProjectKey, task: string, sinceMs: number, actor?: string): Promise<number> {
  const row = ((await readSet(db, projectTaskEntries[Number(actor !== undefined)]!.bind(scope.projectId, task, sinceMs, ...(actor === undefined ? [] : [actor]))))[0][0] ?? null);
  return row?.c ?? 0;
}

export async function hasLiveTaskRunAnywhere(db: RelationalStore, task: string): Promise<boolean> {
  return (((await readSet(db, liveTaskAnywhereRead.bind(task)))[0][0] ?? null)) !== null;
}

export async function hasLiveTaskRun(db: RelationalStore, scope: ProjectKey, task: string): Promise<boolean> {
  return (((await readSet(db, liveTaskRead.bind(scope.projectId, task)))[0][0] ?? null)) !== null;
}

export async function recordSkipped(db: RelationalStore, scope: ProjectKey, record: { id: string; agentId: string; task: string; reason: string; at: number }): Promise<void> {
  (await commit(db, skippedRunWrite.bind(scope.projectId, record.id, record.agentId, record.task, record.at, record.at, skipContext(record.reason), scope.projectId, record.id)))[0];
}

const recordDispatchWrite = write<readonly unknown[], { id: string }>({ name: 'runs.recordDispatchWrite', sql: RECORD_DISPATCH_SQL });
const runReferenceRead = read<readonly unknown[], RunningRunRef>({ name: 'runs.runReferenceRead', sql: RUN_REF_SQL });
const dispatchedClaims = [false, true].map(called => write<readonly unknown[], { id: string }>({
  name: `runs.dispatchedClaim${called ? 'Caller' : 'Direct'}`, sql: CLAIM_DISPATCHED_SQL
    + runCallerGuard(called ? {tokenId:'',deadline:0,now:0} : undefined, UNCLAIMED_RUN_STATUSES).sql + PROJECT_ADMISSION_WHERE + ' RETURNING id' }));
const directClaimWrite = write<readonly unknown[], { id: string }>({ name: 'runs.directClaimWrite', sql: CLAIM_SQL + PROJECT_ADMISSION_WHERE + ' RETURNING id' });
const runningTaskRead = read<readonly unknown[], RunningRunRef>({ name: 'runs.runningTaskRead', sql: RUNNING_SQL });
const agentIdentityWrite = write<readonly unknown[], { id: string }>({ name: 'runs.agentIdentityWrite', sql: `INSERT INTO agents (id, name, provider, model, source, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'built-in', ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET source = excluded.source WHERE agents.source = '${IMPORTED_AGENT_SOURCE}'` });
const insideBoundRead = read<readonly unknown[], { one: number }>({ name: 'runs.insideBoundRead', sql: RUN_INSIDE_BOUND_SQL });
const queueRecordWrite = write<readonly unknown[], { id: string }>({ name: 'runs.queueRecordWrite', sql: RECORD_QUEUED_SQL });
const launchQueuedWrite = write<readonly unknown[], { id: string }>({ name: 'runs.launchQueuedWrite', sql: LAUNCH_QUEUED_SQL });
const returnQueuedWrite = write<readonly unknown[], { id: string }>({ name: 'runs.returnQueuedWrite', sql: RETURN_TO_QUEUE_SQL });
const dispatchCredentialWrite = write<readonly unknown[], { id: string }>({ name: 'runs.dispatchCredentialWrite', sql: `UPDATE agent_runs SET dispatched_by = ? WHERE project_id = ? AND id = ? AND status = '${runStatus.key.pending}' RETURNING id` });
const skipQueuedWrite = write<readonly unknown[], { displaced: string | null }>({ name: 'runs.skipQueuedWrite', sql: `UPDATE agent_runs SET status = '${runStatus.key.skipped}', completed_at = ?, run_context = CASE WHEN ${runTargetDeletedSql('agent_runs')} THEN ${DELETED_RUN_CONTEXT_SQL} ELSE ? END,
       instruction=CASE WHEN ${runTargetDeletedSql('agent_runs')} THEN NULL ELSE instruction END, held_by = NULL, dispatch_spec = NULL
       WHERE project_id = ? AND id = ? AND status = '${runStatus.key.queued}'
         AND (?=0 OR ${runTargetDeletedSql('agent_runs')})
     RETURNING dispatched_by AS displaced` });
const claimInputWrite = write<readonly unknown[], { id: string }>({ name: 'runs.claimInputWrite', sql: `UPDATE agent_runs SET instruction = ?, run_context = json_patch(json_patch(json_object('timeoutSeconds', ?), COALESCE(run_context, '{}')), ?) WHERE project_id = ? AND id = ? AND status = '${runStatus.key.running}' AND dispatched_by = ?` });
const recordLaunchWrite = write<readonly unknown[], { id: string }>({ name: 'runs.recordLaunchWrite', sql: `UPDATE agent_runs SET harness = 'record' WHERE id = ?` });
const lastTaskEntries = [`status != '${runStatus.key.skipped}'`, `status = '${runStatus.key.skipped}' AND run_context = ?`].map((predicate, i) =>
  read<readonly unknown[], { at: number }>({ name: `runs.lastTaskEntry${i === 0 ? 'Started' : 'Unchanged'}`, sql:
    `SELECT COALESCE(queued_at, started_at) AS at FROM agent_runs WHERE project_id=? AND task=? AND ${predicate}
      ORDER BY COALESCE(queued_at,started_at) DESC LIMIT 1` }));
const actorTaskEntry = read<[string,string,string], { at:number }>({ name:'runs.lastActorTaskEntry', sql:
  `SELECT COALESCE(queued_at, started_at) AS at FROM agent_runs INDEXED BY idx_agent_runs_schedule_entry
    WHERE project_id=? AND task=? AND ${SCHEDULE_ENTRY_SQL} AND ${SCHEDULE_ACTOR_SQL}=?
    ORDER BY COALESCE(queued_at,started_at) DESC LIMIT 1` });
const taskEntriesRead = read<readonly unknown[], { c: number }>({ name: 'runs.taskEntriesRead', sql: `SELECT COUNT(*) AS c FROM agent_runs WHERE ${ACTOR_ENTRY_SQL} AND ${ACTOR_PROJECT_SQL}` });
const ceilingWindowRead = read<readonly unknown[], { used: number; pivot: number | null }>({ name: 'runs.ceilingWindowRead', sql: `SELECT COUNT(*) AS used, MIN(at) AS pivot FROM (SELECT COALESCE(queued_at, started_at) AS at FROM agent_runs
      WHERE ${ACTOR_ENTRY_SQL} ORDER BY at DESC LIMIT ?)` });
const lastDeploymentEntryRead = read<readonly unknown[], { at: number | null }>({ name: 'runs.lastDeploymentEntryRead', sql: `SELECT MAX(COALESCE(queued_at, started_at)) AS at FROM agent_runs WHERE task = ? AND status != '${runStatus.key.skipped}' AND ${DISPATCH_ACTOR_SQL} = ?` });
const latestTaskRunRead = read<readonly unknown[], { status: string; error: string | null; at: number }>({ name: 'runs.latestTaskRunRead', sql: `SELECT status, error, COALESCE(queued_at, started_at) AS at FROM agent_runs
      WHERE task = ? AND status != '${runStatus.key.skipped}' AND COALESCE(queued_at, started_at) >= ? ORDER BY at DESC LIMIT 1` });
const taskTallyRead = read<readonly unknown[], { inFlight: number; completed: number; failed: number }>({ name: 'runs.taskTallyRead', sql: `SELECT COALESCE(SUM(CASE WHEN ${IN_FLIGHT_RUN_STATUSES} THEN 1 ELSE 0 END), 0) AS inFlight,
            COALESCE(SUM(CASE WHEN status = '${runStatus.key.completed}' THEN 1 ELSE 0 END), 0) AS completed,
            COALESCE(SUM(CASE WHEN status = '${runStatus.key.failed}' THEN 1 ELSE 0 END), 0) AS failed
       FROM agent_runs WHERE task = ? AND COALESCE(queued_at, started_at) >= ? AND ${DISPATCH_ACTOR_SQL} = ?` });
const projectTaskEntries = [false,true].map(actor => read<readonly unknown[], { c: number }>({
  name: `runs.projectTaskEntries${actor ? 'Actor' : 'All'}`, sql: taskEntriesSql('?','?',actor ? '' : undefined) }));
const liveTaskAnywhereRead = read<readonly unknown[], { one: number }>({ name: 'runs.liveTaskAnywhereRead', sql: `SELECT 1 AS one FROM agent_runs WHERE ${IN_FLIGHT_RUN_STATUSES} AND task = ? LIMIT 1` });
const liveTaskRead = read<readonly unknown[], { one: number }>({ name: 'runs.liveTaskRead', sql: `SELECT 1 AS one FROM agent_runs WHERE project_id = ? AND task = ? AND ${IN_FLIGHT_RUN_STATUSES} LIMIT 1` });
const skippedRunWrite = write<readonly unknown[], { id: string }>({ name: 'runs.skippedRunWrite', sql: `INSERT INTO agent_runs (project_id, id, agent_id, task, status, dry_run, started_at, completed_at, run_context)
       SELECT ?, ?, ?, ?, '${runStatus.key.skipped}', 0, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND id = ?)` });

export function ensureAgentStatement(db: RelationalStore, ...args: Parameters<typeof ensureAgentWrite>): PreparedStatement { return prepareBound(db, ensureAgentWrite(...args)); }

/**
 * Runs last in a claim's batch: the run is this attempt's, on this runner's lease, with the credential minted for it. A claim
 * whose run write took nothing is refused whole, so no credential or companion outlives a claim that was lost.
 */
export const claimComplete = assertion<[project: string, run: string, attempt: string, runner: string]>({ name: 'runs.claimComplete', refusal: CLAIM_SELECTION_REFUSED,
  when: `EXISTS (SELECT 1 FROM agent_runs r JOIN agent_run_attempts a ON a.project_id = r.project_id AND a.run_id = r.id AND a.attempt_id = r.dispatched_by
    JOIN member_credentials c ON c.id = r.dispatched_by
    WHERE r.project_id = ?1 AND r.id = ?2 AND r.status = '${runStatus.key.running}' AND r.dispatched_by = ?3 AND r.leased_runner_id = ?4 AND a.runner_id = ?4)` });

/** The guarded source write and every named assertion settle with the claim companions. */
export async function commitWorkerClaim(db: RelationalStore, setup: readonly Bound[],
  claim: Bound<ClaimedRunRow, 'write'>, companions: Bound[], guards: readonly Bound[] = []): Promise<ClaimedRunRow | undefined> {
  try {
    const results = await commit(db, ...guards, ...setup, claim, ...companions);
    return (results[setup.length + guards.length]!.results as ClaimedRunRow[])[0];
  } catch (error) {
    if (refused(error, CLAIM_SELECTION_REFUSED) || isRefusedSession(error)) return undefined;
    return runnerWriteRefusal(error);
  }
}
const quietSql = 'EXISTS (SELECT 1 FROM learning_sessions WHERE project_id = ? AND session_id = ? AND quiet_at <= ?)';
const quietSession = (input: ClaimedInput | undefined): string | null => {
  const context = input?.context, assignment = context?.assignment;
  return typeof context?.session_id === 'string' && assignment !== null && typeof assignment === 'object'
    && 'kind' in assignment && ['cards','learning'].includes(String(assignment.kind)) ? context.session_id : null;
};
const budgetVariants = ['none','inactive','active','observed'] as const;
const dummyCandidate: ClaimCandidate = { projectId:'',id:'',task:'',instruction:null,dispatchSpec:null };
const dummyPull: PulledCandidate = { ...dummyCandidate,subject:'',input:{instruction:'',inputHash:'',counts:{}},assertions:[] };
const claimDefinitions = Object.fromEntries(budgetVariants.flatMap(budgetKind => [false,true].flatMap(pulled =>
  [false,true].flatMap(quiet => [false,true].map(settings => {
    const admission: WriteAdmission = {limits:NO_LIMITS,now:0,
      ...(budgetKind === 'none' ? {} : {budget:{active:budgetKind!=='inactive',estimate:0,profileJson:'',...(budgetKind==='observed'?{stateKey:''}:{})}}),
      ...(settings ? {settingsGuard:{}} : {})};
    const selection = pulled ? pulledClaimPredicate(dummyPull,admission) : workerClaimPredicate(dummyCandidate,admission);
    const gate = runnerClaimGate({kind:'runner',runnerId:'',credentialId:'',machineId:null},0);
    const authority = `(${selection.sql}) AND (${quiet ? quietSql : '1'}) AND (${gate.sql})`;
    const name = `${pulled ? 'pulled' : 'queued'}${budgetKind}Runner${quiet ? 'Quiet' : 'Any'}${settings ? 'Observed' : 'Current'}`;
    return [name,{guard:assertion<readonly unknown[]>({name:`runs.${name}Admission`,refusal:CLAIM_SELECTION_REFUSED,when:authority}),credential:write<readonly unknown[]>({name:`runs.${name}Credential`,sql:CREDENTIAL_INSERT_SQL+` AND ${authority} RETURNING id`}),run:write<readonly unknown[],ClaimedRunRow>({name:`runs.${name}`,sql: pulled ?
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, origin, subject, dispatch_spec, started_at, dispatched_by,
        leased_runner_id,leased_runner_credential_id,lease_expires_at,harness,reasoning_level,model,execution_overrides,
        runner_payer,runner_fallback_reason,entry_id,login_id,login_version,login_kind,login_name,login_pays)
      SELECT ?,?,'myco-agent',?,'${runStatus.key.running}','automatic',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${authority}
      RETURNING project_id AS projectId,id,task,instruction,run_context AS runContext,dry_run AS dryRun` :
      `UPDATE agent_runs
        SET status = '${runStatus.key.running}', started_at = ?, dispatched_by = ?, leased_by = NULL, leased_runner_id = ?, leased_runner_credential_id = ?,
        lease_expires_at=?,harness=?,waited_for=held_by,held_by=NULL,last_renewed_at=NULL,reasoning_level=?,model=?,execution_overrides=?,
        runner_payer=?,runner_fallback_reason=?,entry_id=?,login_id=?,login_version=?,login_kind=?,login_name=?,login_pays=?,subject=COALESCE(?,subject)
      WHERE project_id=? AND id=? AND ${authority}
        AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM agent_runs flight INDEXED BY idx_agent_runs_task_live
          WHERE flight.task=agent_runs.task AND flight.${IN_FLIGHT_RUN_STATUSES} AND flight.subject=? AND flight.id!=agent_runs.id))
      RETURNING project_id AS projectId,id,task,instruction,run_context AS runContext,dry_run AS dryRun`})}];
  })))));

function claimBinding(form: ClaimForm, claim: WorkerClaim, admission: WriteAdmission) {
  const candidate = form.kind === 'queued' ? form.candidate : form.pull;
  const selection = form.kind === 'queued' ? workerClaimPredicate(form.candidate,admission) : pulledClaimPredicate(form.pull,admission);
  const quiet = quietSession(claim.input), gate = runnerClaimGate(claim.worker,claim.now);
  const budget = admission.budget;
  const budgetKind = budget === undefined ? 'none' : !budget.active ? 'inactive' : budget.stateKey === undefined ? 'active' : 'observed';
  const name = `${form.kind}${budgetKind}Runner${quiet === null ? 'Any' : 'Quiet'}${admission.settingsGuard === undefined ? 'Current' : 'Observed'}`;
  return {definition:claimDefinitions[name]!,candidate,
    authority:[...selection.params,...(quiet === null ? [] : [candidate.projectId,quiet,claim.now]),...gate.params]};
}

/** The login a claim takes, where its health is kept. */
export const claimedLogin = ({ entry: { login }, worker }: Pick<WorkerClaim, 'entry' | 'worker'>): LoginVersion =>
  ({ login: login.id, runner: healthRunner(login, worker.runnerId), version: login.version ?? '', sealedName: login.sealedName });

/** Select a declared claim variant; only observed values enter its bindings. */
export function workerClaimWrite(form: ClaimForm, claim: WorkerClaim, admission: WriteAdmission, dispatchedBy: string): Bound<ClaimedRunRow,'write'> {
  const {definition,candidate,authority}=claimBinding(form,claim,admission);
  const profile = [claim.profile.tier,claim.profile.model,JSON.stringify({requested:claim.profile,harness:claim.harness})];
  const { id: entryId, login, kind, movedFrom } = claim.entry;
  const key = [signInSource(login), runFallbackText(undefined, movedFrom), entryId, login.id, login.version, kind, login.name, loginPays(kind)];
  const subject = claim.input?.subject ?? null;
  return definition.run.bind(...(form.kind === 'pulled'
    ? [candidate.projectId,candidate.id,candidate.task,form.pull.subject,JSON.stringify({ actor: 'deployment', pulledKey: form.pull.key }),claim.now,dispatchedBy,
      claim.worker.runnerId,claim.worker.credentialId,claim.leaseExpiresAt,claim.harness,...profile,...key,...authority]
    : [claim.now,dispatchedBy,claim.worker.runnerId,claim.worker.credentialId,claim.leaseExpiresAt,claim.harness,...profile,...key,
      subject,candidate.projectId,candidate.id,...authority,subject,subject]));
}
export function workerCredentialGate(form: ClaimForm, claim: WorkerClaim, admission: WriteAdmission) {
  const {definition,authority}=claimBinding(form,claim,admission);
  return {write:definition.credential,values:authority};
}
const claimRunnerAuthority = assertion<[string, string]>({ name: 'runs.claimRunnerAuthority', sql:
  `SELECT CASE WHEN EXISTS(SELECT 1 FROM runner_credentials c WHERE c.id=? AND c.runner_id=?
    AND ${runnerCredentialAuthority('c', SQL_NOW_MS)}) THEN 1 ELSE json_extract('[]','${RUNNER_WRITE_REFUSED}') END` });

/** Authority and admission are asserted before any claim companion can commit. */
export function workerClaimAssertions(form: ClaimForm, claim: WorkerClaim, admission: WriteAdmission): Bound[] {
  const { definition, authority } = claimBinding(form, claim, admission);
  const session = quietSession(claim.input);
  const candidate = form.kind === 'queued' ? form.candidate : form.pull;
  const curation = claim.input?.context?.curation as { members: readonly CurationMember[] } | undefined;
  return [
    ...admitClaimedEntry(claim.entry.revision, claimedLogin(claim), claim.now),
    claimRunnerAuthority.bind(claim.worker.credentialId, claim.worker.runnerId),
    runInputSessionAvailable(candidate.projectId, candidate.task, JSON.stringify(claim.input?.context ?? {}), form.kind === 'queued' ? form.candidate.dispatchSpec : null),
    definition.guard.bind(...authority),
    ...(curation === undefined ? [] : [claimedMembersCurrent.bind(candidate.projectId, JSON.stringify(curation.members))]),
    ...(session === null ? [] : [claim.input?.context?.assignment && (claim.input.context.assignment as { kind: string }).kind === 'cards'
      ? cardClaimAdmission.bind(candidate.projectId, session, claim.now) : learningClaimAdmission.bind(candidate.projectId, session, candidate.id, claim.now)]),
  ];
}

export const runnerAssignmentWrite = write<readonly unknown[], {id:string}>({name:'runs.runnerAssignmentWrite',sql:
  `UPDATE runners SET last_assigned_at=? WHERE id=? AND EXISTS(SELECT 1 FROM agent_runs
    WHERE project_id=? AND id=? AND leased_runner_id=runners.id AND dispatched_by=?)`});

const ACTOR_MATCH_SQL = `(? IS NULL OR COALESCE(${DISPATCH_ACTOR_SQL}, ?) = ?)`;

const ACTOR_FILTER_SQL = `AND ${ACTOR_MATCH_SQL}`;
const actorParams = (actor?: string): Array<string | null> => [actor ?? null, actor ?? null, actor ?? null];
