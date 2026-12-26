/**
 * The clock's own dispatches: every task the Deployment schedules, considered
 * for every Project it holds, on each wake.
 *
 * The gates run in the order the 1.4 daemon applied them — a Deployment-wide
 * switch, the Project's own recency, whether the task is already live, the
 * interval (shortened under backlog), the state the task runs in, a named
 * precondition, the per-day ceiling — and the dispatcher takes what passes,
 * launching or queueing as the limits say. Durable refusal state
 * spans wakes; schedule facts and worker availability are fresh for each wake.
 * Atomic admission refuses duplicate overlapping dispatches.
 *
 * A dispatch limit and a per-day ceiling answer differently, and the difference
 * is the point: a limit QUEUES, a ceiling REFUSES (`ceilingSkipId`).
 */
import { repositoryFailureRead, type RepositoryFailureStreak } from '../db/runs/repository-failures.js';
import { RUN_ID_PREFIX } from '../constants.js';
import { REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { repositoryReady } from './repositories.js';
import type { ServerEnv } from './adapters.js';
import { AlreadyRunning, DispatchAdmissionRefused, dispatchPrepared, HARNESS_AGENT_ID, prepareDispatch, repositoryWorkerAvailable, type LaunchSpec } from './harness.js';
import { buildTaskInput, inputBuilderFor } from './task-inputs.js';
import type { PowerState } from './power.js';
import { ensureAgent } from '../db/runs/state.js';
import { INPUT_UNCHANGED } from '../db/schedule-entry.js';
import { recordSkipped } from '../db/runs/claim.js';
import { taskFactsKey, taskRunFacts, type TaskRunFacts } from '../db/runs/task-facts.js';
import { type ProjectCapability } from './settings.js';
import { enabledCapabilitiesRead } from '../db/settings/admission.js';
import { readSet } from '../db/index.js';
import { type TaskSchedule } from './jobs.js';
import { declared } from './declared.js';
import { admissionForTask, runTimeoutForTask } from './task-catalogue.js';
import { sessions_listProjects as listProjects } from '../read/catalog/sessions.js';
import { classify, emit } from '../telemetry.js';
import { schedulerState } from './scheduler-state.js';
import type { SkipReason } from '@goondocks/myco-shared/run-control';
import { CLOCK_ACTOR, decideTask as decide, LATER_WAKE_SKIPS, readScheduleFacts, type ScheduleFacts, type ScheduleSkip } from './schedule-decision.js';
export { CLOCK_ACTOR, readScheduleFacts };

/** The clock's decision: `schedule-decision.ts`'s rule, asking the fleet the dispatcher uses where the wake names no check of its own. */
export const decideTask = (env: ServerEnv, projectId: string, lastReceivedAt: number | null, task: string, schedule: TaskSchedule, state: PowerState,
  leaves: Parameters<typeof decide>[6], now: number, facts?: ScheduleFacts, workerAvailable = (name: string) => repositoryWorkerAvailable(env, name, now),
  passOver?: ReadonlySet<ScheduleSkip>): Promise<ScheduleSkip | null> => decide(env, projectId, lastReceivedAt, task, schedule, state, leaves, now, facts, workerAvailable, passOver);
import {
  ACCELERATORS,
  effectiveIntervalSeconds,
  PRE_CONDITIONS,
  scheduledTasks,
  scheduleLeaves,
  type ScheduleLeaves,
} from './schedule-rules.js';

const DAY_MS = 86_400_000;
const PERSISTENT_SKIP_INTERVAL_MS = DAY_MS;
const PERSISTENT_SKIPS = new Set<ScheduleSkip>(['repository_missing', 'repository_unavailable', 'worker_unavailable']);

/** A skip that needs someone's attention (a missing or unreachable repository, no worker) is emitted once per Project and task per day, or when it changes; a routine skip is not. */
async function emitScheduleSkip(env: ServerEnv, projectId: string, task: string, skip: ScheduleSkip, now: number): Promise<void> {
  if (!PERSISTENT_SKIPS.has(skip)) return;
  type SkipState = { skip: string; at: number };
  const valid = (value: unknown): value is SkipState => typeof value === 'object' && value !== null && 'skip' in value && 'at' in value
    && typeof value.skip === 'string' && PERSISTENT_SKIPS.has(value.skip as ScheduleSkip)
    && typeof value.at === 'number' && Number.isSafeInteger(value.at) && value.at >= 0 && value.at <= now;
  const state = schedulerState(env.db, projectId, `skip.${task}`, valid, now);
  const due = (previous: SkipState | null): boolean => previous === null || previous.skip !== skip || now - previous.at >= PERSISTENT_SKIP_INTERVAL_MS;
  if (!due((await state.read()).value)) return;
  let changed = false;
  await state.update(current => {
    changed = due(current);
    return changed ? { skip, at: now } : current!;
  });
  if (!changed) return;
  emit({ kind: 'task_skipped', task, projectId, skip });
}

/**
 * A ceiling refuses dispatch until the trailing 24-hour window has room.
 * Refusals share an id keyed by project, task and the window's filling instant.
 * Separate episodes can fill on the same UTC day; one episode can span midnight.
 * Replaced entries affect the filling instant but not the count, so a replacement
 * can produce an additional refusal row during an episode.
 * A zero ceiling uses one id for a project and task with no prior entry.
 * Skipped rows are excluded from the ceiling count; task names contain no `_`.
 */
const NO_ENTRY = 0;
const ceilingSkipId = (projectId: string, task: string, filledAt: number | null): string =>
  `${RUN_ID_PREFIX}ceiling_${projectId}_${task}_${filledAt ?? NO_ENTRY}`;

/**
 * A skip the clock records, carrying the harness identity its row points at.
 *
 * A skipped run names the harness agent as every other run does, and that row is
 * a foreign key. A Deployment that has never dispatched holds no such row —
 * a ceiling of zero refuses before any dispatch can declare it — so the identity
 * is declared here where none exists. An owner's own registration of it keeps
 * every field: this declares, it never edits.
 */
async function recordClockSkip(env: ServerEnv, projectId: string, task: string, reason: SkipReason, id: string, now: number): Promise<void> {
  await ensureAgent(env.db, { id: HARNESS_AGENT_ID, name: HARNESS_AGENT_ID, provider: null, model: null, enabled: true }, now);
  await recordSkipped(env.db, { projectId }, { id, agentId: HARNESS_AGENT_ID, task, reason, at: now });
}

/** Who a scheduled run is attributed to: the Deployment's own clock. */
/** Why the clock left a task alone this wake; a ceiling met is recorded on a run row, the rest are told. */
/**
 * Whether a later wake takes `task` in the Project by itself: scheduling is on, the schedule can dispatch at all (some
 * power state, a positive daily ceiling), and `decideTask` admits it once the `LATER_WAKE_SKIPS` waits are passed over.
 */
export async function laterWakeTakes(env: ServerEnv, projectId: string, lastReceivedAt: number | null, task: string, schedule: TaskSchedule, leaves: Pick<ScheduleLeaves, 'enabled' | 'activeWindowDays' | 'coldThresholdDays'>, now: number, facts: ScheduleFacts): Promise<boolean> {
  // A schedule no wake can ever dispatch is closed whatever this wake's skip says first: no power state, no daily run.
  if (!leaves.enabled || schedule.runIn.length === 0 || schedule.maxRunsPerDay === 0) return false;
  return await decideTask(env, projectId, lastReceivedAt, task, schedule, schedule.runIn[0]!, leaves, now, facts, undefined, LATER_WAKE_SKIPS) === null;
}

export interface ScheduleReport {
  /** Dispatches the clock made, launched or queued. */
  dispatched: number;
  /** Per-day ceilings met, each recorded as a skipped run. */
  skipped: number;
  /** Projects whose scheduling stopped on an error while the others went on; absent when none did. */
  failed?: number;
}

/**
 * One wake's scheduling. Every Project the Deployment holds is visited for
 * every scheduled task; a dispatch goes through the dispatcher like any other
 * and lands launched or queued. Deep sleep never reaches here: the tick runs
 * nothing at that depth.
 */
export async function runScheduledTasks(env: ServerEnv, state: PowerState, now: number, serverUrl: string): Promise<ScheduleReport> {
  const report: ScheduleReport = { dispatched: 0, skipped: 0 };
  const leaves = await scheduleLeaves(env);
  if (!leaves.enabled) return report;
  const tasks = scheduledTasks(leaves.overrides);
  if (tasks.length === 0) return report;
  const projects=await listProjects(env.db, { kind: 'unrestricted' });
  const eligible=projects.filter(project=>project.lastActivityAt!==null && now-project.lastActivityAt<=leaves.activeWindowDays*DAY_MS
    && (tasks.some(({schedule})=>schedule.runWhenCold===true)||now-project.lastActivityAt<=leaves.coldThresholdDays*DAY_MS));
  const facts = await readScheduleFacts(env, tasks.map(({ task }) => task), now,eligible.map(project=>project.projectId));
  const workers = new Map<string, Promise<boolean>>();
  const workerAvailable = (task: string): Promise<boolean> => {
    let available = workers.get(task);
    if (available === undefined) {
      available = repositoryWorkerAvailable(env, task, now);
      workers.set(task, available);
    }
    return available;
  };
  for (const project of projects) {
    try {
      for (const { task, schedule } of tasks) {
        const skip = await decideTask(env, project.projectId, project.lastActivityAt, task, schedule, state, leaves, now, facts, workerAvailable);
        if (skip === 'max_runs_per_day' || skip === 'reserved_runs_per_day') {
          // The entry that filled the window names the episode; it cannot move while the window stays full.
          const filledAt = facts.runs.get(taskFactsKey(project.projectId, task))?.lastEntryAt ?? null;
          await recordClockSkip(env, project.projectId, task, skip, ceilingSkipId(project.projectId, task, filledAt) + (skip === 'reserved_runs_per_day' ? '_reserved' : ''), now);
          report.skipped += 1;
          continue;
        }
        if (skip !== null) {
          await emitScheduleSkip(env, project.projectId, task, skip, now);
          continue;
        }
        const prepared = await prepareDispatch(env, task, project.projectId);
        if (!prepared.ok) {
          emit({ kind: 'task_skipped', task, projectId: project.projectId, skip: 'refused', refusal: prepared.refusal });
          continue;
        }
        // A task whose prompt the server builds is compared against the artifact
        // it last wrote: a Project that has not moved leaves a skipped row naming
        // that, and no model is called.
        const built = await buildTaskInput(env, task, project.projectId, now);
        if (built === null && inputBuilderFor(task)?.emptySkip !== undefined) {
          await emitScheduleSkip(env, project.projectId, task, 'precondition', now);
          continue;
        }
        if (built !== null && built.unchanged) {
          await recordClockSkip(env, project.projectId, task, INPUT_UNCHANGED, `${RUN_ID_PREFIX}${crypto.randomUUID()}`, now);
          report.skipped += 1;
          continue;
        }
        const input: Pick<LaunchSpec, 'instruction' | 'inputHash' | 'counts'> = built === null || built.unchanged
          ? {}
          : { instruction: built.input.instruction, inputHash: built.input.inputHash, counts: built.input.counts };
        try {
          // A skip-overlap task's write refuses beside another live run of it: two wakes deciding at once write one row.
          const budget = runTimeoutForTask(task);
          const outcome = await dispatchPrepared(env, prepared.prepared, {
            serverUrl, actor: CLOCK_ACTOR, ...input, ...(budget === null ? {} : { timeoutSeconds: budget }),
          }, now, { singleFlight: schedule.overlap === 'skip' });
          report.dispatched += 1;
        } catch (err) {
          if (err instanceof DispatchAdmissionRefused) {
            emit({ kind: 'task_skipped', task, projectId: project.projectId, skip: 'refused', refusal: err.refusal });
            continue;
          }
          if (!(err instanceof AlreadyRunning)) throw err;
        }
      }
    } catch (error) {
      report.failed = (report.failed ?? 0) + 1;
      emit({ kind: 'schedule_project_failed', projectId: project.projectId, error: classify(error, env.platform?.classifyError) });
    }
  }
  return report;
}
