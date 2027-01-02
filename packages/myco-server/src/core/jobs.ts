/**
 * Everything a Deployment schedules, in one place.
 *
 * Two kinds of scheduled work live here, and nothing schedules work anywhere
 * else: the tick's own jobs (`SERVER_JOBS`, implemented in `jobs-run.ts`) and
 * the tasks the clock dispatches to the harness (`TASK_SCHEDULE`, decided in
 * `scheduled-tasks.ts`). One wake — `tick.ts` — runs both. The timer that
 * delivers a wake is the only per-target part, and it lives behind
 * `WakeScheduler` (#913, #914); `tests/meta/boundaries/one-scheduler.test.ts` holds
 * this registry to that: a task not declared here is a task nothing runs, and a
 * timer outside the wake path fails the gate by name.
 *
 * `power.ts` decides WHEN the Deployment is awake; this says WHAT runs at each
 * depth. A job names the deepest state it still runs at. Housekeeping that costs
 * nothing but a query runs even while sleeping; anything that calls a model or
 * moves real volume waits for a Deployment that is actually in use.
 *
 * **Every job here must be idempotent.** A wake may be delivered more than once
 * for one scheduled instant, so a job that assumed exactly-once delivery would
 * double-count or double-delete on a repeat. Each of these is expressed as
 * "bring the world to this state" rather than "apply this change", which is
 * what makes a second delivery a no-op instead of a second effect.
 */
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import type { JobArea } from '@goondocks/myco-shared/vocabulary';
import { declared } from './declared.js';
import type { PowerState } from './power.js';
import { POWER_STATE_DEPTH } from './power.js';
import { EXTRACTION_TASK, PLAN_CURATION_TASK, SEEDING_TASK, TITLING_TASK } from './task-catalogue.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';

interface ServerJob {
  name: string;
  /** The deepest power state this job still runs at. */
  runsThrough: PowerState;
  /** The deepest state that admits a task dispatch, when upkeep also runs deeper. */
  dispatchThrough?: PowerState;
  /** What a person notices while it keeps failing. */
  affects: JobArea;
  /** What the job converges toward, stated so the idempotence is checkable rather than asserted. */
  converges: string;
  /**
   * The one wake that runs this job, when only one may: `'clock'` is the target's own timer — the hosted clock object's
   * wake, the self-hosted wake loop — and never a tick an owner requests. `jobsDueAt` applies it for every tick.
   */
  wake?: 'clock';
  /** A request for work, from capture or a person, runs this job without waiting for the next full wake. */
  onWorkWake?: true;
  /**
   * Nobody waits for this job, and its report says whether it changed or left anything. Once it finds nothing to do, a
   * clock leaves it out of full wakes for a while. A job that walks on without reporting it is not housekeeping.
   */
  housekeeping?: true;
}

/** Which wake a tick is: the target's own clock, or one an owner asked for. */
export type TickWake = 'clock' | 'request';

export const EVENT_PAGE_REWRITE_JOB = 'event-page-rewrite';
export const RAW_RETENTION_JOB = 'transcript-retention';
export const STORAGE_DAY_JOB = 'storage-day';
export const SEARCH_CHECK_JOB = 'search-check';
export const SESSION_PACK_JOB = 'session-pack';
export const RETIRED_RECORDS_JOB = 'retired-records';

/**
 * Work a wake continues before it reads storage.
 *
 * A continuation is not a second scheduler: it decides nothing about when work starts, and it may only advance
 * something already admitted. One kind of work makes the Deployment's own database unreadable
 * while it runs — a recovery export — so the tick's first read would fail and the attempt would stall. The clock
 * remains the only alarm owner; it calls each continuation declared here, then derives its next wake from the
 * soonest deadline the continuations and the tick ask for.
 */
interface WakeContinuation {
  name: string;
  /** What it may advance. */
  advances: string;
  /** What it may never do, stated so the boundary is checkable rather than assumed. */
  never: string;
}

/** The job "Back up every" drives. This registry owns job names, so the name lives here. */
export const SCHEDULE_JOB = 'recovery-export-schedule';
export const TELEMETRY_JOB = 'telemetry-reconcile';

/** The job that keeps the recovery store from growing without bound. */
export const STAGING_RETENTION_JOB = 'recovery-staging-retention';

export const WAKE_CONTINUATIONS = [
  {
    name: 'recovery-export-continuation',
    advances: 'one already-admitted hosted recovery attempt, using only the producer\'s own checkpoint and staging store, so it keeps polling an export that makes the Deployment unreadable, stages the objects that export names, completes the staging, and resumes after a reset',
    never: 'admit an attempt, choose a backup cadence, run the tick, dispatch a task, or read the Deployment\'s database',
  },
] as const satisfies readonly WakeContinuation[];
export type ContinuationName = (typeof WAKE_CONTINUATIONS)[number]['name'];

const JOBS = [
  { name: TELEMETRY_JOB, affects: 'figures', runsThrough: 'sleep', onWorkWake: true, converges: 'bounded traces resolve explicit conversation ids inside each key creator\'s active Projects within seven days, requeuing retained traces on scope changes; spans and invocation facts expire after thirty days' },
  { name: 'projection-catch-up', affects: 'figures', runsThrough: 'sleep', converges: "every maintained projection holds exactly its sources' contributions through bounded checkpointed pages; readiness is published at each phase's captured frontier" },
  { name: 'spore-curation', affects: 'learning', runsThrough: 'idle', converges: 'bounded vector-only pages discover seed groups for opted-in Projects; final-member revision receipts keep unchanged groups settled' },
  { name: 'spend-expiry', affects: 'work', runsThrough: 'sleep', converges: 'every settled attempt whose claim left the rolling budget window stops counting, retired oldest first in bounded due pages, so admission never sums an overdue backlog' },
  { name: 'estimate-refresh', affects: 'figures', runsThrough: 'sleep', converges: 'each priced stage and execution profile has its own recent cost and exposure sample' },
  { name: 'learning-source-repair', affects: 'learning', runsThrough: 'sleep', onWorkWake: true, converges: 'every card and learning row with published source material has source activity independent of retry clocks, repaired in bounded pages' },
  { name: 'learning-deadlines', affects: 'learning', runsThrough: 'sleep', onWorkWake: true, converges: 'every session whose card or learning deadline has passed is ready, and every session with work past its source freshness window is aged, in bounded pages' },
  { name: 'raw-provenance-backfill', affects: 'cleanup', runsThrough: 'sleep', housekeeping: true, converges: 'every historical raw reference and processed field has immutable provenance, through bounded checkpointed pages' },
  {
    name: 'agent-run-retention',
    affects: 'cleanup',
    runsThrough: 'sleep',
    housekeeping: true,
    converges: 'no terminal, non-resumable agent run outlives the retention window, and its turns and reports go with it; a live or resumable run is never pruned; prompt answer diagnostics are kept for 30 days; expired context reservations are pruned',
  },
  { name: 'run-hour-retention', affects: 'cleanup', runsThrough: 'sleep', housekeeping: true, converges: 'no hourly run count, finished-run fact, runner check-in or wait count on the Runs page outlives its 31-day window, and no daily total of a search check its 90 days' },
  {
    name: 'run-body-move',
    affects: 'cleanup',
    runsThrough: 'sleep',
    housekeeping: true,
    converges: 'every settled large run instruction and report body lives in a verified immutable blob with its inline copy cleared by a fenced commit; a body with no verified copy stays on its row, is retried with backoff without holding the bodies behind it, and is shown to an administrator once it has failed for a day',
  },
  {
    name: 'run-stale-sweep',
    affects: 'work',
    runsThrough: 'sleep',
    converges: 'no run whose runtime went away stays live past its bound: each is failed by name and released as a finished run is',
  },
  {
    name: 'grant-expiry',
    affects: 'access',
    runsThrough: 'sleep',
    housekeeping: true,
    converges: 'no External Agent grant past its expiry is left live: each is ended at the instant it expired and named as expired, and every row, agent and attribution survives',
  },
  { name: 'search-index', affects: 'search', runsThrough: 'idle', onWorkWake: true, converges: 'every referenced text blob has a complete full-text index' },
  { name: 'embedding-reconcile', affects: 'search', runsThrough: 'sleep', dispatchThrough: 'idle', converges: 'every eligible project memory record has a current vector and settled spore hubness' },
  // #1158 join UX
  {
    name: 'invite-expiry',
    affects: 'access',
    runsThrough: 'sleep',
    housekeeping: true,
    converges: 'expired undecided device requests are reclaimed; finished enrollment and identity link authorities, link receipts and decided requests obey retention; no sealed credential is kept under a name no slot admits; decision audits and live authorities remain',
  },
  { name: 'publication-dependency-inspection', affects: 'conversations', runsThrough: 'idle', onWorkWake: true, converges: 'every queued publication prompt dependency is inspected for a cycle through bounded checkpointed walks; a cycle reports and frees its child, and a long graph stays pending rather than silently complete' },
  // #1147 — transcript-first ingest
  {
    name: 'transcript-parse',
    affects: 'conversations',
    runsThrough: 'idle',
    onWorkWake: true,
    converges: 'every live session document holds its transcripts\' bytes and its queued member events, and its unfinished turns close once quiet; a transcript nothing can parse names its failure; every turn whose card waits for settlement has been read once and carded by rule or reuse, or made due for a model',
  },
  {
    name: 'session-titling',
    affects: 'titles',
    runsThrough: 'idle',
    onWorkWake: true,
    converges: 'every live session-end request whose document is published and holds a user prompt has had its first titling attempt; a retry, and every other session, is the titling backfill\'s',
  },
  {
    name: 'titling-backfill',
    affects: 'titles',
    runsThrough: 'idle',
    converges: 'every untitled session that has finished a turn, ended or gone quiet, with fully parsed material is claimed, fresh work before older backlog and newest first, until it carries a title or workers have taken the attempt bound on it, and a title behind its recorded last turn is refreshed after the session goes quiet or ends, or every few hours while it runs, inside the Deployment\'s daily titling ceiling and pace; a session its own capture owes a title always, a wholly imported one only while the backfill is on',
  },
  { name: 'storage-content-cleanup', affects: 'cleanup', runsThrough: 'idle', converges: 'selected duplicate event bodies and large tool inputs are durably archived before a bounded atomic clear, and behind-cursor writes remain queued' },
  // #1151 — worker mode
  {
    name: 'worker-lease-sweep',
    affects: 'work',
    runsThrough: 'sleep',
    converges: 'no run whose worker stopped renewing holds a lease past its expiry: each returns to the claim queue with its dispatch credential retired and the place in the queue it had already waited for; a run inside its lease is never taken from the worker holding it, and no observation of a worker unheard from for thirty days is kept, while a worker holding a live lease keeps its own',
  },
  {
    name: SCHEDULE_JOB,
    affects: 'backups',
    runsThrough: 'sleep',
    wake: 'clock',
    converges: 'a Deployment whose owner set "Back up every" admits one recovery attempt once that interval has passed since the last attempt started, and admits none otherwise: none while an attempt still advances, none while the setting is unset, and none on a Deployment that runs no producer. With automatic backups off, scheduled hosted attempts stop and their holds settle; attempts started by a member keep advancing. At most one attempt is ever admitted for one due interval, because admission opens the producer hold and a second admission finds the first attempt instead',
  },
  {
    name: STAGING_RETENTION_JOB,
    affects: 'backups',
    runsThrough: 'sleep',
    wake: 'clock',
    converges: 'a Deployment keeps the newest complete stagings its "Full recovery copies to keep" setting names and the newest failed one, and holds the staged payload of no other settled attempt: every file of each released staging is gone from the staging store, and each attempt keeps a tombstone carrying its hold token, its start and its refusal so a settled token still admits nothing and the cadence still reads its own history. Nothing advancing, nothing resting unconfirmed, nothing downloaded-only and nothing carrying a hold this Deployment holds open is ever released, and a store that refuses a delete leaves the staging and its cursors for the next pass',
  },
  // Stored object release and recovery holds
  {
    name: 'recovery-hold-release',
    affects: 'backups',
    runsThrough: 'sleep',
    converges: "no producer recovery hold stays open once the producer answers that the attempt carrying it advances no further, or that no attempt carries it and its token is retired; a hold whose attempt still advances, or whose producer cannot answer, stays open. An operator backup's hold is never settled here: its own operator releases it, and no age does",
  },
  {
    name: 'object-release-drain',
    affects: 'cleanup',
    runsThrough: 'sleep',
    wake: 'clock',
    converges: 'every aged unadopted archive preparation releases its exact proofs and registered objects; a durable cursor revisits every unresolved PUT intent and journals any unregistered late object; a resumable walk over the object store finds what no row, upload or intent owns once its grace has passed, never touching an object older than the claim its database holds on the store, and its store deletes wait out a quarantine; each journal key retries on its own deadline so a failed delete never starves another key; every due journaled object outside an open recovery hold is deleted by a store delete the store acknowledged, and only then is its journal row removed; no expired upload or backup publication authority survives unjournaled; with no recovery hold open, every candidate a hold deferred is decided again against the rows; a registered object is never journaled',
  },
  // Store maintenance
  {
    name: 'database-optimize',
    affects: 'checks',
    runsThrough: 'sleep',
    housekeeping: true,
    wake: 'clock',
    converges: 'a Deployment whose owner turned automatic optimize on at an interval has had the store\'s query-planner statistics refreshed by its own target\'s optimize at least once per interval since the last run started, and the outcome of the latest run is recorded under its run id; a check this target does not support, one that is not configured, and one still running runs nothing',
  },
  {
    name: 'database-integrity-check',
    affects: 'checks',
    runsThrough: 'sleep',
    housekeeping: true,
    wake: 'clock',
    converges: 'a Deployment whose owner turned automatic integrity checking on at an interval has had its store checked by its own target\'s integrity and foreign key checks at least once per interval since the last run started, and the findings or the named failure of the latest run are recorded under its run id; a check this target does not support, one that is not configured, and one still running runs nothing',
  },
  {
    name: 'session-deletion',
    affects: 'deletion',
    runsThrough: 'sleep',
    onWorkWake: true,
    converges: 'every accepted session deletion removes every row of its deleted session in bounded pages, each page recording its release candidates in the commit that removes it, and stands paused while a recovery hold is open',
  },
  {
    name: 'transcript-reread',
    affects: 'conversations',
    runsThrough: 'idle',
    onWorkWake: true,
    converges: 'every accepted reread sends each selected transcript back to its first retained byte, in pages, so the publisher reads it again under its pinned identities',
  },
  {
    name: RAW_RETENTION_JOB,
    affects: 'cleanup',
    runsThrough: 'idle',
    converges: 'no captured event keeps its text inside its row past the Deployment window, and no blob any row still references is removed while no blob nothing references is kept; an event inside the window or held for learning, every transcript piece and every derived row are never pruned',
  },
  {
    name: SESSION_PACK_JOB,
    affects: 'cleanup',
    runsThrough: 'sleep',
    converges: 'every existing session pack is retired in bounded pages, its parts go through the release queue, and its session returns to hot',
  },
  {
    name: RETIRED_RECORDS_JOB,
    affects: 'cleanup',
    runsThrough: 'sleep',
    housekeeping: true,
    converges: 'every transcript piece an earlier server archived is again its one transcript_segments row, no proof of a retired session view remains, and the objects only those records held go through the release queue',
  },
  // Release provenance
  {
    name: 'release-provenance-reconcile',
    affects: 'releases',
    runsThrough: 'sleep',
    onWorkWake: true,
    converges: "every enabled Project is checked once its reconcile interval has passed or its owner asked, within its GitHub lookup budget: each session's release state reflects its latest captured commit against the refs of that check, a released state changes only for a newer captured commit and keeps the state it replaced, one check holds a Project at a time and publishes only under the settings it read, and a check that cannot reach GitHub or read its stored data changes no state and records why on the Project",
  },
  {
    name: EVENT_PAGE_REWRITE_JOB,
    affects: 'cleanup',
    runsThrough: 'idle',
    housekeeping: true,
    converges: 'old event ranges below the raw retention window plus grace are rewritten in place in ascending rowid order, returning space to the database while preserving every row and rowid; an open recovery hold or a held raw retention policy pauses the walk',
  },
  { name: SEARCH_CHECK_JOB, affects: 'search', runsThrough: 'idle', onWorkWake: true, converges: 'every project that keeps questions for its search has had each one asked through that search once a day, and again when someone asked; a few questions a wake, each place kept as it is found, waiting while the project cannot be searched by meaning' },
  { name: STORAGE_DAY_JOB, affects: 'figures', runsThrough: 'sleep', converges: 'each day the server is awake has one row with the size its database had, and the newest row whose sample is whole has what held the space; each wake samples a few more tables and keeps them, a step that failed is tried again the same day, and a day whose sample is whole is left alone' },
] as const satisfies readonly ServerJob[];
export type JobName = (typeof JOBS)[number]['name'];
type NamedJob = ServerJob & { name: JobName };
/** The jobs the tick runs; `jobs-run.ts` has an implementation for each, by its name's type. */
export const SERVER_JOBS: readonly NamedJob[] = JOBS;

/** What a wake does beside its jobs, whose failures are kept as a job's are. */
export const SCHEDULE_STEP = 'scheduled-tasks';
export const DRAIN_STEP = 'queue-drain';

const JOB_AREAS: ReadonlyMap<string, JobArea> = new Map([...SERVER_JOBS.map((job) => [job.name, job.affects] as const), [SCHEDULE_STEP, 'work'], [DRAIN_STEP, 'work']]);
/** What a job's failure affects; undefined for a name this server does not run. */
export const jobAreaOf = (name: string): JobArea | undefined => JOB_AREAS.get(name);

/** A job declared for a state, awaiting the child that gives it work. Nothing runs it; naming the owner keeps the table honest. */
interface DeferredJob extends ServerJob {
  owner: string;
}

/** Declared with #919's engine, not yet given an implementation; a tick never sees these. */
export const DEFERRED_JOBS: readonly DeferredJob[] = [
];

const JOB_BY_NAME: ReadonlyMap<string, ServerJob> = new Map(SERVER_JOBS.map((j) => [j.name, j]));
/** Whether this release runs a job by this name; a stored clock can name one that an earlier release ran. */
export const isJobName = (name: string): name is JobName => JOB_BY_NAME.has(name);

/**
 * Whether a job runs at this state.
 *
 * Deep sleep runs nothing, and that follows from the declarations rather than
 * from a guard here: no job declares it runs that deep, so the depth comparison
 * excludes every one. A separate deep-sleep branch would read as the protection
 * while contributing none.
 */
export function jobRunsAt(jobName: string, state: PowerState): boolean {
  const job = JOB_BY_NAME.get(jobName);
  if (job === undefined) return false;
  return POWER_STATE_DEPTH[state] <= POWER_STATE_DEPTH[job.runsThrough];
}

/** Whether a job may dispatch a task at this state. */
export function jobDispatchesAt(jobName: string, state: PowerState): boolean {
  const job = JOB_BY_NAME.get(jobName);
  return job !== undefined && POWER_STATE_DEPTH[state] <= POWER_STATE_DEPTH[job.dispatchThrough ?? job.runsThrough];
}

export const isHousekeeping = (jobName: string): boolean => JOB_BY_NAME.get(jobName)?.housekeeping === true;

/** Every job due at this state on this wake, in declaration order. A job that names its wake runs on that wake alone. */
export function jobsDueAt(state: PowerState, wake: TickWake): readonly NamedJob[] {
  return SERVER_JOBS.filter((j) => jobRunsAt(j.name, state) && (j.wake === undefined || j.wake === wake));
}

/** The states a scheduled task may run in, in the words the 1.4 task files use. */
export type ScheduleState = 'active' | 'idle' | 'sleep';

/**
 * When the clock runs a task. The shape is the 1.4 task file's `schedule`
 * block, carried field for field: interval, the states it runs in, a named
 * precondition, an accelerator that shortens the interval under backlog, a
 * per-day ceiling, and whether a cold Project still gets it. `overlap` is
 * the Deployment's own: a `skip` task never runs twice at once in a Project;
 * a `queue` task is dispatched and the queue holds it.
 */
export interface TaskSchedule {
  /** A schedule declared but switched off; absent means on. */
  enabled?: boolean;
  intervalSeconds: number;
  runIn: readonly ScheduleState[];
  preCondition?: string;
  accelerator?: { name: string; thresholds: { steady: number; accelerated: number } };
  maxRunsPerDay?: number;
  /** Daily automatic slots available only when the named condition passes. */
  reservedRunsPerDay?: { count: number; preCondition: string };
  runWhenCold?: boolean;
  overlap: 'skip' | 'queue';
}

/**
 * What the Deployment schedules, by task. A task is scheduled here only once
 * the Deployment serves its tool surface; every other retained task is null
 * until its child turns it on, and copies the task file's block when it does.
 * The retained container probe has no schedule on a 2.0 Deployment.
 */
export const TASK_SCHEDULE: Readonly<Record<string, TaskSchedule | null>> = {
  [MAP_TASK]: { intervalSeconds: 21_600, runIn: ['active', 'idle', 'sleep'], overlap: 'skip', maxRunsPerDay: 4, preCondition: 'has-capture-since-map' },
  'embedding-reconcile': null,
  [EXTRACTION_TASK]: null,
  [CARD_TASK]: null,
  'curate-spores': null,
  [PLAN_CURATION_TASK]: { intervalSeconds: 86_400, runIn: ['active', 'idle', 'sleep'], overlap: 'skip', maxRunsPerDay: 2, preCondition: 'has-stale-plans' },
  [SEEDING_TASK]: null,
  [TITLING_TASK]: null,
};

/**
 * The block the titling convergence runs under, in the same vocabulary
 * and under the same `agent.tasks` override as every scheduled task:
 * `enabled`, off until an operator turns it on, admits wholly imported sessions,
 * `runIn` the power states a wake dispatches in, `maxRunsPerDay` a ceiling
 * counted across the Deployment by the backfill's actor (a third of it kept for
 * sessions that ended, went quiet or went on within the day, so older backlog may
 * use two thirds), `intervalSeconds` the
 * least time between two wakes that dispatch, and `overlap: 'skip'` holds a
 * wake while a backfill run is still in flight. The `titling-backfill` job
 * reads it; the clock's per-Project loop does not.
 */
export const TITLING_BACKFILL_SCHEDULE: TaskSchedule = { enabled: false, intervalSeconds: 900, runIn: ['active', 'idle'], overlap: 'queue', maxRunsPerDay: 36 };

/** The schedule this Deployment declares for a task: the block, or null for a task it schedules nothing for and for a name it does not serve. */
export function declaredScheduleFor(task: string): TaskSchedule | null {
  return declared(TASK_SCHEDULE, task) ?? null;
}
