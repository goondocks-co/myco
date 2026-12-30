/**
 * The scheduler's decision for one task in one Project, and the facts it reads. It opens no credential and dispatches
 * nothing, so a page that says why scheduled work waits asks the same rule the clock runs (`scheduled-tasks.ts`).
 */
import { repositoryFailureRead, type RepositoryFailureStreak } from '../db/runs/repository-failures.js';
import { REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { repositoryReady } from './repositories.js';
import type { ServerEnv } from './adapters.js';
import type { PowerState } from './power.js';
import { taskFactsKey, taskRunFacts, type TaskRunFacts } from '../db/runs/task-facts.js';
import { type ProjectCapability } from './settings.js';
import { enabledCapabilitiesRead } from '../db/settings/admission.js';
import { readSet } from '../db/index.js';
import { type TaskSchedule } from './jobs.js';
import { declared } from './declared.js';
import { admissionForTask } from './task-catalogue.js';
import { ACCELERATORS, effectiveIntervalSeconds, PRE_CONDITIONS, type ScheduleLeaves } from './schedule-rules.js';

const DAY_MS = 86_400_000;
export const CLOCK_ACTOR = 'clock';

export type ScheduleSkip = 'disabled' | 'already_running' | 'not_yet' | 'not_in_state' | 'precondition' | 'max_runs_per_day' | 'reserved_runs_per_day' | 'capability_off' | 'cold' | 'quiet' | 'refused' | 'input_unchanged' | 'uninstructed' | 'repository_missing' | 'repository_unavailable' | 'worker_unavailable' | 'repository_backoff';

/**
 * The skips that only wait for a later wake to take the task: its interval not yet passed, a run of it still in
 * flight, the day's runs used under a positive ceiling. Every other skip, and any added later, waits for a person.
 * `decideTask` passes over these when asked, so the gates behind them are still decided.
 */
export const LATER_WAKE_SKIPS: ReadonlySet<ScheduleSkip> = new Set<ScheduleSkip>(['not_yet', 'already_running', 'max_runs_per_day']);
export const NO_SKIPS: ReadonlySet<ScheduleSkip> = new Set();

/**
 * What one wake's schedule reads of the Deployment's Projects before it decides anything: each Project's runs of each
 * scheduled task, and the capabilities those tasks are admitted by. It is read once for every Project, in one round
 * trip, so the clock's cost does not grow with the Projects it holds. A wake's own dispatches and skips change only
 * the Project and task it decided, which it decides once, so one read serves the whole wake.
 */
export interface ScheduleFacts {
  runs: Map<string, TaskRunFacts>;
  /** `taskFactsKey(projectId, capability)` for every capability a Project has turned on. */
  capabilities: Set<string>;
  repositoryFailures?: RepositoryFailureStreak[];
}

const NO_RUNS: TaskRunFacts = { live: false, lastEntryAt: null, entriesSince: 0 };

/** The facts `decideTask` reads for `tasks`, for every Project or the one named. */
export async function readScheduleFacts(
  env: ServerEnv,
  tasks: readonly string[],
  now: number,
  projectId?: string | readonly string[],
): Promise<ScheduleFacts> {
  if (tasks.length === 0) return { runs: new Map(), capabilities: new Set() };
  const gated = [
    ...new Set(
      tasks.flatMap((task) => {
        const gate = admissionForTask(task);
        return gate?.kind === 'capability' ? [gate.capability as ProjectCapability] : [];
      }),
    ),
  ];
  const runs = taskRunFacts(tasks, now - DAY_MS, CLOCK_ACTOR, projectId);
  const repositories = repositoryFailureRead(projectId);
  const [runRows, capabilityRows, repositoryRows] = await readSet(env.db, runs.statement,
    enabledCapabilitiesRead(gated, projectId), repositories.statement);
  return {
    repositoryFailures: repositories.read(repositoryRows),
    runs: runs.read(runRows),
    capabilities: new Set(capabilityRows.map(({ projectId: held, capability }) => taskFactsKey(held, capability))),
  };
}

/**
 * Decide one task for one Project at this wake. Answers the skip by name,
 * or null when the task should be dispatched. Reads schedule facts for this Project
 * where none are supplied, using the current declared schedule.
 */
export async function decideTask(env: ServerEnv, projectId: string, lastReceivedAt: number | null, task: string, schedule: TaskSchedule, state: PowerState, leaves: Pick<ScheduleLeaves, 'activeWindowDays' | 'coldThresholdDays'>, now: number, facts: ScheduleFacts | undefined, workerAvailable: (name: string) => Promise<boolean>, passOver: ReadonlySet<ScheduleSkip> = NO_SKIPS): Promise<ScheduleSkip | null> {
  if (schedule.enabled === false) return 'disabled';
  if (lastReceivedAt === null || now - lastReceivedAt > leaves.activeWindowDays * DAY_MS) return 'quiet';
  if (schedule.runWhenCold !== true && now - lastReceivedAt > leaves.coldThresholdDays * DAY_MS) return 'cold';
  const held = facts ?? await readScheduleFacts(env, [task], now, projectId);
  const runs = held.runs.get(taskFactsKey(projectId, task)) ?? NO_RUNS;
  const gate = admissionForTask(task);
  if (gate?.kind === 'capability' && !held.capabilities.has(taskFactsKey(projectId, gate.capability))) return 'capability_off';
  if (schedule.overlap === 'skip' && runs.live && !passOver.has('already_running')) return 'already_running';
  if (REQUIRED_REPOSITORY_TASKS.includes(task) && held.repositoryFailures?.some(failure => failure.projectId === projectId && failure.backoff && now < failure.retryAt)) return 'repository_backoff';

  const accelerator = schedule.accelerator === undefined ? undefined : declared(ACCELERATORS, schedule.accelerator.name);
  const count = schedule.accelerator !== undefined && accelerator !== undefined
    ? await accelerator({ db: env.db, projectId, limit: schedule.accelerator.thresholds.accelerated + 1 })
    : null;
  const intervalMs = effectiveIntervalSeconds(schedule.intervalSeconds, count, schedule.accelerator?.thresholds) * 1000;
  const last = runs.lastEntryAt;
  if (last !== null && now - last < intervalMs && !passOver.has('not_yet')) return 'not_yet';

  if (!(schedule.runIn as readonly string[]).includes(state)) return 'not_in_state';
  if (REQUIRED_REPOSITORY_TASKS.includes(task)) {
    const readiness = await repositoryReady(env, { projectId });
    if (readiness !== 'ready') return readiness === 'missing' ? 'repository_missing' : 'repository_unavailable';
    if (!(await workerAvailable(task))) return 'worker_unavailable';
  }
  if (schedule.preCondition !== undefined) {
    const check = declared(PRE_CONDITIONS, schedule.preCondition);
    if (check === undefined || !(await check({ db: env.db, projectId, now }))) return 'precondition';
  }
  if (schedule.maxRunsPerDay !== undefined) {
    const used = runs.entriesSince;
    if (used >= schedule.maxRunsPerDay) return passOver.has('max_runs_per_day') ? null : 'max_runs_per_day';
    const reserve = schedule.reservedRunsPerDay;
    if (reserve !== undefined && used >= Math.max(0, schedule.maxRunsPerDay - reserve.count)) {
      const check = declared(PRE_CONDITIONS, reserve.preCondition);
      if (check === undefined || !(await check({ db: env.db, projectId, now }))) return 'reserved_runs_per_day';
    }
  }
  return null;
}

/**
 * Whether a later wake takes `task` in the Project by itself: scheduling is on, the schedule can dispatch at all (some
 * power state, a positive daily ceiling), and `decideTask` admits it once the `LATER_WAKE_SKIPS` waits are passed over.
 */
export async function laterWakeTakes(env: ServerEnv, projectId: string, lastReceivedAt: number | null, task: string, schedule: TaskSchedule, leaves: Pick<ScheduleLeaves, 'enabled' | 'activeWindowDays' | 'coldThresholdDays'>, now: number, facts: ScheduleFacts, workerAvailable: (name: string) => Promise<boolean>): Promise<boolean> {
  // A schedule no wake can ever dispatch is closed whatever this wake's skip says first: no power state, no daily run.
  if (!leaves.enabled || schedule.runIn.length === 0 || schedule.maxRunsPerDay === 0) return false;
  return await decideTask(env, projectId, lastReceivedAt, task, schedule, schedule.runIn[0]!, leaves, now, facts, workerAvailable, LATER_WAKE_SKIPS) === null;
}
