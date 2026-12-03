import { DELETED_RUN_SKIP } from '../db/sessions/deletion-references.js';
import { refused } from '../db/index.js';
import { CARDS_PENDING_HOLD } from '@goondocks/myco-shared/run-holds';
import { manualLearningNeedsCards } from '../db/learning/manual.js';
import { queuedPriority, queuedAdmissible } from '../db/runs/pull-policy.js';
import { ensureAgentWrite as ensureAgentStatement } from '../db/runs/claim.js';
import { estimateForClaim, estimateKey } from './budget-estimates.js';
import { budgetActivation } from '../db/meta/budget-activation.js';
import { budgetHold } from '../db/runs/budget-policy.js';
import { retryOnRunnerSignIn } from '../db/runs/payer-retry.js';
import type { FallbackRetry } from './runs.js';
import type { LoginEvidence } from './worker-selection.js';
import { pullBudgetAdmission, pullCapacityAvailable } from './pulled-admission.js';
import { recordPulledBudgetHold, clearPulledBudgetHolds } from '../db/runs/pulled-budget-hold.js';
import { fleetExecution } from './fleet-execution.js';
import { BUDGET_WORKER_TASKS } from './budget-policy.js';
import {
  pulledStages,
  PULL_RESELECTIONS,
  selectPulled,
  switchedOnStages,
  type PulledStage,
  type ServedQueue,
} from './pulled-stages.js';
import {
  queueHeads,
  unclaimedQueued,
  nextClaimable,
  recordQueueHolder,
  recordTaskHolder,
  failQueuedRun,
  listQueuedAcrossProjects,
} from '../db/runs/queue.js';
import type { ClaimCandidate } from './runs.js';
import { settleAttemptCostStatement } from './attempt-accounting.js';
import { NOTHING_DUE } from './learning-sessions.js';
import { deploymentSecretStore, harnessCredentialAvailability } from './secrets.js';
import type { RunnerSecretVersion } from '../db/settings/runner-secret-health.js';
import { runnerCredentialChoices } from '../auth/runners.js';
import { emitLateHarnessError } from './run-postconditions.js';
import type { HarnessStop } from '@goondocks/myco-shared/run-text';
import type { MemberWriteActor } from '../auth/member-write-store.js';
import { heldPartition } from './embedding/policy.js';
import { type RunErrorCode, LAUNCH_REFUSED_ERROR } from './reader-codes.js';
import { prepareWorkerEnd } from './worker-end.js';
import type { WorkerUsage, ExecutionIdentity } from '@goondocks/myco-shared/worker-usage';
import { REPOSITORY_PREPARATION_TIMEOUT_MS, REQUIRED_REPOSITORY_TASKS, REPOSITORY_TASKS, capabilitiesRequiredBy, type RepositoryCheckoutSpec, type RepositoryFailure } from '@goondocks/myco-shared/repository';
import { repositoryReady } from './repositories.js';
/**
 * The one dispatcher: every agent task a Deployment runs goes through here,
 * whatever asked for it — an owner's dispatch control, a session's end, a
 * person asking for a summary.
 *
 * A dispatch is two steps so a caller may decide between them. `prepareDispatch`
 * answers whether this Deployment CAN run the task — a bound runtime, a Project
 * it holds, a provider and its credential — and writes nothing. `launchDispatch`
 * mints the run's credential and starts its in-process work. A caller with its own
 * claim to make (titling stamps the session first) prepares, claims, then
 * launches, and a refusal decided in preparation never costs it the claim.
 *
 * Worker tasks resolve their harness, execution profile and login at claim.
 * Deterministic embedding work uses the configured embedding provider.
 * Credentials travel only in the runtime environment, never in telemetry or answers.
 */
import {
  DEPLOYMENT_WIDE_HOLDS,
  heldBy,
  readDispatchLimits,
  LIMIT_LEAVES,
  type DispatchLimits,
} from './limits.js';
import {
  type HeldBy,
  CAPABILITY_HOLDS,
  credentialUnavailable,
  type CapabilityHold,
} from '@goondocks/myco-shared/run-holds';
import type { ServerEnv } from './adapters.js';
import { ensureMember, ensureMemberWrite as ensureMemberStatement } from '../auth/enrollment.js';
import { mintWrite, NO_RUNTIME_CLAIMS, revokeCredentialOfMember } from '../auth/tokens.js';
import { retireEndedAttemptCredentialWrite } from '../db/identity/member-credential-retirement.js';
import { commit } from '../db/index.js';
import { type ProjectCapability, observedSettingsGuard } from './settings.js';
import { projectWorkEnabled } from '../db/settings/admission.js';
import { HARNESS_MEMBER_ID, WORKER_LEASE_MS, MAX_RUN_ERROR_CHARS, RUN_ID_PREFIX } from '../constants.js';
import { pruneUncaptured } from '../db/sessions/uncaptured-reports.js';
import { runnerContactWrite, workerContactWrite, pruneWorkerContacts, recentWorkerCapabilities, recentWorkerReports, WORKER_CONTACT_RETENTION_MS } from './worker-contacts.js';
import { catalogResolution, pruneModelCatalogs, type CatalogOwner } from './model-catalogs.js';
import { workerKey, type WorkerPrincipal } from './worker-lease.js';
import { runnerAcceptsWork } from '../auth/runners.js';
import { emit } from '../telemetry.js';
import { type ActorCeiling, type ClaimedRunRow } from './runs.js';
import { claimQueuedRun, claimPulledRun } from './worker-claim.js';
import { deploymentTaskEntriesSince } from '../db/runs/claim.js';
import { lapsedLeases, renewRunLeaseExpiry, settleLapsedLease } from '../db/runs/leases.js';
import { runRemainingMs, getRun } from '../db/runs/lifecycle.js';
import { applyRunUpdate, runUpdateStatement } from '../db/runs/change.js';
import { ensureAgent } from '../db/runs/state.js';
import { recordDispatch, launchQueued, recordQueued, hasLiveTaskRun, restoreDispatchCredential, returnToQueue, skipQueued, queuedRunSessionDeleted, RUN_SESSION_TOMBSTONED, NO_LIMITS } from '../db/runs/claim.js';
import { dispatchLoad } from '../db/runs/live.js';
import { INPUT_UNCHANGED } from '../db/schedule-entry.js';
import { embeddingWorkPlan } from './embedding/switch.js';
import { credentialEnvFor } from '@goondocks/myco-shared/harness-providers';
import type { ExecutionProfile, ProfileRefusal } from '@goondocks/myco-shared/execution-profile';
import { taskTierRefusal } from './execution-profile.js';
import {
  capabilityOf,
  capabilityOn,
  CLAIM_SETTING_LEAVES,
  claimSettings,
  RUNTIME_SERVED_TASKS,
  availableLogin,
  selectExecution,
  type LoginStep,
  type OfferedHarness,
  reportedAgentVersion,
} from './worker-selection.js';
import { DEFAULT_DISPATCH_TIMEOUT_SECONDS } from './run-deadline.js';

import { PULLED_ONLY_TASKS, CURATION_TASK, PLAN_CURATION_TASK, isCurationPreview, admissionForTask, OUTCOME_TASKS, runTimeoutForTask, UNLANDED_TASKS, EXTRACTION_TASK } from './task-catalogue.js';
import { buildTaskInput, inputBuilderFor, instructionFor, instructionsFileFor, uninstructedError } from './task-inputs.js';
import { planAssignmentSessions } from '../db/sessions/deletion-plan-assignments.js';
import { tombstonedAmong } from '../db/sessions/tombstones.js';

/** The agent identity a dispatched runtime claims under when its task names none. */
export const HARNESS_AGENT_ID = 'myco-agent';
const HARNESS_MACHINE_ID = 'harness';
/** The admission a capture-driven task carries into its runtime, in place of a capability name. */
const CAPTURE_DRIVEN_ADMISSION = 'captureDriven';

/**
 * Why a dispatch is refused before anything is launched. Each is a settled
 * answer an operator clears in Settings, or a capability this Deployment lacks;
 * none clears by retrying.
 */
export type DispatchRefusal =
  | 'harness_unavailable' | 'unknown_task' | 'unknown_project' | 'repository_missing' | 'repository_unavailable' | 'no_instruction' | 'not_landed'
  | 'no_provider' | 'capability_off';

export const DISPATCH_REFUSAL_MESSAGE: Readonly<Record<DispatchRefusal, string>> = {
  repository_missing: 'Connect the project repository in Settings before running a code task.',
  repository_unavailable: 'GitHub repository access needs setup on this server before a code task can run. The server operator runs `myco server github-app`.',
  harness_unavailable: 'this server cannot start tasks itself',
  unknown_task: 'this server cannot run that task',
  no_instruction: 'this server has no instructions for that task',
  not_landed: 'no machine can run that task yet',
  unknown_project: 'the project is not on this server',
  no_provider: 'search embeddings are unavailable; configure an embedding provider',
  capability_off: 'this task is turned off for the project; its capability is turned on in the project\'s Settings',
};

/** Why a queued run is skipped rather than handed to a worker when its Project has turned its task's capability off. */
export const CAPABILITY_OFF = 'capability_off';

/** A dispatch this Deployment can run: everything the launch needs, resolved and nothing yet written. */
export interface PreparedDispatch {
  task: string;
  projectId: string;
  /**
   * Who runs this task: a worker that claims it from the queue, or the launch
   * in-process embedding runtime, whose surface is a server-side step loop.
   */
  servedBy: 'worker' | 'runtime';
  /** Null for a worker-served task: which harness runs it, and under which credential, is resolved at the claim. */
  providerType: string | null;
  model: string | null;
  /** The provider block the runtime reads as `MYCO_PROVIDER_JSON`. */
  provider: Record<string, unknown>;
  /** The credential under the variable its harness reads; empty for a provider reached without one. */
  credentialEnv: Record<string, string>;
  /** What the runtime's claim carries: a capability name, or the capture-driven marker. */
  admission: string;
}

export type PrepareOutcome =
  | { ok: true; prepared: PreparedDispatch }
  | { ok: false; refusal: DispatchRefusal; /** The provider the refusal names, when one is configured but not served. */ providerType?: string; /** The capability a `capability_off` refusal names. */ capability?: string };

/** What a launch is told beyond the prepared dispatch: where to call back, who asked, how long, and the task's parameters. */
export interface LaunchSpec {
  /** The origin the runtime calls back to — the request's own, so one Deployment never sends its runtime to another. */
  serverUrl: string;
  /** The member the dispatch is attributed to. */
  actor: string;
  timeoutSeconds?: number;
  /** Task parameters, handed to the runtime as `MYCO_TASK_PARAMS` and recorded on the run as its context. */
  params?: Record<string, string>;
  /** The run id to launch under; minted here when absent. */
  runId?: string;
  /** The run is a queued row the drain is launching: it moves from `queued` rather than being recorded afresh. */
  fromQueue?: boolean;
  /** The prompt the server built for this run, written on the run row and read back over `/runs/instruction`. */
  instruction?: string;
  /** The hash of the material behind `instruction`, recorded in the run's context so the write route reads it from the run rather than from the caller. */
  inputHash?: string;
  /** What the material behind the input counted, recorded beside the hash. */
  counts?: Readonly<Record<string, number | boolean>>;
  /** How this run differs from an ordinary one. */
  options?: DispatchOptions;
  context?: Readonly<Record<string, unknown>>;
}

/** What a caller asks of one dispatch beyond the task and its parameters. */
interface DispatchOptions {
  /** The run does its work and writes nothing; its write routes answer `written: false`. */
  dryRun?: boolean;
  /** The run writes its artifact from the material alone rather than carrying the current one forward. */
  fresh?: boolean;
}

interface Launched {
  runId: string;
  task: string;
  projectId: string;
  timeoutSeconds: number;
  provider: string;
}

/** A dispatch the Deployment holds back: the run row waits in the queue under the limit that holds it. */
interface Queued {
  runId: string;
  task: string;
  projectId: string;
  heldBy: HeldBy;
}

export type DispatchOutcome =
  | ({ dispatched: true; queued: false } & Launched)
  | ({ dispatched: true; queued: true } & Queued)
  | { dispatched: false; refusal: DispatchRefusal; providerType?: string; capability?: string };

/** What the queue keeps of a launch spec until the drain launches it. The instruction is not kept: a task that carries one has it rebuilt at launch. */
interface StoredSpec {
  serverUrl: string;
  actor: string;
  timeoutSeconds: number;
  params?: Record<string, string>;
  pulledKey?: string;
  options?: DispatchOptions;
}

/** What the queue keeps of a dispatch, from the launch spec it carries. */
/**
 * The context a run carries on its row: the task's parameters, the bound it
 * runs under, and what the server decided at dispatch — the input hash it
 * filed the ask under, the counts behind it, and an owner's from-scratch ask.
 *
 * One builder serves both ways a row is written. A run that waits for a worker
 * is written once and never launched, so a context built only at launch would
 * leave every reader of these fields — the titling material, the digest's
 * substrate hash, and the run bound — with nothing to read.
 */
function runContextOf(spec: LaunchSpec, timeoutSeconds: number): string {
  return JSON.stringify({
    ...(spec.params ?? {}),
    ...(spec.context ?? {}),
    timeoutSeconds,
    ...(spec.inputHash === undefined ? {} : { input_hash: spec.inputHash }),
    ...(spec.counts === undefined ? {} : { counts: spec.counts }),
    ...(spec.options?.fresh === true ? { fresh: true } : {}),
  });
}

function storedSpecOf(spec: LaunchSpec): StoredSpec {
  return {
    serverUrl: spec.serverUrl, actor: spec.actor, timeoutSeconds: spec.timeoutSeconds ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS,
    ...(spec.params === undefined ? {} : { params: spec.params }),
    ...(spec.options === undefined ? {} : { options: spec.options }),
  };
}

/** What a status write presenting a credential the run's row does not name is refused with. */
export const STALE_CREDENTIAL_REFUSAL = 'this run is dispatched under another credential';

/** How a queued row whose launch spec cannot be read is failed. */
export const NO_LAUNCH_ERROR = 'the queued dispatch carries no launch';

/** How many queued runs one drain considers; the next wake continues. */
export const DRAIN_BATCH = 200;

/** A launch the write refused on a limit: no row is written, the credential minted for it is revoked, and the dispatch belongs in the queue. */
export class LimitReached extends Error {
  constructor() { super('a limit holds this dispatch'); this.name = 'LimitReached'; }
}

/** A write past an actor's Deployment-wide ceiling: no row is written, and the dispatch is neither launched nor queued. */
export class CeilingReached extends Error {
  constructor() { super('the actor\'s ceiling holds this dispatch'); this.name = 'CeilingReached'; }
}

/** A single-flight task with another run of it live in the Project: the write refused, and the dispatch is skipped rather than queued. */
export class AlreadyRunning extends Error {
  constructor() { super('another run of this task is live'); this.name = 'AlreadyRunning'; }
}

/** A queued row the drain found no longer queued: another drain launched it, or it failed. */
class NotQueued extends Error {
  constructor() { super('the run is not queued'); this.name = 'NotQueued'; }
}

/** A runtime refusal to accept work during drain or loss of its execution channel. */
type RuntimeUnavailable = 'draining' | 'unreachable';

/** A launch refusal recorded as the run's terminal state. */
class LaunchRefused extends Error {
  constructor(message: string, options: { cause: unknown }) { super(message, options); this.name = 'LaunchRefused'; }
}

export class DispatchAdmissionRefused extends Error {
  constructor(readonly refusal: 'unknown_project' | 'capability_off', readonly capability?: ProjectCapability) {
    super(DISPATCH_REFUSAL_MESSAGE[refusal]);
    this.name = 'DispatchAdmissionRefused';
  }
}

/** A prepared dispatch's current Project admission, read after its atomic write refuses. */
async function dispatchAdmissionRefusal(env: ServerEnv, prepared: PreparedDispatch, options: { curationPreview?: boolean } = {}): Promise<DispatchAdmissionRefused | null> {
  if (!(await projectWorkEnabled(env.db, prepared.projectId))) return new DispatchAdmissionRefused('unknown_project');
  const capability = capabilityOf(prepared.task);
  return !isCurationPreview(prepared.task, { dryRun: options.curationPreview }) && capability !== null && !(await capabilityOn(env.db, prepared.projectId, capability))
    ? new DispatchAdmissionRefused('capability_off', capability) : null;
}

/** The runtime already holds the run named by this launch. */
export class RuntimeAlreadyHolding extends Error {
  constructor(message: string) { super(message); this.name = 'RuntimeAlreadyHolding'; }
}

/** The runtime queues a launch it cannot accept at this instant. */
export class RuntimeDraining extends Error {
  constructor(message: string, readonly why: RuntimeUnavailable = 'draining', readonly runId?: string) {
    super(message);
    this.name = 'RuntimeDraining';
  }
}

/**
 * Whether a prepared dispatch may launch now, or which limit holds it.
 * Reads the limits and the load fresh on every ask, so a limit changed in
 * Settings applies to the next dispatch and the next drain alike.
 */
async function admitDispatch(env: ServerEnv, task: string, now: number, limits?: DispatchLimits, exclude?: string): Promise<HeldBy | null> {
  const [read, load] = await Promise.all([
    limits === undefined ? readDispatchLimits(env) : Promise.resolve(limits),
    // A row already in the table is admitted against the others; a fresh
    // dispatch has none to leave out.
    dispatchLoad(env.db, task, now, exclude),
  ]);
  return heldBy(load, read);
}

/**
 * Dispatch a prepared task: launch it now, or hold it in the queue under the
 * limit that holds it. The launch's own write carries the limit check, so a
 * dispatch that reads the load as free and then loses the race to another is
 * queued rather than launched past the limit.
 */
export async function dispatchPrepared(env: ServerEnv, prepared: PreparedDispatch, spec: LaunchSpec, now: number, options: { singleFlight?: boolean; ceiling?: ActorCeiling; actor?: MemberWriteActor } = {}): Promise<({ queued: false } & Launched) | ({ queued: true } & Queued)> {
  const limits = await readDispatchLimits(env);
  const held = await admitDispatch(env, prepared.task, now, limits);
  // Neither front door runs a harness. A worker-served task waits in the claim
  // queue whatever the load is, and a limit that holds it is still the holder
  // recorded on the run: a run past one is queued behind that limit rather than
  // behind a worker, which is what an operator reads on the run.
  if (prepared.servedBy === 'worker') return { queued: true, ...(await enqueueDispatch(env, prepared, spec, held ?? 'worker', now, options)) };
  if (held !== null) return { queued: true, ...(await enqueueDispatch(env, prepared, spec, held, now, options)) };
  try {
    return { queued: false, ...(await launchDispatch(env, prepared, spec, now, { limits, singleFlight: options.singleFlight, ceiling: options.ceiling, actor: options.actor })) };
  } catch (err) {
    // The launch already returned the row to the queue; the dispatch waits there rather than being written twice.
    if (err instanceof RuntimeDraining && err.runId !== undefined) {
      return { queued: true, runId: err.runId, task: prepared.task, projectId: prepared.projectId, heldBy: 'runtime' };
    }
    if (!(err instanceof LimitReached)) throw err;
    const holder = (await admitDispatch(env, prepared.task, now, limits)) ?? 'concurrent_runs';
    return { queued: true, ...(await enqueueDispatch(env, prepared, spec, holder, now, options)) };
  }
}

/**
 * Hold a dispatch in the queue: a run row in `queued`, carrying the launch
 * asked of it and the limit that holds it, with no credential until it
 * launches. Wakes the Deployment so the drain follows as capacity returns.
 */
export async function enqueueDispatch(env: ServerEnv, prepared: PreparedDispatch, spec: LaunchSpec, held: HeldBy, now: number, options: { singleFlight?: boolean; ceiling?: ActorCeiling; actor?: MemberWriteActor } = {}): Promise<Queued> {
  const setup = [ensureAgentStatement(env.db, { id: HARNESS_AGENT_ID, name: HARNESS_AGENT_ID, provider: prepared.providerType, model: prepared.model, enabled: true }, now)];
  const runId = spec.runId ?? `${RUN_ID_PREFIX}${crypto.randomUUID()}`;
  const stored = storedSpecOf(spec);
  const scope = { projectId: prepared.projectId };
  if (!(await recordQueued(env.db, scope, { id: runId, agentId: HARNESS_AGENT_ID, task: prepared.task, instruction: spec.instruction ?? null, dryRun: spec.options?.dryRun === true, provider: prepared.providerType, model: prepared.model, heldBy: held, queuedAt: now, dispatchSpec: JSON.stringify(stored), runContext: runContextOf(spec, spec.timeoutSeconds ?? runTimeoutForTask(prepared.task) ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS) }, { ...options, setup }))) {
    const refusal = await dispatchAdmissionRefusal(env, prepared, { curationPreview: isCurationPreview(prepared.task, spec.options ?? {}) && options.actor?.authority === 'admin' });
    if (refusal !== null) throw refusal;
    if ((await getRun(env.db, scope, runId)) === null) {
      if (await ceilingHolds(env.db, options.ceiling)) throw new CeilingReached();
      if (options.singleFlight === true) throw new AlreadyRunning();
    }
    throw new Error('run id already taken');
  }
  try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
  return { runId, task: prepared.task, projectId: prepared.projectId, heldBy: held };
}

/**
 * Retire a harness credential.
 *
 * A run's credential exists for that run alone, and the row is what says which
 * one that is. The rule this function exists to make true: a credential is
 * revoked at the moment the row stops naming it, and at no other moment — so
 * every write that changes what a row names retires what it named before, in
 * the same breath, through here.
 *
 * What the gate over this holds is the dispatcher's own paths: no other caller
 * in `src/` reaches `revokeCredentialOfMember` for a harness credential except
 * the release a terminal run goes through. An operator revoking a credential by
 * id, or revoking the harness member itself, still reaches `auth/tokens.ts`
 * directly — that is an operator ending a credential the row still names, and
 * the run it names is left to the stale sweep, which closes it by its bound
 * like any run whose runtime went away.
 */
async function retireDispatchCredential(env: ServerEnv, tokenId: string | null, now: number): Promise<void> {
  if (tokenId === null) return;
  await revokeCredentialOfMember(env.db, HARNESS_MEMBER_ID, tokenId, now);
}

/**
 * End a queued run, and release what it holds.
 *
 * A queued row can carry the credential of a launch that may have started a
 * child; ending the row is the last moment anything can retire it, and after
 * the retention pass deletes the row nothing names it at all. Every terminal
 * transition of a queued row goes through here, which is what makes that true
 * of all of them rather than of the ones somebody remembered. The transition
 * itself reports what the row named, so the retirement follows the write rather
 * than a read that may be older than it.
 */
export async function endQueuedRun(
  env: ServerEnv,
  scope: { projectId: string },
  run: { id: string },
  now: number,
  outcome: { failed: string; errorCode: RunErrorCode; guard?:import('../db/runs/queue.js').QueueFailureGuard } | { skipped: string },
): Promise<boolean> {
  // Retiring the right credential requires the write's own answer: a drain that
  // relaunched and re-queued this row between the caller's read and this write
  // leaves the row naming one the caller never saw.
  const ended = 'failed' in outcome
    ? await failQueuedRun(env.db, scope, run.id, now, outcome.failed, outcome.errorCode,outcome.guard)
    : await skipQueued(env.db, scope, run.id, now, outcome.skipped);
  if (ended.applied) await retireDispatchCredential(env, ended.displaced, now);
  return ended.applied;
}

/**
 * Launch queued runs oldest first, checking stored preferences and availability,
 * then admitting each against the live load after earlier launches. Unavailable
 * harnesses hold their rows; terminal refusals fail them. Answers how many launched.
 */
export async function drainQueue(env: ServerEnv, now: number): Promise<number> {
  let launched = 0;
  const limits = await readDispatchLimits(env);
  for (const queued of await listQueuedAcrossProjects(env.db, DRAIN_BATCH)) {
    const scope = { projectId: queued.projectId };
    if (queued.task === null || queued.dispatchSpec === null) {
      await endQueuedRun(env, scope, queued, now, { failed: NO_LAUNCH_ERROR, errorCode: 'task_start_failed' });
      continue;
    }
    let stored: StoredSpec;
    try { stored = JSON.parse(queued.dispatchSpec) as StoredSpec; } catch {
      await endQueuedRun(env, scope, queued, now, { failed: NO_LAUNCH_ERROR, errorCode: 'task_start_failed' });
      continue;
    }
    if (await queuedRunSessionDeleted(env.db, queued.projectId, queued.id)) {
      await endQueuedRun(env, scope, queued, now, { skipped: DELETED_RUN_SKIP });
      continue;
    }
    const prepared = await prepareDispatch(env, queued.task, queued.projectId, { curationPreview: queued.task === CURATION_TASK && (await getRun(env.db, scope, queued.id))?.dryRun === 1 });
    if (!prepared.ok) {
      if (prepared.refusal === 'harness_unavailable') return launched;
      await endQueuedRun(env, scope, queued, now, { failed: DISPATCH_REFUSAL_MESSAGE[prepared.refusal], errorCode: 'task_start_failed' });
      continue;
    }
    // A worker-served run is not the drain's to launch: it waits in the claim
    // queue until a worker takes it, and the drain passes over it rather than
    // stopping, so a runtime-served run behind it still launches.
    if (prepared.prepared.servedBy === 'worker') continue;
    const held = await admitDispatch(env, queued.task, now, limits, queued.id);
    if (held !== null) {
      // A Deployment-wide holder holds every later row too; a per-task holder holds only this task's.
      if (DEPLOYMENT_WIDE_HOLDS.has(held)) return launched;
      continue;
    }
    // A task whose prompt the server builds has it built again here: the run
    // launches with the vault as it stands at this instant, and a Project that
    // has not moved past the artifact it already holds costs nothing.
    const built = await buildTaskInput(env, queued.task, queued.projectId, now, { runId: queued.id, fresh: stored.options?.fresh === true, params: stored.params });
    if (built !== null && built.unchanged) {
      await endQueuedRun(env, scope, queued, now, { skipped: INPUT_UNCHANGED });
      continue;
    }
    const rebuilt: Pick<LaunchSpec, 'instruction' | 'inputHash' | 'counts'> = built === null || built.unchanged
      ? {}
      : { instruction: built.input.instruction, inputHash: built.input.inputHash, counts: built.input.counts };
    try {
      await launchDispatch(env, prepared.prepared, { ...stored, ...rebuilt, runId: queued.id, fromQueue: true }, now, { limits });
      launched += 1;
    } catch (err) {
      // A runtime that is not taking runs takes none of the rows after this one either; this wake ends and the next retries.
      if (err instanceof RuntimeDraining) return launched;
      if (refused(err, RUN_SESSION_TOMBSTONED)) {
        await endQueuedRun(env, scope, queued, now, { skipped: DELETED_RUN_SKIP });
        continue;
      }
      if (err instanceof DispatchAdmissionRefused) {
        await endQueuedRun(env, scope, queued, now, { skipped: err.refusal });
        emit({ kind: 'task_skipped', task: queued.task, projectId: queued.projectId, skip: err.refusal });
        continue;
      }
      // Another drain took this row between the read and the write. It is that
      // drain's now; the rows after it are still this one's to try.
      if (err instanceof NotQueued) {
        emit({ kind: 'harness_drain_raced', runId: queued.id, task: queued.task, projectId: queued.projectId });
        continue;
      }
      // The write refused on a limit another launch reached first: the row stays queued for the next drain. A Deployment-wide holder holds every later row too.
      if (err instanceof LimitReached) {
        const holder = await admitDispatch(env, queued.task, now, limits, queued.id);
        if (holder !== null && DEPLOYMENT_WIDE_HOLDS.has(holder)) return launched;
        continue;
      }
      const detail = (err instanceof Error ? err.message : String(err)).slice(0, MAX_RUN_ERROR_CHARS);
      // The launch met terms that end the run: the row carries the refusal, and
      // the rows after it still get their turn.
      if (err instanceof LaunchRefused) {
        emit({ kind: 'harness_drain_refused', runId: queued.id, task: queued.task, projectId: queued.projectId, error: detail });
        continue;
      }
      // Anything else reaches this drain from before the row write: the row is
      // as the queue left it, and the next wake offers it again.
      emit({ kind: 'harness_drain_failed', runId: queued.id, task: queued.task, projectId: queued.projectId, error: detail });
    }
  }
  return launched;
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** Whether the bound runtime accepts this task. */
export function hasTaskRuntime(env: ServerEnv, task: string): boolean {
  return env.harnessLaunch !== undefined && (env.harnessTasks === undefined || env.harnessTasks.includes(task));
}

/**
 * Whether this Deployment can run `task` for `projectId` now, and with what.
 * Reads settings and, for a credentialed provider, opens the credential; writes
 * nothing and launches nothing.
 */
export async function prepareDispatch(env: ServerEnv, task: string, projectId: string, options: { curationPreview?: boolean } = {}): Promise<PrepareOutcome> {
  const gate = admissionForTask(task);
  if (gate === null) return { ok: false, refusal: 'unknown_task' };
  if (!(await projectWorkEnabled(env.db, projectId))) return { ok: false, refusal: 'unknown_project' };
  const capability = capabilityOf(task);
  if (!isCurationPreview(task, { dryRun: options.curationPreview }) && capability !== null && !(await capabilityOn(env.db, projectId, capability))) return { ok: false, refusal: 'capability_off', capability };

  // Unavailable tasks are refused before repository and provider requirements.
  if (UNLANDED_TASKS.includes(task)) return { ok: false, refusal: 'not_landed' };
  if (REQUIRED_REPOSITORY_TASKS.includes(task)) {
    const readiness = await repositoryReady(env, { projectId });
    if (readiness !== 'ready') return { ok: false, refusal: readiness === 'missing' ? 'repository_missing' : 'repository_unavailable' };
  }

  // A worker-served task queues and stops here. Its harness, and the credential
  // that harness reads, are resolved at the claim, where the worker's own
  // detection is known; nothing about a provider can be decided from settings
  // alone. A dispatch is never refused for want of one. It is refused for want
  // of an instruction: a worker hands its harness what the claim answers, and a
  // task the Deployment builds no prompt for would queue a row no claim could
  // ever hand out.
  if (!RUNTIME_SERVED_TASKS.includes(task)) {
    if (inputBuilderFor(task) === null) return { ok: false, refusal: 'no_instruction' };
    const admission = gate.kind === 'capture' ? CAPTURE_DRIVEN_ADMISSION : gate.kind === 'embedding' ? CAPTURE_DRIVEN_ADMISSION : gate.capability;
    return { ok: true, prepared: { task, projectId, servedBy: 'worker', providerType: null, model: null, provider: {}, credentialEnv: {}, admission } };
  }

  if (env.harnessLaunch === undefined) return { ok: false, refusal: 'harness_unavailable' };
  if (!hasTaskRuntime(env, task)) return { ok: false, refusal: 'not_landed' };
  const embedding = await embeddingWorkPlan(env, Date.now());
  if (embedding === null) return { ok: false, refusal: 'no_provider' };
  return { ok: true, prepared: { task, projectId, servedBy: 'runtime', providerType: 'embedding', model: embedding.model, provider: {}, credentialEnv: {}, admission: CAPTURE_DRIVEN_ADMISSION } };
}

/** Whether an actor's ceiling is full, read after a write refused: the count the write compared against. */
async function ceilingHolds(db: ServerEnv['db'], ceiling: ActorCeiling | undefined): Promise<boolean> {
  return ceiling !== undefined && (await deploymentTaskEntriesSince(db, ceiling.task, ceiling.sinceMs, ceiling.actor, ceiling.projectId)) >= ceiling.perDay;
}

/**
 * Launch a prepared dispatch: the runtime's member and agent rows, a credential
 * minted for this run alone, the run's row written `pending` with the
 * dispatch's parameters as its context, and in-process work started with
 * the whole dispatch as its environment. The row is the server's record of
 * the dispatch — the runtime's claim moves it to `running` and changes none
 * of it. Rejects when the runtime refuses to start, after marking the row
 * failed; the caller decides what its own state does then.
 */
export async function launchDispatch(env: ServerEnv, prepared: PreparedDispatch, spec: LaunchSpec, now: number, options: { limits?: DispatchLimits; singleFlight?: boolean; ceiling?: ActorCeiling; actor?: MemberWriteActor } = {}): Promise<Launched> {
  if (!hasTaskRuntime(env, prepared.task) || env.harnessLaunch === undefined) throw new Error('harness runtime unbound after preparation');
  const timeoutSeconds = spec.timeoutSeconds ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS;
  const mint = await mintWrite(env.db, { memberId: HARNESS_MEMBER_ID, machineId: HARNESS_MACHINE_ID }, now, null, NO_RUNTIME_CLAIMS, { rotates: false });
  const minted = mint.issued;
  const setup = [
    ensureMemberStatement(env.db, HARNESS_MEMBER_ID, now, 'member', 'harness runtime'),
    ensureAgentStatement(env.db, { id: HARNESS_AGENT_ID, name: HARNESS_AGENT_ID, provider: prepared.providerType, model: prepared.model, enabled: true }, now),
    mint.statement,
  ];

  const runId = spec.runId ?? `${RUN_ID_PREFIX}${crypto.randomUUID()}`;
  // The run's bound rides its context with the task's parameters, so the sweep
  // that fails a run whose runtime went away reads the same bound the runtime
  // received. A parameter reader ignores the key it does not name.
  // The hash of the material the server built this run's prompt from rides the
  // context beside the bound, so the route that writes the run's artifact takes
  // it from the row rather than from the runtime's word.
  const runContext = runContextOf(spec, timeoutSeconds);
  const scope = { projectId: prepared.projectId };
  // A re-queued row carries the credential of the child an earlier launch may
  // have started; the launch below replaces it, and what becomes of it depends
  // on whether that child is still running.
  // A queued row moves to pending for this credential; any other id is recorded afresh. Either way the row exists before
  // the launch, and the write itself carries the limit check when limits are given.
  const capability = capabilityOf(prepared.task);
  const admission = { limits: options.limits ?? NO_LIMITS, now, singleFlight: options.singleFlight === true,
    ...(capability === null ? {} : { capability }),
    actor: options.actor, setup, ...(options.ceiling === undefined ? {} : { ceiling: options.ceiling }) };
  // Nothing names this credential until the write lands, so a store that throws
  // anywhere between the mint and that write retires it on its way out.
  let carried: string | null;
  let recorded: boolean;
  try {
    carried = spec.fromQueue === true ? (await getRun(env.db, scope, runId))?.dispatchedBy ?? null : null;
    recorded = spec.fromQueue === true
      ? await launchQueued(env.db, scope, runId, { task: prepared.task, dispatchedBy: minted.tokenId, startedAt: now, runContext, instruction: spec.instruction ?? null, provider: prepared.providerType, model: prepared.model }, admission)
      : await recordDispatch(env.db, scope, { id: runId, agentId: HARNESS_AGENT_ID, task: prepared.task, instruction: spec.instruction ?? null, dryRun: spec.options?.dryRun === true, provider: prepared.providerType, model: prepared.model, runContext, dispatchedBy: minted.tokenId, startedAt: now, dispatchSpec: JSON.stringify(storedSpecOf(spec)) }, admission);
  } catch (error) {
    await retireDispatchCredential(env, minted.tokenId, now);
    throw error;
  }
  if (!recorded) {
    // No row names this credential: the write above changed nothing, and the
    // caller learns whether a limit or the row's own state refused it.
    await retireDispatchCredential(env, minted.tokenId, now);
    const refusal = await dispatchAdmissionRefusal(env, prepared, { curationPreview: isCurationPreview(prepared.task, spec.options ?? {}) && options.actor?.authority === 'admin' });
    if (refusal !== null) throw refusal;
    const existing = await getRun(env.db, scope, runId);
    if (spec.fromQueue === true) {
      if (existing === null || existing.status !== 'queued') throw new NotQueued();
      throw new LimitReached();
    }
    if (existing !== null) throw new Error('run id already taken');
    if (await ceilingHolds(env.db, options.ceiling)) throw new CeilingReached();
    if (options.singleFlight === true && (await hasLiveTaskRun(env.db, scope, prepared.task))) throw new AlreadyRunning();
    throw new LimitReached();
  }
  /**
   * What a launch that reached a runtime answers.
   *
   * The row names `minted` from the write above; `carried` is what it named
   * before, and no attempt is coming back for it.
   */
  // Only a runtime-served dispatch reaches a launch, and one always names its
  // provider: a worker-served task returns from `dispatchPrepared` before here.
  const provider = prepared.providerType ?? 'unknown';
  const landed = async (options: { retire?: string | null } = {}): Promise<Launched> => {
    if (options.retire !== minted.tokenId) await retireDispatchCredential(env, options.retire ?? null, now);
    try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
    return { runId, task: prepared.task, projectId: prepared.projectId, timeoutSeconds, provider };
  };

  try {
    await env.harnessLaunch({
    runId,
    timeoutSeconds,
    envVars: {
      MYCO_SERVER_URL: spec.serverUrl,
      MYCO_MEMBER_TOKEN: minted.token,
      MYCO_PROJECT: prepared.projectId,
      MYCO_RUN_ID: runId,
      MYCO_TASK: prepared.task,
      MYCO_TASK_ADMISSION: prepared.admission,
      MYCO_TIMEOUT_SECONDS: String(timeoutSeconds),
      MYCO_RUN_REMAINING_MS: String(await runRemainingMs(env.db, { projectId: prepared.projectId }, runId)),
      MYCO_PROVIDER_JSON: JSON.stringify(prepared.provider),
      ...(prepared.model === null ? {} : { MYCO_MODEL: prepared.model }),
      ...(prepared.task === 'embedding-reconcile' && prepared.model !== null ? { MYCO_CLAIM_MODEL: heldPartition(prepared.model).label } : {}),
      ...(runContext === null ? {} : { MYCO_TASK_PARAMS: runContext }),
      ...prepared.credentialEnv,
    },
  });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The runtime is running this run already, under the credential it started
    // with: the row names that one again, and the one minted here named nothing.
    if (error instanceof RuntimeAlreadyHolding) {
      // The restore writes from `pending` alone. Where it landed the row names
      // `carried`; where it did not, the row has moved — a sweep, a terminal
      // write — and what it names now is what decides. Either way the row's own
      // credential is kept and the other retired.
      const restored = carried !== null && await restoreDispatchCredential(env.db, scope, runId, carried);
      const names = restored ? carried : (await getRun(env.db, scope, runId))?.dispatchedBy ?? null;
      for (const token of new Set([minted.tokenId, carried])) {
        if (token !== null && token !== names) await retireDispatchCredential(env, token, now);
      }
      return landed();
    }
    if (error instanceof RuntimeDraining) {
      // The row goes back to the queue naming the oldest credential still in
      // play: where a launch is answered late, that is the one its child holds.
      // `returnToQueue` writes from `pending` alone, so a row a claim has
      // already moved keeps what it holds and this branch does not apply.
      const keeps = carried ?? minted.tokenId;
      const returned = await returnToQueue(env.db, scope, runId, {
        heldBy: 'runtime', dispatchSpec: JSON.stringify(storedSpecOf(spec)), credential: keeps, now,
      });
      if (returned) {
        await retireDispatchCredential(env, keeps === minted.tokenId ? null : minted.tokenId, now);
        if (error.why === 'unreachable') {
          emit({ kind: 'harness_unreachable', runId, task: prepared.task, projectId: prepared.projectId, error: message });
        } else {
          emit({ kind: 'harness_draining', runId, task: prepared.task, projectId: prepared.projectId, error: message });
        }
        throw new RuntimeDraining(message, error.why, runId);
      }
      // The row moved on: the credential the launch just minted is the one its
      // child claims under, and the one an earlier attempt left is dead.
      return landed({ retire: carried });
    }
    // The run is over, so the row names neither of them any more.
    await retireDispatchCredential(env, minted.tokenId, now);
    await retireDispatchCredential(env, carried, now);
    await applyRunUpdate(env.db, scope, runId, { status: 'failed', completed_at: now, error: `${LAUNCH_REFUSED_ERROR}: ${message}`.slice(0, MAX_RUN_ERROR_CHARS) }, undefined, 'task_start_failed');
    throw new LaunchRefused(message, { cause: error });
  }
  return landed({ retire: carried });
}

/** Prepare and launch in one call, for a caller with no claim of its own to make between them. */
export async function dispatchTask(env: ServerEnv, task: string, projectId: string, spec: LaunchSpec, now: number, options: { ceiling?: ActorCeiling; actor?: MemberWriteActor } = {}): Promise<DispatchOutcome> {
  const prepared = await prepareDispatch(env, task, projectId, { curationPreview: spec.options?.dryRun === true && options.actor?.authority === 'admin' });
  if (!prepared.ok) return { dispatched: false, refusal: prepared.refusal, ...(prepared.providerType === undefined ? {} : { providerType: prepared.providerType }), ...(prepared.capability === undefined ? {} : { capability: prepared.capability }) };
  try {
    return { dispatched: true, ...(await dispatchPrepared(env, prepared.prepared, spec, now, options)) };
  } catch (error) {
    if (refused(error, RUN_SESSION_TOMBSTONED)) return { dispatched: false, refusal: 'not_landed' };
    if (!(error instanceof DispatchAdmissionRefused)) throw error;
    return { dispatched: false, refusal: error.refusal, ...(error.capability === undefined ? {} : { capability: error.capability }) };
  }
}

// ---------------------------------------------------------------------------
// Worker mode: the claim queue, the lease, and what returns a run to it (#1151)
// ---------------------------------------------------------------------------

/** What a claim answers a worker: the run, the harness chosen for it, the credentials it runs under, and what the worker lays out in the run's directory. */
interface ClaimedRun extends ClaimedRunRow {
  repository?: RepositoryCheckoutSpec;
  preparationTimeoutMs?: number;
  harness: string;
  profile: ExecutionProfile;
  runToken: string;
  attemptId: string;
  credentialEnv: Record<string, string>;
  leaseExpiresAt: number;
  timeoutSeconds: number;
  /** The standing rules the worker writes as the run's instructions file, or null for a task whose whole instruction is the prompt. */
  instructions: string | null;
}

type ClaimOutcome =
  | { claimed: true; run: ClaimedRun }
  | { claimed: false; reason: 'no_work' | 'no_harness' | 'lost_race' | 'at_limit' | 'paused' };

/**
 * The key a chosen agent's run is handed: nothing for a worker's own sign-in,
 * else its one slot in this server's store, opened here and nowhere else, or
 * the holder when the slot holds nothing the agent can use.
 */
type ClaimLogin = { credentialEnv: Record<string, string>; storedKey?: RunnerSecretVersion };

const claimLogin = (env: ServerEnv, now: number): LoginStep<ClaimLogin> => {
  const store = deploymentSecretStore(env.db, env.wrappingKey);
  const opened = new Map<string, ReturnType<typeof store.runnerKey>>();
  return async (harness, plan) => {
    if (plan.kind === 'worker-login') return { login: { credentialEnv: {} } };
    const pending = opened.get(plan.slot) ?? store.runnerKey(plan.slot, now);
    opened.set(plan.slot, pending);
    const key = await pending;
    if (key === null) return { reason: credentialUnavailable(harness) };
    const credentialEnv = credentialEnvFor(harness, key.key);
    if (Object.keys(credentialEnv).length === 0) return { reason: credentialUnavailable(harness) };
    if (key.failure !== null && !key.probeDue) return { reason: credentialUnavailable(harness, key.failure) };
    return { login: { credentialEnv, storedKey: key.version } };
  };
};

/** The executor a telemetry event names: a legacy worker's member credential, or a runner. */
const workerTelemetry = (worker: WorkerPrincipal): { tokenId: string } | { runnerId: string } =>
  worker.kind === 'member' ? { tokenId: worker.tokenId } : { runnerId: worker.runnerId };

/**
 * Name on each queued repository run the worker capability it waits for, while no worker heard from lately
 * (`CONTACT_RECENT_MS`) reports what it needs, so the dashboard says why no worker takes it; and put back the
 * ordinary wait for a worker once one does. `unmet` is the repository tasks the asking worker cannot take. Only the
 * ordinary wait and a capability's are rewritten: a run a limit holds keeps its limit.
 *
 * The capability named is the fleet's gap, not the asking worker's: the first the task needs that no worker heard
 * from lately (the asker included) reports. Every worker asking in turn therefore names the same one, so the label
 * holds still between polls in a mixed fleet. A task whose every capability some worker reports waits for a worker:
 * a worker that writes digests also checks out, so one of them takes it.
 */
async function recordCapabilityHolds(env: ServerEnv, reported: readonly string[], unmet: readonly string[], now: number, settings: ReadonlyMap<string, string>): Promise<void> {
  const recent = unmet.length === 0 ? [] : [reported, ...await recentWorkerCapabilities(env.db, now)];
  const held = new Map<CapabilityHold, string[]>();
  const served: string[] = [];
  for (const task of REPOSITORY_TASKS) {
    if (OUTCOME_TASKS.includes(task) && taskTierRefusal(task, settings) !== null) continue;
    const required = capabilitiesRequiredBy(task);
    const takenBySomeone = !unmet.includes(task) || recent.some((capabilities) => required.every((c) => capabilities.includes(c)));
    const needed = CAPABILITY_HOLDS.filter((hold) => required.includes(hold));
    const missing = takenBySomeone ? undefined
      : needed.find((hold) => !recent.some((capabilities) => capabilities.includes(hold)));
    if (missing === undefined) served.push(task);
    else held.set(missing, [...(held.get(missing) ?? []), task]);
  }
  await recordTaskHolder(env.db, served, CAPABILITY_HOLDS, 'worker');
  for (const [hold, tasks] of held) await recordTaskHolder(env.db, tasks, ['worker','budget', ...CAPABILITY_HOLDS.filter((other) => other !== hold)], hold, true);
}

type SelectedExecution = { harness: string; profile: ExecutionProfile } & ClaimLogin & LoginEvidence;

/** Resolve a task against one worker's offers in preference order, opening the chosen agent's login. */
export async function selectWorkerExecution(env: ServerEnv, task: string, offers: readonly OfferedHarness[], settings: ReadonlyMap<string, string>, worker?: WorkerPrincipal): Promise<{ selected: SelectedExecution | null; reason: string | null }> {
  return workerSelector(env, offers, Date.now(), worker)(task, settings);
}

/** Selects executions for one worker's claim, reading a runner's credential choices at the first selection and only then. */
function workerSelector(env: ServerEnv, offers: readonly OfferedHarness[], now: number, worker?: WorkerPrincipal) {
  let choices: Promise<Awaited<ReturnType<typeof runnerCredentialChoices>> | undefined> | undefined;
  const login = claimLogin(env, now);
  return async (task: string, settings: ReadonlyMap<string, string>, retry?: FallbackRetry): Promise<{ selected: SelectedExecution | null; reason: string | null }> => {
    choices ??= worker?.kind === 'runner' ? runnerCredentialChoices(env.db, worker.runnerId) : Promise.resolve(undefined);
    const { selected, reason } = await selectExecution(task, offers, settings, login, await choices, retry);
    if (selected === null) return { selected: null, reason };
    const { login: material, ...execution } = selected;
    return { selected: { ...execution, ...material }, reason };
  };
}

/** Keep profile holders based on the recent fleet's offers and current Settings. */
async function recordProfileHolds(env: ServerEnv, worker: { principal: WorkerPrincipal; harnesses: readonly OfferedHarness[]; capabilities?: readonly string[]; now: number }, settings: ReadonlyMap<string, string>): Promise<void> {
  const reports = (await recentWorkerReports(env.db, worker.now))
    .filter((report) => report.credentialId !== workerKey(worker.principal))
    .map((report) => ({ offers: report.offers, capabilities: report.capabilities, runner: report.runner, credentialChoices: report.credentialChoices }));
  reports.push({ offers: [...worker.harnesses], capabilities: [...(worker.capabilities ?? [])], runner: worker.principal.kind === 'runner', credentialChoices: worker.principal.kind === 'runner' ? await runnerCredentialChoices(env.db, worker.principal.runnerId) : undefined });
  const login = availableLogin(harnessCredentialAvailability(env.db, env.wrappingKey));
  for (const task of OUTCOME_TASKS) {
    const tierRefusal = taskTierRefusal(task, settings);
    if (tierRefusal !== null) {
      await recordTaskHolder(env.db, [task], ['worker','budget', ...CAPABILITY_HOLDS], tierRefusal, true);
      continue;
    }
    const { holder } = await fleetExecution(env, task, reports, settings, login);
    await recordTaskHolder(env.db, [task], holder==='worker'?['worker']:['worker','budget'], holder, true);
  }
}

/** Whether a recent eligible worker can execute this repository task with its required profile and capabilities. */
export async function repositoryWorkerAvailable(env: ServerEnv, task: string, now: number): Promise<boolean> {
  const [reports, settings] = await Promise.all([recentWorkerReports(env.db, now), claimSettings(env)]);
  return (await fleetExecution(env, task, reports, settings)).selected !== null;
}

/**
 * Take the oldest queued run this worker can run.
 *
 * The queue is peeked before anything is minted, so an idle poll costs no
 * credential; a mint whose claim then loses the race is retired at once, through
 * the one function allowed to revoke a harness credential. The row reaches
 * `running` and names its credential in the same statement, so a claim never
 * answers a credential the MCP surface cannot yet resolve.
 */
export async function claimNextRun(
  env: ServerEnv,
  worker: { principal: WorkerPrincipal; harnesses: readonly OfferedHarness[]; capabilities?: readonly string[]; now: number },
  retries = 0,
): Promise<ClaimOutcome> {
  if (worker.principal.kind === 'runner' && !(await runnerAcceptsWork(env.db, worker.principal.runnerId))) return { claimed: false, reason: 'paused' };
  // A task is offered only to a worker that reports everything it needs.
  const reported = worker.capabilities ?? [];
  const unmet = REPOSITORY_TASKS.filter((task) => !capabilitiesRequiredBy(task).every((c) => reported.includes(c)));
  const policy=await observedSettingsGuard(env.db,[...CLAIM_SETTING_LEAVES,...Object.values(LIMIT_LEAVES)],true);
  const settings = await claimSettings({...env,db:policy.view});
  const select = workerSelector(env, worker.harnesses, worker.now, worker.principal);
  // Holds name why queued rows wait, so a claim with no unclaimed queued row records none and seeks no head.
  const queued = await unclaimedQueued(env.db);
  if (queued) {
    await recordCapabilityHolds(env, reported, unmet, worker.now, settings);
    await recordProfileHolds(env, worker, settings);
  }
  const excluded = [...RUNTIME_SERVED_TASKS, ...unmet];
  const activation = await budgetActivation(env.db);
  if (!activation.active && queued) await recordTaskHolder(env.db, BUDGET_WORKER_TASKS, [null, 'worker'], 'budget');
  const claimLimits = await readDispatchLimits({ ...env, db: policy.view });
  const refusedHeads = new Set<string>();
  const waitingHeads = new Set<string>();
  const headKey=(row:ClaimCandidate)=>JSON.stringify([row.projectId,row.id]);
  const limitHolders=new Map<string,ReturnType<typeof heldBy>>();
  let limitHeld=false;
  const next = async () => {
    if(!queued)return null;
    if(!activation.active)return nextClaimable(env.db,excluded,{active:false,estimate:0,profileJson:''},worker.now,[...waitingHeads]);
    const heads=await queueHeads(env.db,excluded,[...waitingHeads]);
    for(const task of new Set(heads.map(row=>row.task))) {
      if(limitHolders.has(task))continue;
      const holder=heldBy(await dispatchLoad(env.db,task,worker.now),claimLimits);
      limitHolders.set(task,holder);
      const limitNames=['fleet',...Object.keys(LIMIT_LEAVES)];
      if(holder!==null) {
        limitHeld=true;
        await recordTaskHolder(env.db,[task],[null,'worker','budget',CARDS_PENDING_HOLD,...limitNames],holder,true);
      } else await recordTaskHolder(env.db,[task],limitNames,'worker');
    }
    return heads.find(row=>limitHolders.get(row.task)===null&&!refusedHeads.has(headKey(row)))??null;
  };
  const candidateRefusal = async (row: ClaimCandidate): Promise<string | null> => {
    if (await queuedRunSessionDeleted(env.db, row.projectId, row.id)) return DELETED_RUN_SKIP;
    if (!(await projectWorkEnabled(env.db, row.projectId))) return 'unknown_project';
    if (row.task === CURATION_TASK && isCurationPreview(row.task, { dryRun: (await getRun(env.db, { projectId: row.projectId }, row.id))?.dryRun === 1 })) return null;
    const capability = capabilityOf(row.task);
    return capability !== null && !(await capabilityOn(env.db, row.projectId, capability)) ? CAPABILITY_OFF : null;
  };
  const skipCandidate = async (row: ClaimCandidate, skip: string): Promise<void> => {
    await endQueuedRun(env, { projectId: row.projectId }, row, worker.now, { skipped: skip });
  };
  let candidate = await next();
  let chosen: SelectedExecution | null = null;
  let held = false;
  while (candidate !== null) {
    const refusal = await candidateRefusal(candidate);
    if (refusal !== null) {
      await skipCandidate(candidate, refusal);
      candidate = await next();
      chosen = null;
      continue;
    }
    if (candidate.task === EXTRACTION_TASK && await manualLearningNeedsCards(env.db, candidate.projectId, candidate.id)) {
      await recordQueueHolder(env.db, { projectId: candidate.projectId }, candidate.id, CARDS_PENDING_HOLD);
      refusedHeads.add(headKey(candidate));
      waitingHeads.add(headKey(candidate));
      candidate = await next();
      chosen = null;
      continue;
    }
    await recordQueueHolder(env.db, { projectId: candidate.projectId }, candidate.id, 'worker', { from: CARDS_PENDING_HOLD });
    const { selected } = await select(candidate.task, settings, candidate.fallbackRetry);
    chosen = selected;
    if (chosen !== null) {
      const price = await estimateForClaim(env.db,candidate.projectId,candidate.task,chosen.harness,chosen.profile);
      const budgetWait = await budgetHold(env.db,candidate.projectId,candidate.id,price.estimate,worker.now);
      if (budgetWait !== null) {
        await recordQueueHolder(env.db,{projectId:candidate.projectId},candidate.id,budgetWait,budgetWait==='budget'?{usd:price.estimate,at:worker.now}:undefined);
        refusedHeads.add(headKey(candidate));
        candidate=await next();
        chosen=null;
        continue;
      }
      break;
    }
    held = true;
    if (candidate.fallbackRetry === undefined) excluded.push(candidate.task);
    else { refusedHeads.add(headKey(candidate)); waitingHeads.add(headKey(candidate)); }
    candidate = await next();
  }
  const pull = async (): Promise<ClaimOutcome | null> => {
    const pulled = activation.active ? await pullAtClaim(env, worker, excluded, select, { policy, settings, limits: claimLimits, activation }) : null;
    return pulled === 'queued' ? retries<2 ? claimNextRun(env,worker,retries+1) : { claimed:false,reason:'lost_race' } : pulled;
  };
  if (candidate === null || chosen === null) {
    const pulled = await pull();
    if (pulled !== null) return pulled;
  }
  if (candidate === null || chosen === null) return { claimed: false, reason: held ? 'no_harness' : limitHeld&&refusedHeads.size===0?'at_limit':'no_work' };
  const { harness, credentialEnv } = chosen;
  // What the claiming machine's harness listed the requested model as resolving to, so the run's model is judged against it.
  const catalogOwner: CatalogOwner = worker.principal.kind === 'member' ? { kind: 'machine', machineId: worker.principal.machineId } : { kind: 'runner', runnerId: worker.principal.runnerId };
  const resolvesTo = await catalogResolution(env.db, catalogOwner, harness, chosen.profile.model, worker.now);
  const profile = resolvesTo === undefined ? chosen.profile : { ...chosen.profile, resolvesTo };

  // A task whose prompt the server builds has it built again here: the run
  // reads the vault as it stands at the instant a worker takes it, rather than
  // as it stood at the dispatch. A Project that has not moved past the artifact
  // it already holds is skipped where it waits, before anything is minted,
  // through the release every queued row goes terminal by.
  let stored: StoredSpec | null = null;
  try { stored = candidate.dispatchSpec === null ? null : JSON.parse(candidate.dispatchSpec) as StoredSpec; } catch { stored = null; }
  const scope = { projectId: candidate.projectId };
  // A run of a task whose capability the Project turned off after it queued is skipped where it waits, naming why:
  // held, it would stand at the head of the queue for good. The claim's own write checks it again.
  const skipRefused = async (skip: string): Promise<ClaimOutcome> => {
    await skipCandidate(candidate, skip);
    return claimNextRun(env, worker);
  };
  const retry = candidate.fallbackRetry;
  const pulledKey = stored?.pulledKey;
  const stage = retry === undefined || pulledKey === undefined ? undefined : pulledStages().find(stage => stage.task === candidate.task);
  const pulledRetry = stage === undefined || pulledKey === undefined || retry?.subject == null ? null
    : { stage, item: { projectId: candidate.projectId, key: pulledKey, subject: retry.subject, observed: null } };
  const retryInput = pulledRetry === null ? null : await pulledRetry.stage.build(env, pulledRetry.item, worker.now);
  if (pulledRetry !== null && retryInput === null) return skipRefused(NOTHING_DUE);
  const built = retryInput === null
    ? await buildTaskInput(env, candidate.task, candidate.projectId, worker.now, { runId: candidate.id, fresh: stored?.options?.fresh === true, params: stored?.params, dryRun: candidate.task === CURATION_TASK && (await getRun(env.db, scope, candidate.id))?.dryRun === 1 })
    : { unchanged: false as const, input: retryInput };
  if (built === null && candidate.task === CURATION_TASK && stored?.options?.dryRun === true) return skipRefused('no_qualifying_group');
  if (built === null && candidate.task === EXTRACTION_TASK) return skipRefused(NOTHING_DUE);
  const builder = inputBuilderFor(candidate.task);
  if (built === null && builder?.emptySkip !== undefined) return skipRefused(builder.emptySkip);
  if (built !== null && built.unchanged) {
    await endQueuedRun(env, scope, { id: candidate.id }, worker.now, { skipped: INPUT_UNCHANGED });
    return { claimed: false, reason: 'no_work' };
  }
  // A run with nothing to say to its harness is ended here, before anything is
  // minted: handed out, it would end its turn having called nothing, and the
  // worker would report a run that did nothing as a run that finished.
  const instruction = instructionFor(built, candidate.instruction, builder !== null || pulledRetry !== null);
  if (instruction === null) {
    await endQueuedRun(env, scope, { id: candidate.id }, worker.now, { failed: uninstructedError(candidate.task), errorCode: 'task_start_failed' });
    // The next row is taken now; a worker told `no_work` sleeps a poll interval per such row.
    return claimNextRun(env, worker);
  }

  const limits = await readDispatchLimits(env);
  const price = await estimateForClaim(env.db,candidate.projectId,candidate.task,harness,profile);
  const claimed = await claimQueuedRun(env, candidate, {
    worker: worker.principal, leaseExpiresAt: worker.now + WORKER_LEASE_MS, harness, agentVersion: reportedAgentVersion(worker.harnesses, harness), profile, now: worker.now, capabilities:worker.capabilities,
    settingsGuard:policy.revisions, storedKey: chosen.storedKey, login: chosen,
    ...(built !== null && !built.unchanged ? { input: built.input } : {}),
    ...(pulledRetry === null || retryInput === null ? {} : {
      queuedStageWrites: (attemptId: string) => pulledRetry.stage.claimed?.(env.db, pulledRetry.item, retryInput,
        { runId: candidate.id, dispatchedBy: attemptId }, worker.now) ?? [],
    }),
  });
  const row=claimed?.row ?? null;
  const minted=claimed?.issued;
  if (row === null) {
    if (worker.principal.kind === 'runner' && !(await runnerAcceptsWork(env.db, worker.principal.runnerId))) return { claimed: false, reason: 'paused' };
    const refusal = await candidateRefusal(candidate);
    if (refusal !== null) return skipRefused(refusal);
    if (candidate.task === PLAN_CURATION_TASK && built !== null && !built.unchanged && retries < 2) {
      const sessions = planAssignmentSessions({ task: candidate.task, run_context: JSON.stringify(built.input.context) });
      if ((await tombstonedAmong(env.db, candidate.projectId, sessions)).size > 0) return claimNextRun(env, worker, retries + 1);
    }
    const held = await admitDispatch(env, candidate.task, worker.now, limits, candidate.id);
    if (held === null) {
      const budgetWait = await budgetHold(env.db,candidate.projectId,candidate.id,price.estimate,worker.now);
      await recordQueueHolder(env.db,scope,candidate.id,budgetWait ?? 'worker',budgetWait==='budget'?{usd:price.estimate,at:worker.now}:undefined);
      return activation.active && retries<2 ? claimNextRun(env,worker,retries+1) : { claimed:false,reason:'lost_race' };
    }
    await recordQueueHolder(env.db, scope, candidate.id, held);
    return { claimed: false, reason: 'at_limit' };
  }

  if(claimed===null || minted===undefined) throw new Error('A claimed run requires its issued credential');
  return {
    claimed: true,
    run: {
      ...row,
      instruction: claimed.input?.instruction ?? instruction,
      instructions: instructionsFileFor(built),
      ...(claimed.input?.repository === undefined ? {} : { repository: claimed.input.repository, preparationTimeoutMs: REPOSITORY_PREPARATION_TIMEOUT_MS }),
      harness,
      profile,
      runToken: minted.token,
      attemptId: minted.tokenId,
      credentialEnv,
      leaseExpiresAt: worker.now + WORKER_LEASE_MS,
      timeoutSeconds: runTimeoutForTask(row.task) ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS,
    },
  };
}

/**
 * Create the best due pulled run for this worker, or answer null when none is admitted. Each distinct stage switch is
 * read once first, and a claim with every stage switched off probes nothing more. The first selection uses the
 * settings and limits the claim already read. The selection is reasserted inside the claim's write; a refused write
 * reselects against fresh settings, at most `PULL_RESELECTIONS` times.
 * When the selected head does not fit the budget nothing is pulled: cheaper work never overtakes it.
 */
async function pullAtClaim(
  env: ServerEnv,
  worker: { principal: WorkerPrincipal; harnesses: readonly OfferedHarness[]; capabilities?: readonly string[]; now: number },
  excluded: readonly string[],
  select: Awaited<ReturnType<typeof workerSelector>>,
  read: { policy: Awaited<ReturnType<typeof observedSettingsGuard>>; settings: ReadonlyMap<string, string>; limits: DispatchLimits; activation: Awaited<ReturnType<typeof budgetActivation>> },
): Promise<ClaimOutcome | 'queued' | null> {
  const stages = (await switchedOnStages(env.db, pulledStages())).filter((stage) => !excluded.includes(stage.task));
  if (stages.length === 0) return null;
  for (let attempt = 0; attempt < PULL_RESELECTIONS; attempt += 1) {
    const policy = attempt === 0 ? read.policy : await observedSettingsGuard(env.db, [...CLAIM_SETTING_LEAVES, ...Object.values(LIMIT_LEAVES)], true);
    const settings = attempt === 0 ? read.settings : await claimSettings({ ...env, db: policy.view });
    const executions = new Map<string, SelectedExecution>();
    for (const task of new Set(stages.map((stage) => stage.task))) {
      const { selected } = await select(task, settings);
      if (selected !== null) executions.set(task, selected);
    }
    const compatible = stages.filter((stage) => executions.has(stage.task)).map(stage => {
      const chosen = executions.get(stage.task)!;
      return stage.withEstimate?.(estimateKey(stage.task, chosen.harness, chosen.profile)) ?? stage;
    });
    if (compatible.length === 0) return null;
    const queues: ServedQueue[] = [];
    for (const task of BUDGET_WORKER_TASKS.filter((task) => !excluded.includes(task) && !PULLED_ONLY_TASKS.includes(task))) {
      const { selected } = executions.has(task) ? { selected: executions.get(task)! } : await select(task, settings);
      if (selected !== null) queues.push({ task, estimateKey: estimateKey(task, selected.harness, selected.profile) });
    }
    const limits = attempt === 0 ? read.limits : await readDispatchLimits(env);
    const eligible: PulledStage[] = [];
    for (const stage of compatible) if (await pullCapacityAvailable(env.db, stage.task, limits, worker.now)) eligible.push(stage);
    const selection = await selectPulled(env.db, eligible, compatible, limits, worker.now);
    if (selection === null) return null;
    const { stage, item } = selection;
    const chosen = executions.get(stage.task)!;
    const budget = await pullBudgetAdmission(env.db, { projectId: item.projectId, task: stage.task, now: worker.now, execution: chosen, activation: read.activation });
    if (!budget.fits) {
      await recordPulledBudgetHold(env.db, { level: stage.level, task: stage.task, requiredUsd: budget.requiredUsd, at: worker.now });
      return null;
    }
    const catalogOwner: CatalogOwner = worker.principal.kind === 'member' ? { kind: 'machine', machineId: worker.principal.machineId } : { kind: 'runner', runnerId: worker.principal.runnerId };
    const resolvesTo = await catalogResolution(env.db, catalogOwner, chosen.harness, chosen.profile.model, worker.now);
    const profile = resolvesTo === undefined ? chosen.profile : { ...chosen.profile, resolvesTo };
    const input = await stage.build(env, item, worker.now);
    if (input === null) return null;
    const runId = `${RUN_ID_PREFIX}${crypto.randomUUID()}`;
    const claimed = await claimPulledRun(env, { projectId: item.projectId, id: runId, task: stage.task, subject: item.subject, key: item.key, input,
      assertions: [...selection.assertions,queuedPriority(queues,limits,worker.now)],
      claimed: (dispatchedBy: string) => [
        ...(stage.claimed?.(env.db, item, input, { runId, dispatchedBy }, worker.now) ?? []),
        clearPulledBudgetHolds({ levels: pulledStages().map(stage => stage.level), level: stage.level, now: worker.now,
          projectId: item.projectId, runId, attemptId: dispatchedBy }),
      ] }, {
      worker: worker.principal, leaseExpiresAt: worker.now + WORKER_LEASE_MS, harness: chosen.harness, agentVersion: reportedAgentVersion(worker.harnesses, chosen.harness), profile, now: worker.now, capabilities:worker.capabilities,
      settingsGuard:policy.revisions, storedKey: chosen.storedKey, login: chosen,
    });
    if (claimed === null) {
      if (worker.principal.kind === 'runner' && !(await runnerAcceptsWork(env.db, worker.principal.runnerId))) return { claimed: false, reason: 'paused' };
      if (await queuedAdmissible(env.db, queues, limits, worker.now)) return 'queued';
      continue;
    }
    return {
      claimed: true,
      run: {
        ...claimed.row, instruction: claimed.input?.instruction ?? input.instruction, instructions: input.instructions ?? null,
        ...(claimed.input?.repository === undefined ? {} : { repository: claimed.input.repository, preparationTimeoutMs: REPOSITORY_PREPARATION_TIMEOUT_MS }), harness: chosen.harness, profile,
        runToken: claimed.issued.token, attemptId: claimed.issued.tokenId, credentialEnv: chosen.credentialEnv,
        leaseExpiresAt: worker.now + WORKER_LEASE_MS, timeoutSeconds: runTimeoutForTask(stage.task) ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS,
      },
    };
  }
  return null;
}

/** Extend a lease this worker still holds, on the attempt it names when it names one. `held: false` says the lease is gone, and the worker stops driving a run it no longer owns. */
export async function renewLease(env: ServerEnv, worker: { principal: WorkerPrincipal; now: number }, run: { projectId: string; runId: string; attemptId?: string }): Promise<{ held: boolean; expiresAt: number }> {
  const expiresAt = worker.now + WORKER_LEASE_MS;
  const { principal } = worker;
  if (principal.kind === 'runner' && run.attemptId === undefined) return { held: false, expiresAt };
  const contact = principal.kind === 'member'
    ? await workerContactWrite(env.db, { credentialId: principal.tokenId, machineId: principal.machineId, now: worker.now }, run)
    : runnerContactWrite(env.db, { runnerId: principal.runnerId, now: worker.now }, run, principal);
  const stored = await renewRunLeaseExpiry(env.db, { projectId: run.projectId }, run.runId, principal, expiresAt, worker.now, run.attemptId, contact);
  return { held: stored !== null, expiresAt: stored ?? expiresAt };
}

/**
 * End a run the caller leases.
 *
 * The lease is what authorizes the write, not the dispatch credential: the
 * worker drives the run, the harness child holds the run credential, and only
 * one of them can say the run is over. The credential is retired as the row
 * stops naming it, through the one function that owns that rule.
 *
 * **The worker reports; the Deployment judges.** A worker sees a harness end
 * its turn, which is a fact about the harness rather than about the task: a
 * harness that never called the Deployment ends its turn the same way one that
 * did its work does. So a `completed` report is held to the task's own close
 * rule (`core/run-postconditions.ts`) against the evidence the store holds, and
 * a run that owes work it did not do is recorded `failed` with what it owed. The
 * report is still accepted either way — the lease ends and the credential is
 * retired — for a run that is over whatever it left behind; only the OUTCOME is
 * the Deployment's. The launch seam judges the same rule at `handleUpdateRun`,
 * so both front doors answer alike.
 */
export async function endLeasedRun(
  env: ServerEnv,
  worker: { principal: WorkerPrincipal; now: number; clock?: () => number },
  run: { projectId: string; runId: string; status: 'completed' | 'failed'; error?: string | null; usage?: WorkerUsage | null; identity?: ExecutionIdentity; accountingVersion?: number; attemptId?: string; refusal?: ProfileRefusal | null; repositoryFailure?: unknown; harnessStop?: HarnessStop | null },
): Promise<{ ended: boolean; reason?: string; status?: 'completed' | 'failed' }> {
  const clock = worker.clock ?? (() => worker.now);
  const prepared = await prepareWorkerEnd(env, { worker: worker.principal, clock }, run);
  if ('held' in prepared) return { ended: false, reason: prepared.reason };
  const { row, unmet, status, update, errorCode, context, runnerSecretOutcome, fallbackRunId } = prepared;
  const now = clock();
  const statement = runUpdateStatement({ projectId: run.projectId }, run.runId, {
    ...update, completed_at: now,
  }, { lease: { worker: worker.principal, dispatchedBy: row.dispatchedBy, now }, errorCode, context, runnerSecretOutcome });
  if (statement === null) return { ended: false, reason: 'the lease is no longer held' };
  const accounting = settleAttemptCostStatement({projectId:run.projectId},run.runId,row.dispatchedBy,worker.principal,now,
    typeof update.cost_usd==='number'?update.cost_usd:null,typeof update.cost_source==='string'?update.cost_source:null);
  const [, changed, retired] = await commit(env.db, accounting, statement,
    retireEndedAttemptCredentialWrite(now, HARNESS_MEMBER_ID, { tokenId: row.dispatchedBy, projectId: run.projectId, runId: run.runId }),
    ...(fallbackRunId === undefined ? [] : [retryOnRunnerSignIn(run.projectId, run.runId, row.dispatchedBy, fallbackRunId)]));
  if (changed!.results.length === 0) return { ended: false, reason: 'the lease is no longer held' };
  emit({ kind: 'credential_revoked', tokenId: row.dispatchedBy, revokedBy: HARNESS_MEMBER_ID, revoked: retired!.results.length === 1 });
  if (unmet !== null) {
    emit({ kind: 'run_postcondition_unmet', runId: run.runId, projectId: run.projectId, task: row.task, reported: run.status, unmet, ...workerTelemetry(worker.principal) });
  }
  emitLateHarnessError(run.projectId, row, context);
  return { ended: true, status };
}

/** Settle expired attempts and retire their exact credentials, then prune inactive worker metadata. */
export async function expireLeases(env: ServerEnv, now: number): Promise<number> {
  let settled = 0;
  for (const lapsed of await lapsedLeases(env.db, now, DRAIN_BATCH)) {
    if (!(await settleLapsedLease(env.db, { projectId: lapsed.projectId }, lapsed.id, lapsed.owner, lapsed.dispatchedBy, now))) continue;
    await retireDispatchCredential(env, lapsed.dispatchedBy, now);
    settled += 1;
    emit({ kind: 'worker_lease_expired', runId: lapsed.id, projectId: lapsed.projectId,
      ...(lapsed.owner?.kind === 'runner' ? { runnerId: lapsed.owner.runnerId } : { tokenId: lapsed.owner?.leasedBy ?? null }) });
  }
  // The same sweep retires a worker unheard from past the contact horizon, bounded
  // like the lease batch above, and only after its row is stored in an export. A
  // worker holding a live lease keeps its row whatever its age.
  await pruneWorkerContacts(env, now, WORKER_CONTACT_RETENTION_MS, DRAIN_BATCH);
  // And the model lists no machine has renewed within their freshness window, bounded the same way.
  await pruneModelCatalogs(env.db, now, DRAIN_BATCH);
  // And forgets a repository no machine has reported for a month, bounded the same way.
  await pruneUncaptured(env.db, now, DRAIN_BATCH);
  return settled;
}
