import { runTelemetryWork } from './telemetry-work.js';
import { isDirectRunContext } from './run-deadline.js';
import { deploymentSecretStore } from './secrets.js';
import { pruneExpiredReservations } from '../db/context/reservations.js';
import { CARDS_PENDING_HOLD } from '@goondocks/myco-shared/run-holds';
import { RUN_FAILURE_WORDS } from '@goondocks/myco-shared/run-control';
import { catchUpProjections } from '../db/projections/catchup.js';
import { expireSpend } from '../db/runs/admission.js';
import { discoverSporeClusters } from './spore-curation.js';
import { refreshEstimates } from './budget-estimates.js';
import { BUDGET_WINDOW_MS, BUDGET_WORKER_TASKS } from './budget-policy.js';
import { budgetActivation, budgetQueueOpenedAt } from '../db/meta/budget-activation.js';
import { dailyBudget } from './settings.js';
import { JobFailure } from './job-failure.js';
import { runPublishWake } from '../ingest/publish.js';
import { inspectPublicationCycles } from '../db/documents/dependencies.js';
import { storageCleanup } from './storage-cleanup.js';
import { rawBackfill } from './raw-backfill.js';
import { repairLearningSources } from '../db/learning/source-repair.js';
import { advanceLearningDeadlines, LEARNING_ADVANCE_PAGE } from '../db/learning/ready.js';
/**
 * What each scheduled job does when the tick runs it.
 *
 * `jobs.ts` declares the jobs and the depth each runs at; this is the work.
 * Every implementation converges on the state its declaration names and is
 * safe to run again the next second: a second delivery of one wake finds
 * nothing left to do.
 */
import { STALE_RUN_ERROR, STALE_PENDING_REASON } from './reader-codes.js';
import type { ServerEnv } from './adapters.js';
import type { PowerState } from './power.js';
import { expireGrants } from '../auth/grants.js';
import { endQueuedRun, expireLeases } from './harness.js';
import { HARNESS_MEMBER_ID } from '../constants.js';
import { abandonDirectTitle } from '../db/runs/direct-titles.js';
import { staleAfter } from './run-deadline.js';
import { classify, emit } from '../telemetry.js';
import { moveRunBodies } from '../db/runs/bodies.js';
import { failStaleRun, listLiveRunsAcrossProjects } from '../db/runs/lifecycle.js';
import { listQueuedAcrossProjects } from '../db/runs/queue.js';
import { pruneRevokedCredentials } from '../db/credential-retention.js';
import { pruneTerminalRuns } from '../db/runs/retention.js';
import { pruneRunHours } from '../db/runs/hour-retention.js';
import { storedSettings } from './settings.js';
import { releaseRun } from './release.js';
import { reconcileSearchIndex } from './search-index.js';
import { searchBlobsDue } from '../db/search/blob-index.js';
import { compactEventPages } from './event-page-rewrite.js';
import { EVENT_PAGE_REWRITE_JOB, jobDispatchesAt, RAW_RETENTION_JOB, RETIRED_RECORDS_JOB, SCHEDULE_JOB, SEARCH_CHECK_JOB, SESSION_PACK_JOB, STORAGE_DAY_JOB, STAGING_RETENTION_JOB, TELEMETRY_JOB } from './jobs.js';
import { runEmbeddingJob } from './embedding/jobs.js';
import { reclaimFinishedAuthorities } from '../db/identity/authority-retention.js';
import { retireSessionPacks } from './session-pack.js';
import { retireRecords } from './retired-records.js';
import { transcriptRetention } from '../ingest/retention.js';
import { advanceSessionDeletions } from '../db/sessions/deletion.js';
import { advanceRereads } from '../db/documents/reread.js';
import { drainObjectReleases, objectReleaseBacklogged } from './object-release.js';
import { archivePreparationsPending, reconcileArchivePreparations } from './archive-bundle.js';
import { recoveryHoldRelease } from './recovery-hold.js';
import { admitRecoveryExport } from './recovery-admission.js';
import { attemptAdvancing, recoveryScheduleOf, stopDisabledRecovery } from './recovery-schedule.js';
import { PRUNE_FILE_BUDGET, stagingPrunePolicy } from './staging-retention.js';
import { backfillTitles, titleReadySessions } from './titling.js';
import { reconcileReleaseProvenance } from './release-provenance.js';
import { runSearchCheck } from './search-check.js';
import { recordStorageDay } from './storage-day.js';
import { MAINTENANCE_JOB, runMaintenance, type MaintenanceCheck } from './store-maintenance.js';
import { CAPABILITY_HOLDS } from '@goondocks/myco-shared/run-holds';
import { PROMPT_ANSWER_RETENTION_DAYS, prunePromptAnswers } from './recall.js';

/** The retention window when the leaf is unset, and the bounds the leaf's rule declares. */
export const RUN_RETENTION_DAYS_DEFAULT = 30;
const RUN_RETENTION_DAYS_MIN = 1;
const RUN_RETENTION_DAYS_MAX = 365;
const DAY_MS = 86_400_000;
/** How many rows one pass of a job touches before it yields; the next tick continues. */
export const JOB_BATCH = 500;

/**
 * A job answers how many rows it changed, or that with `more`: work remains that another pass would take, so the
 * tick asks for its next wake soon rather than at the depth's cadence. The tick reports both per job. It is told the
 * power state the wake resolved, for a job whose block names the states it dispatches in.
 */
type JobRun = (env: ServerEnv, now: number, state: PowerState, context?: { drainOnly: boolean }) => Promise<number | JobOutcome>;

/** What a job answers: rows it changed, whether work remains for another pass, and what failed while the rest went on. */
export interface JobOutcome {
  changed: number;
  more: boolean;
  /** Set when any part of the pass failed, whatever else it did or has left: the pass is never counted as working. */
  failure?: JobFailure;
  /** Delay before another bounded pass, or the default drain cadence. */
  continueAfterMs?: number;
}

/**
 * Admits one recovery attempt once the owner's interval has passed, and admits none at any other time.
 *
 * The last attempt's own start is the cadence, so a duplicate wake in the same window admits nothing and a
 * restart keeps it. Admission opens the producer hold, one open hold per holder, so two wakes racing the same
 * due interval cannot both admit: the second finds the first one's attempt and reports it.
 *
 * A refusal is recorded rather than retried: the next admission waits the same interval whether the last attempt
 * completed or failed, and the owner's status carries what happened.
 */
async function scheduledRecoveryExport(env: ServerEnv, now: number): Promise<number | JobOutcome> {
  const schedule = await recoveryScheduleOf(env, now);
  if (!schedule.supported) return 0;
  if (!schedule.configured) {
    await stopDisabledRecovery(env, now);
    return 0;
  }
  // An attempt in flight is carried on, never replaced: a producer whose work runs elsewhere is asked here, and
  // one driven by its own clock implements none of this.
  if (attemptAdvancing(schedule)) {
    try { await env.recovery?.resumeAttempt?.(); } catch (error) {
      emit({ kind: 'recovery_resume_refused', error_class: classify(error) });
      return { changed: 0, more: false, failure: new JobFailure('recovery_resume_refused') };
    }
    return 0;
  }
  if (!schedule.due) return 0;
  const admitted = await admitRecoveryExport(env, now, { kind: 'schedule' });
  emit({ kind: 'recovery_schedule_admission', outcome: admitted.outcome, interval_hours: schedule.intervalHours ?? 0 });
  if (admitted.outcome !== 'admitted') return 0;
  // The wake an admitted attempt needs to be continued, exactly as an owner's admission gets one.
  await env.wake?.().catch(() => undefined);
  return 1;
}

/**
 * Releases the staged payloads this Deployment's policy lets go of, so a scheduled backup does not grow its
 * recovery store without bound. Answers the stagings this pass finished releasing.
 *
 * The policy and the holds it protects are read here; the producer holds the attempts and does the releasing, one
 * pass at a time with admission. The pass is bounded by a file budget, so a staging holding many objects is
 * released over several wakes rather than one unbounded invocation.
 */
async function pruneRecoveryStagings(env: ServerEnv, _now: number): Promise<number | JobOutcome> {
  if (env.recovery === undefined) return 0;
  const policy = await stagingPrunePolicy(env);
  if (policy === null) return 0;
  const report = await env.recovery.pruneStagings({ ...policy, budget: PRUNE_FILE_BUDGET });
  if (report.releasedFiles > 0 || report.refused !== null) {
    emit({
      kind: 'recovery_staging_prune', keep: policy.keep, released_files: report.releasedFiles,
      released_stagings: report.releasedStagings, pending: report.pending, refused: report.refused ?? 'none',
    });
  }
  return { changed: report.releasedStagings, more: false, ...(report.refused === null ? {} : { failure: new JobFailure('recovery_prune_refused') }) };
}

/** The retention window in days from the Deployment's leaf, clamped to the leaf's bounds; unset means the default. */
export async function runRetentionDays(env: Pick<ServerEnv, 'db'>): Promise<number> {
  const held = (await storedSettings(env.db, ['agent.run_retention_days'])).get('agent.run_retention_days');
  if (held === undefined) return RUN_RETENTION_DAYS_DEFAULT;
  if (held.violation === null) return held.value as number;
  // A stored window the rule refuses keeps the most it can: a number is clamped into the bounds, anything else keeps the longest.
  return typeof held.value === 'number' && Number.isFinite(held.value)
    ? Math.min(RUN_RETENTION_DAYS_MAX, Math.max(RUN_RETENTION_DAYS_MIN, Math.floor(held.value))) : RUN_RETENTION_DAYS_MAX;
}

/**
 * No terminal, non-resumable run outlives the retention window; its turns and
 * reports go with it, and so do the dispatch credentials no surviving run names.
 *
 * The credentials are pruned in the same pass and against the same window: one
 * is minted per run and revoked when that run closes, so the table grows once
 * per run the Deployment has ever made.
 */
export async function agentRunRetention(env: ServerEnv, now: number): Promise<number> {
  const cutoff = now - (await runRetentionDays(env)) * DAY_MS;
  const runs = await pruneTerminalRuns(env.db, cutoff, JOB_BATCH);
  const credentials = await pruneRevokedCredentials(env.db, HARNESS_MEMBER_ID, cutoff, JOB_BATCH);
  const answers = await prunePromptAnswers(env.db, now - PROMPT_ANSWER_RETENTION_DAYS * DAY_MS, JOB_BATCH);
  const reservations = await pruneExpiredReservations(env.db, now, JOB_BATCH);
  return runs + credentials + answers + reservations;
}

/**
 * How long a dispatch may wait in the queue before the Deployment gives up on it.
 *
 * A queued run waits for capacity. Capacity that never returns — a harness that
 * is gone rather than busy — ends here: the row is failed by name and the
 * reader is told. `QUEUE_EXPIRED_ERROR` names this bound in words, and a test
 * holds the two in step.
 */
export const QUEUE_MAX_AGE_MS = DAY_MS;
const BUDGET_QUEUE_SETTLE_MS = 3_600_000;
export const BUDGET_QUEUE_MAX_AGE_MS = QUEUE_MAX_AGE_MS+BUDGET_WINDOW_MS+BUDGET_QUEUE_SETTLE_MS;
export const QUEUE_EXPIRED_ERROR = STALE_PENDING_REASON;

/** Why a queued run past its bound ended, naming the work or capability it waited for. */
export function queueExpiredError(heldBy: string | null): string {
  if (heldBy === CARDS_PENDING_HOLD) return RUN_FAILURE_WORDS.cards_wait_expired!;
  return heldBy !== null && (CAPABILITY_HOLDS as readonly string[]).includes(heldBy)
    ? `no worker reporting ${heldBy} took the run within a day`
    : QUEUE_EXPIRED_ERROR;
}

/**
 * No run stays waiting past its bound.
 *
 * A live run whose runtime went away is failed by name and released as a
 * finished run is. A queued run nothing launched within `QUEUE_MAX_AGE_MS` is
 * ended through the queue's own release, which retires what its row still
 * holds.
 */
export async function runStaleSweep(env: ServerEnv, now: number): Promise<number> {
  let changed = 0;
  const budget=await dailyBudget(env.db);
  const activation = await budgetActivation(env.db);
  const opened = activation.active ? await budgetQueueOpenedAt(env.db) : null;
  const openedAt = Number(opened ?? 0);
  if (!Number.isSafeInteger(openedAt) || openedAt < 0) throw new Error('Budget queue admission time is invalid');
  for (const run of await listLiveRunsAcrossProjects(env.db, JOB_BATCH)) {
    if (run.startedAt === null || now < staleAfter(run.startedAt, run.runContext)) continue;
    const scope = { projectId: run.projectId };
    const direct = isDirectRunContext(run.runContext);
    const ended = direct ? await abandonDirectTitle(env.db, scope, run, now)
      : await failStaleRun(env.db, scope, run.id, now, STALE_RUN_ERROR, 'machine_unresponsive');
    if (!ended) continue;
    await releaseRun(env, scope, run, now, { drain: false });
    changed += 1;
  }
  for (const queued of await listQueuedAcrossProjects(env.db, JOB_BATCH, { excludeAutomaticTasks: activation.active ? [] : BUDGET_WORKER_TASKS })) {
    const automatic = queued.origin === 'automatic' && queued.task !== null && BUDGET_WORKER_TASKS.includes(queued.task);
    const budgetHeld=queued.heldBy==='budget';
    const quote=queued.budgetQuoteUsd;
    const tooSmall=budgetHeld&&typeof quote==='number'&&quote>budget;
    const maximumAge=budgetHeld||queued.heldBy==='admission_building'?BUDGET_QUEUE_MAX_AGE_MS:QUEUE_MAX_AGE_MS;
    const ageFrom = automatic ? Math.max(queued.queuedAt, openedAt) : queued.queuedAt;
    if (!tooSmall && now - ageFrom < maximumAge) continue;
    const guard={heldBy:queued.heldBy,queuedAt:queued.queuedAt,automatic,openedAt:opened,...(tooSmall?{quote}: {})};
    const failed=tooSmall?`the last estimate $${quote} exceeds the daily budget`:budgetHeld?'the budget window did not free before the queued run expired':queueExpiredError(queued.heldBy);
    if (!(await endQueuedRun(env, { projectId: queued.projectId }, queued, now, { failed,errorCode:tooSmall?'budget_too_small':budgetHeld?'budget_wait_expired':queued.heldBy===CARDS_PENDING_HOLD?'cards_wait_expired':'machine_did_not_start',guard }))) continue;
    emit({ kind: 'harness_queue_expired', runId: queued.id, task: queued.task, projectId: queued.projectId });
    changed += 1;
  }
  return changed;
}

/**
 * Reclaims finished authorities — spent, revoked or expired invitations and link
 * keys, link receipts, and device requests — past their own deadlines. A live
 * authority is never touched whatever its age: ending one early is retention
 * deciding to revoke, which the operator does.
 */
export async function inviteExpiry(env: ServerEnv, now: number): Promise<number> {
  // A previous release serving during an update can store a key under a retired name; it is removed here, on this
  // job's own schedule, in one bounded statement on the small sealed-credential table. Each phase runs whatever
  // the other does, and a failure is raised only after both were attempted.
  const phases = [
    async () => (await reclaimFinishedAuthorities(env.db, now, JOB_BATCH)).reclaimed,
    async () => (await deploymentSecretStore(env.db, env.wrappingKey).removeRetired(RETIRED_SECRET_REMOVER, now)).length,
  ];
  const failures: unknown[] = [];
  let changed = 0;
  for (const phase of phases) {
    try { changed += await phase(); } catch (error) { failures.push(error); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Both housekeeping phases failed.');
  return changed;
}

/** The actor a retired sealed credential's removal is recorded under. */
const RETIRED_SECRET_REMOVER = 'deployment-housekeeping';

/**
 * Every External Agent grant past its expiry is ended in the record.
 *
 * A lapsed grant already authenticates as nothing — `authenticateGrant` reads
 * the column on every call — so this converges what an owner reads rather than
 * what a bearer reaches. Nothing is deleted: a spore written over the grant
 * names it as author, and both the grant row and its agent row stay for that
 * name to point at.
 */
async function grantExpiry(env: ServerEnv, now: number): Promise<number> {
  const changed = await expireGrants(env.db, now, JOB_BATCH);
  if (changed > 0) emit({ kind: 'grants_expired', changed });
  return changed;
}

/** Runs a store maintenance check when it is due, and answers 1 for a run it started; the outcome, failure included, is in the run's record. */
const scheduledMaintenance = (check: MaintenanceCheck): JobRun => async (env, now, state) =>
  ((await runMaintenance(env, check, 'schedule', now, { powerState: state })).outcome === 'refused' ? 0 : 1);

/** Every declared job's implementation, by name. A declared job absent here is refused by a gate, never skipped in silence. */
export const JOB_IMPLEMENTATIONS: Readonly<Record<string, JobRun>> = {
  'projection-catch-up': async (env) => {
    const { changed, more, failures } = await catchUpProjections(env.db, { blobs: env.blobs });
    return { changed, more, ...(failures === undefined ? {} : { failure: new JobFailure('projection_catchup_failed') }) };
  },
  'spend-expiry': (env, now) => expireSpend(env.db, now),
  'estimate-refresh': (env,now)=>refreshEstimates(env.db,now),
  'learning-source-repair': (env) => repairLearningSources(env.db),
  'learning-deadlines': (env, now) => advanceLearningDeadlines(env.db, now, { page: LEARNING_ADVANCE_PAGE, age: true }),
  'spore-curation': (env, now) => discoverSporeClusters(env, now),
  'embedding-reconcile': (env, now, state, context) => {
    const allowDispatch = jobDispatchesAt('embedding-reconcile', state);
    return runEmbeddingJob(env, now, { sweepOnly: context?.drainOnly === true || !allowDispatch, allowDispatch });
  },
  'search-index': async (env, now) => {
    const { changed, failed } = await reconcileSearchIndex(env.db, env.blobs, now);
    return { changed, more: await searchBlobsDue(env.db, now), ...(failed ? { failure: new JobFailure('search_index_failed') } : {}) };
  },
  'agent-run-retention': agentRunRetention,
  [TELEMETRY_JOB]: (env, now) => runTelemetryWork(env.db, now),
  'run-hour-retention': (env, now) => pruneRunHours(env.db, now, JOB_BATCH),
  'run-body-move': async (env, now) => {
    const { changed, more, failed } = await moveRunBodies(env, now);
    return { changed, more, ...(failed === undefined ? {} : { failure: new JobFailure('run_body_move_failed') }) };
  },
  'run-stale-sweep': runStaleSweep,
  // #1158 join UX
  'invite-expiry': inviteExpiry,
  'grant-expiry': grantExpiry,
  'raw-provenance-backfill': (env, now) => rawBackfill(env.db, now),
  // #1147 — transcript-first ingest
  'transcript-parse': runPublishWake,
  'publication-dependency-inspection': (env, now) => inspectPublicationCycles(env.db, now),
  'session-titling': titleReadySessions,
  'titling-backfill': backfillTitles,
  [RAW_RETENTION_JOB]: transcriptRetention,
  [EVENT_PAGE_REWRITE_JOB]: compactEventPages,
  [SESSION_PACK_JOB]: (env, now) => retireSessionPacks(env, now),
  [RETIRED_RECORDS_JOB]: retireRecords,
  'session-deletion': async (env, now) => {
    const { changed, more, failed } = await advanceSessionDeletions(env.db, now, undefined, env.platform?.classifyError, env.blobs);
    return { changed, more, ...(failed === 0 ? {} : { failure: new JobFailure('session_deletion_failed') }) };
  },
  'transcript-reread': (env, now) => advanceRereads(env.db, now),
  'storage-content-cleanup': (env,now)=>storageCleanup(env,now),
  [SCHEDULE_JOB]: scheduledRecoveryExport,
  [STAGING_RETENTION_JOB]: pruneRecoveryStagings,
  // Stored object release and recovery holds
  'recovery-hold-release': recoveryHoldRelease,
  'object-release-drain': async (env, now) => {
    const prepared = await reconcileArchivePreparations(env.db, now);
    const drained = await drainObjectReleases(env, now);
    return { changed: prepared + drained.expired + drained.deleted + drained.decided,
      more: await objectReleaseBacklogged(env, now, drained) || await archivePreparationsPending(env.db, now),
      ...(drained.unacknowledged > 0 || drained.walkFailed ? { failure: new JobFailure('object_release_failed') } : {}) };
  },
  [MAINTENANCE_JOB.optimize]: scheduledMaintenance('optimize'),
  [MAINTENANCE_JOB.integrity]: scheduledMaintenance('integrity'),
  // #1151 — worker mode
  'worker-lease-sweep': (env, now) => expireLeases(env, now),
  'release-provenance-reconcile': reconcileReleaseProvenance,
  [SEARCH_CHECK_JOB]: runSearchCheck,
  [STORAGE_DAY_JOB]: recordStorageDay,
};
