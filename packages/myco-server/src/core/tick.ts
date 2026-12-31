import { telemetryJobs } from './telemetry-work.js';
import { telemetryWork, isTelemetryWorkDue, type TelemetryWork } from '../db/telemetry/work.js';
import { estimateRefreshDue } from './budget-estimates.js';
import { storageCleanupPending } from './storage-cleanup.js';
import { deviceReclamationPending } from '../db/identity/authority-retention.js';
import { CONTENT_BLOB_LIMIT, CONTENT_WAKE_JOB_RESERVE, CONTENT_WALL_MS, measuredContentEnv } from './content-budget.js';
import { rawBackfillPending } from '../db/raw/backfill.js';
/**
 * One wake of the Deployment's intelligence.
 *
 * A target delivers a wake — a hosted alarm, a cron floor, a process timer,
 * an owner pressing the button — and this is what every wake does:
 * read how long the Deployment has been idle, resolve the power state, run the
 * jobs due at that depth, and name the next instant to wake at. The mechanism
 * that delivers the wake is the only per-target part.
 *
 * A wake may arrive more than once for one instant, so the tick holds nothing
 * between calls: every input is read fresh, every job converges rather than
 * applies, and a second tick on the same clock changes nothing.
 */
import type { ServerEnv, ErrorClass } from './adapters.js';
import { EVENT_PAGE_REWRITE_CONTINUE_MS } from './event-page-rewrite.js';
import { DRAIN_STEP, EVENT_PAGE_REWRITE_JOB, isHousekeeping, jobAreaOf, jobsDueAt, RAW_RETENTION_JOB, SCHEDULE_STEP, SESSION_PACK_JOB, type TickWake } from './jobs.js';
import { JOB_IMPLEMENTATIONS, type JobOutcome } from './jobs-run.js';
import { DEFAULT_DISPATCH_TIMEOUT_SECONDS, RUN_OVERRUN_MARGIN_MS } from './run-deadline.js';
import { nextWakeDelayMs, resolvePowerState, type PowerAssertion, type PowerState, type PowerThresholds, type WakeIntervals } from './power.js';
import { hasQueuedRun } from '../db/runs/queue.js';
import { hasRunInsideBound } from '../db/runs/claim.js';
import { drainQueue } from './harness.js';
import { runScheduledTasks, type ScheduleReport } from './scheduled-tasks.js';
import { lastActivityAt } from './activity.js';
import { classify, constraintDetail, emit, failureTelemetry } from '../telemetry.js';
import { searchCheckAwaited } from '../db/search/questions.js';
import { searchBlobsDue } from '../db/search/blob-index.js';
import { recoveryAttemptDue } from './recovery-schedule.js';
import { stagingPruneDue } from './staging-retention.js';
import { holdSettlementDue } from './recovery-hold.js';
import { pendingPublication, type PublicationBacklog } from '../db/documents/status.js';
import { rereadRunning } from '../db/documents/reread.js';
import { deletionResumable } from '../db/sessions/deletion.js';
import { embeddingKeepsAwake, embeddingSweepPending, EMBEDDING_SWEEP_ASSERTION } from './embedding/jobs.js';
import { anyMaintenanceDue } from './store-maintenance.js';
import { packRetirementPending } from '../db/sessions/session-pack-retirement.js';
import { retiredRecordsPending } from '../db/storage/retired-records.js';
import { CodedFailure } from './document-errors.js';
import { RawArchiveWallBudgetExhausted } from './raw-archive.js';
import { jobFailures, settleJobFailures, type JobFailureRow } from '../db/maintenance/job-failures.js';
import { JobFailure } from './job-failure.js';
import { STORED_FILES, storingWorksAgain } from './stored-files.js';

/** Inactivity before each depth: the same thresholds the 1.4 daemon applies on a machine. */
export const POWER_THRESHOLDS: PowerThresholds = { idleMs: 5 * 60_000, sleepMs: 30 * 60_000, deepSleepMs: 90 * 60_000 };
/** How long a woken Deployment waits before the next wake, by depth. Cadence, not a ceiling. */
export const WAKE_INTERVALS: WakeIntervals = { activeMs: 60_000, sleepMs: 5 * 60_000 };

interface JobReport extends Omit<JobOutcome, 'failure'> {
  name: string;
  failed: string | null;
}

/**
 * How soon the next wake comes while a job reports work left, at any depth that schedules one: a backlog drains in
 * back-to-back passes, each bounded by its own budget, rather than one pass per cadence.
 */
export const CHAINED_WAKE_MS = 2_000;
/** The soonest continuation a job may ask for: a backlog that fills each wake's allowance drains in near back-to-back wakes. */
export const BACKLOG_CHAINED_WAKE_MS = 250;
export const WAKE_JOB_STATEMENT_LIMIT = 800;
export const WAKE_JOB_BLOB_LIMIT = 240;
/** How long housekeeping that found nothing to do rests on a clock's full wakes. */
export const HOUSEKEEPING_REST_MS = 10 * 60_000;
const ARCHIVE_JOBS = new Set(['storage-content-cleanup', RAW_RETENTION_JOB]);
/** A missed archive gets a bounded run of fresh wakes before capture resumes ordinary admission. */
const RAW_ARCHIVE_RESERVED_WAKES = 4;

export interface TickReport {
  state: PowerState;
  heldBy: string | null;
  /** Queued runs the tick launched as capacity allowed. */
  drained: number;
  /** What the clock dispatched and what it recorded as skipped this wake. */
  scheduled: ScheduleReport;
  /** Milliseconds of inactivity at this wake; null when the Deployment never saw activity. */
  idleMs: number | null;
  jobs: JobReport[];
  /** Milliseconds until the next wake this tick asks for; null in deep sleep, where nothing is scheduled. */
  nextWakeMs: number | null;
  /** What the publisher has due, as this wake counted it. */
  backlog: PublicationBacklog;
  /** Whether the pacer limited this wake to a subset of the due jobs. */
  drainOnly: boolean;
}

/**
 * What a target's own clock keeps between its wakes: when it last ran every job due, at what depth and with what
 * holding it there, and which jobs left work. A chained wake inside the cadence of the last full wake runs only the jobs
 * that left work (a backlog draining in back-to-back passes), and everything else waits for the next full wake, which
 * comes at the cadence as it would with no backlog at all. The sweeps, the leases, recovery, the schedule and every
 * other job therefore run no later than they would on a quiet Deployment. Housekeeping that found nothing to do is the
 * exception: it rests for `HOUSEKEEPING_REST_MS`. It is plain data, so a clock that does not stay
 * in memory can store it; one that loses it runs every job on its next wake.
 */
export interface TickPacer {
  fullAt: number | null;
  state: PowerState | null;
  heldBy: string | null;
  idleMs: number | null;
  /** The jobs the last wake ran that left work. */
  draining: string[];
  /** The earliest continuation for each draining job. */
  drainAt?: Record<string, number>;
  /** Until when each housekeeping job that found nothing to do is left out of full wakes. */
  restUntil?: Record<string, number>;
  /** Dedicated archive wakes left after an ordinary wake denied the job a budget. */
  rawArchiveTurns?: number;
}

/** A clock's pacer before its first wake: that wake runs every job due. */
export function tickPacer(): TickPacer {
  return { fullAt: null, state: null, heldBy: null, idleMs: null, draining: [] };
}

/** Whether the wake at `now` runs only the jobs the pacer holds as draining. */
function drainOnlyAt(pacer: TickPacer | undefined, now: number): pacer is TickPacer & { fullAt: number; state: PowerState } {
  if (pacer === undefined || pacer.fullAt === null || pacer.state === null) return false;
  const cadence = nextWakeDelayMs(pacer.state, WAKE_INTERVALS);
  return cadence !== null && now - pacer.fullAt < cadence;
}

/** What became of the jobs of one wake. A job that was put off is in neither. */
interface WakeOutcomes {
  /** The ones that worked, or had nothing to do. */
  worked: Set<string>;
  failed: { job: string; reason: string }[];
  /** How long each took, in milliseconds. */
  spent: { job: string; ms: number }[];
}

const wakeOutcomes = (): WakeOutcomes => ({ worked: new Set(), failed: [], spent: [] });

/** A wake at least this long names what it spent its time on. */
export const SLOW_WAKE_MS = 5_000;
const SLOW_WAKE_JOBS = 3;

/** Runs `work` as `job` and notes how long it took, also when it fails. */
async function timed<T>(outcomes: WakeOutcomes, job: string, work: () => Promise<T>): Promise<T> {
  const from = Date.now();
  try { return await work(); } finally { outcomes.spent.push({ job, ms: Date.now() - from }); }
}

/** Notes a failure by a code or a class, never by the error's own text. */
function noteFailure(env: ServerEnv, outcomes: WakeOutcomes, job: string, error: unknown): void {
  outcomes.failed.push({ job, reason: error instanceof CodedFailure ? error.code : failureTelemetry(error, env.platform?.classifyError).error_reason });
}

/** Names a job's failure in telemetry, notes it unless the pass was only put off, and answers its class. */
function failJob(env: ServerEnv, outcomes: WakeOutcomes | null, { job, state }: { job: string; state: PowerState }, error: unknown): ErrorClass {
  if (outcomes !== null) noteFailure(env, outcomes, job, error);
  const failed = classify(error, env.platform?.classifyError);
  const detail = failed === 'constraint' ? constraintDetail(error) : undefined;
  emit({ kind: 'job_failed', job, state, error_class: failed,
    ...(error instanceof CodedFailure ? { error_code: error.code } : { error_name: error instanceof Error ? error.name : typeof error }),
    ...(detail === undefined ? {} : { constraint_detail: detail }) });
  return failed;
}

const unrecorded = (env: ServerEnv, error: unknown): void =>
  emit({ kind: 'job_failures_unrecorded', ...failureTelemetry(error, env.platform?.classifyError) });

/** The failures on record as a wake starts: the only ones it may drop, so a failure another wake counts meanwhile stays. */
async function failuresHeld(env: ServerEnv): Promise<JobFailureRow[]> {
  try { return await jobFailures(env.db); } catch (error) { unrecorded(env, error); return []; }
}

/** Keeps the last failure of each job, and drops one held at the start once its job worked or is no longer one of this server's, or once files can be stored again. */
async function keepFailures(env: ServerEnv, now: number, held: readonly JobFailureRow[], { worked, failed }: WakeOutcomes): Promise<void> {
  try {
    const files = held.find(({ job }) => job === STORED_FILES);
    const ended = held.filter((row) => row !== files && (worked.has(row.job) || jobAreaOf(row.job) === undefined));
    await settleJobFailures(env.db, now, failed, files !== undefined && await storingWorksAgain(env, files, now) ? [...ended, files] : ended);
  } catch (error) { unrecorded(env, error); }
}

/** Runs `jobs` at `state`, reporting each as it ends and noting what became of it in `outcomes`. */
async function runJobs(env: ServerEnv, now: number, state: PowerState, options: { jobs: readonly string[]; drainOnly?: boolean; telemetry: TelemetryWork; outcomes: WakeOutcomes }) {
  const { outcomes } = options;
  const reports: JobReport[] = [];
  let rawArchiveDeferred = false;
  const started = Date.now();
  const measured = measuredContentEnv(env, { statements: WAKE_JOB_STATEMENT_LIMIT, blobCalls: WAKE_JOB_BLOB_LIMIT,wallMs:CONTENT_WALL_MS });
  const jobs = telemetryJobs({ work: options.telemetry, now, jobs: options.jobs });
  for (const name of options.jobs) if (!jobs.includes(name)) outcomes.worked.add(name);
  const drainOnly = options.drainOnly ?? false;
  const primary = jobs.filter(name => name !== EVENT_PAGE_REWRITE_JOB);
  const ordered = [...primary.filter(name => name === 'transcript-parse'),
    ...primary.filter(name => name !== 'transcript-parse' && !ARCHIVE_JOBS.has(name)),
    ...primary.filter(name => ARCHIVE_JOBS.has(name)),
    ...jobs.filter(name => name === EVENT_PAGE_REWRITE_JOB)];
  for (const name of ordered) {
    const run = JOB_IMPLEMENTATIONS[name];
    if (run === undefined) {
      reports.push({ name, changed: 0, failed: 'unimplemented', more: false });
      outcomes.failed.push({ job: name, reason: 'unimplemented' });
      continue;
    }
    try {
      if (measured.usage.statements + CONTENT_WAKE_JOB_RESERVE > WAKE_JOB_STATEMENT_LIMIT
        || measured.usage.blobCalls + CONTENT_BLOB_LIMIT > WAKE_JOB_BLOB_LIMIT
        || (ARCHIVE_JOBS.has(name) && Date.now() - started >= CONTENT_WALL_MS)) {
        const deferred = name === RAW_RETENTION_JOB && reports.length > 0;
        rawArchiveDeferred ||= deferred;
        const continueAfterMs = deferred ? BACKLOG_CHAINED_WAKE_MS
          : name === EVENT_PAGE_REWRITE_JOB ? EVENT_PAGE_REWRITE_CONTINUE_MS : undefined;
        reports.push({ name, changed: 0, failed: null, more: name !== RAW_RETENTION_JOB || deferred,
          ...(continueAfterMs === undefined ? {} : { continueAfterMs }) });
        continue;
      }
      const answered = await timed(outcomes, name, async () => run(measured.env, now, state, { drainOnly }));
      const { changed, more, continueAfterMs, failure }: JobOutcome = typeof answered === 'number' ? { changed: answered, more: false } : answered;
      const failed = failure === undefined ? null : failJob(env, outcomes, { job: name, state }, failure);
      reports.push({ name, changed, failed, more, ...(continueAfterMs === undefined ? {} : { continueAfterMs }) });
      if (failure === undefined) outcomes.worked.add(name);
    } catch (err) {
      const deferred = name === RAW_RETENTION_JOB && reports.length > 0 && err instanceof RawArchiveWallBudgetExhausted;
      rawArchiveDeferred ||= deferred;
      reports.push({ name, changed: 0, failed: failJob(env, deferred ? null : outcomes, { job: name, state }, err), more: deferred,
        ...(deferred ? { continueAfterMs: BACKLOG_CHAINED_WAKE_MS } : {}) });
    }
  }
  return { jobs: reports, rawArchiveDeferred };
}

/** The queue's drain after the jobs: capacity the jobs freed is spent at once. */
async function drainAfterJobs(env: ServerEnv, now: number, state: PowerState, outcomes: WakeOutcomes): Promise<number> {
  try {
    const drained = await timed(outcomes, DRAIN_STEP, () => drainQueue(env, now));
    outcomes.worked.add(DRAIN_STEP);
    return drained;
  } catch (err) {
    noteFailure(env, outcomes, DRAIN_STEP, err);
    emit({ kind: 'drain_failed', state, error_class: classify(err, env.platform?.classifyError) });
    return 0;
  }
}

/** One assertion, while its condition holds. */
const when = async (name: string, maxDepth: PowerState, holds: () => Promise<boolean>): Promise<PowerAssertion | null> =>
  await holds() ? { name, maxDepth } : null;

async function embeddingAssertion(env: ServerEnv, now: number): Promise<PowerAssertion | null> {
  if (await embeddingKeepsAwake(env, now)) return { name: 'embedding:pending', maxDepth: 'idle' };
  return when(EMBEDDING_SWEEP_ASSERTION, 'sleep', () => embeddingSweepPending(env, now));
}

/** What the engine itself asserts about the Deployment's depth: a run inside its bound keeps it no deeper than idle. A run past its bound holds nothing — its runtime is gone, and the sweep is what it needs. One existence read, whatever the count. */
export async function engineAssertions(env: ServerEnv, now: number, telemetry?: TelemetryWork): Promise<PowerAssertion[]> {
  const backlog = pendingPublication(env.db, now);
  const held = await Promise.all<PowerAssertion | null>([
    when('telemetry:due', 'sleep', async () => isTelemetryWorkDue(telemetry ?? await telemetryWork(env.db), now)),
    when('estimate:due', 'sleep', () => estimateRefreshDue(env.db, now)),
    when('device:pending', 'sleep', () => deviceReclamationPending(env.db, now)),
    when('storage-cleanup:pending', 'idle', () => storageCleanupPending(env.db)),
    when('session-pack:retirement', 'sleep', () => packRetirementPending(env.db)),
    when('deletion:running', 'sleep', () => deletionResumable(env.db, now)),
    when('reread:running', 'idle', () => rereadRunning(env.db)),
    when('retired-records:pending', 'sleep', () => retiredRecordsPending(env.db)),
    when('raw-provenance:pending', 'sleep', () => rawBackfillPending(env.db)),
    when('search:pending', 'active', () => searchBlobsDue(env.db, now)),
    when('search-check:asked', 'idle', () => searchCheckAwaited(env.db, now)),
    when('transcript:pending', 'active', async () => {
      const { sessions, state, imported } = await backlog;
      return sessions > 0 && (state === 'building' || sessions > imported.sessions);
    }),
    when('import:pending', 'idle', async () => {
      const { sessions, state, imported } = await backlog;
      return sessions > 0 && (state === 'building' || imported.sessions > 0);
    }),
    embeddingAssertion(env, now),
    // Requested work that waits keeps the Deployment awake until it runs.
    when('queue:pending', 'active', () => hasQueuedRun(env.db, 'other')),
    when('queue:budget', 'sleep', () => hasQueuedRun(env.db, 'budget')),
    when('run:live', 'idle', () => hasRunInsideBound(env.db, now, DEFAULT_DISPATCH_TIMEOUT_SECONDS, RUN_OVERRUN_MARGIN_MS)),
    // A configured backup that is due keeps the Deployment no deeper than sleep, where the job that admits it
    // runs. An inactive Deployment therefore still takes its due attempt, and deep sleep still runs nothing.
    when('recovery:due', 'sleep', () => recoveryAttemptDue(env, now)),
    // Staged payloads waiting to be released keep it there too, until the last of them has gone.
    when('recovery:prune', 'sleep', () => stagingPruneDue(env)),
    // So does a producer hold nothing has settled: it defers deletion until the job that settles it runs.
    when('recovery:hold', 'sleep', () => holdSettlementDue(env)),
    // A due store check holds it there as well, and stops holding once a run claims it: a run that fails consumes
    // its interval as one that succeeds does, so a check that cannot succeed never keeps the Deployment awake. A
    // maintenance record that cannot be read asserts nothing and is reported by name; every other job still runs,
    // and the check's own job meets the same fault when its depth runs it.
    when('maintenance:due', 'sleep', async () => {
      try { return await anyMaintenanceDue(env, now); }
      catch (err) { emit({ kind: 'maintenance_due_failed', error_class: classify(err, env.platform?.classifyError) }); return false; }
    }),
  ]);
  return held.filter((assertion) => assertion !== null);
}

/** Housekeeping that worked and found nothing rests; one that changed, left or failed something runs on the next full wake. */
const restsAfter = ({ name, changed, failed, more }: JobReport): boolean => isHousekeeping(name) && changed === 0 && failed === null && !more;

function continuedJobs(now: number, reports: readonly JobReport[], retained: readonly string[] = [], previous: Record<string, number> = {}) {
  const drainAt = Object.fromEntries([
    ...retained.map((name) => [name, previous[name] ?? now]),
    ...reports.filter((job) => job.more).map((job) => [job.name, now + Math.max(BACKLOG_CHAINED_WAKE_MS, job.continueAfterMs ?? CHAINED_WAKE_MS)]),
  ]);
  return { draining: Object.keys(drainAt), drainAt };
}

function continuationDelay(now: number, cadence: number, drainAt: Record<string, number>, rawArchiveTurns: number): number {
  const reserved = rawArchiveTurns > 0 ? drainAt[RAW_RETENTION_JOB] : undefined;
  const due = reserved === undefined ? Object.values(drainAt) : [reserved];
  return Math.max(0, Math.min(cadence, ...due.map((at) => at - now)));
}

interface TickOptions { serverUrl?: string; wake?: TickWake; pacer?: TickPacer; workRequested?: boolean }

/**
 * `wake` names which wake this tick is: a target's own clock passes `'clock'`; a tick an owner requests is `'request'`.
 * A clock also passes its `pacer`, which this tick reads to decide whether it drains only, and updates.
 */
export async function runTick(env: ServerEnv, now: number, options: TickOptions = {}): Promise<TickReport> {
  const outcomes = wakeOutcomes();
  const from = Date.now();
  let report: TickReport | undefined;
  try {
    report = await tickOnce(env, now, options, outcomes);
    return report;
  } finally {
    const elapsed = Date.now() - from;
    if (elapsed >= SLOW_WAKE_MS) {
      emit({ kind: 'slow_wake', ...(report === undefined ? {} : { state: report.state, held_by: report.heldBy, drain_only: report.drainOnly,
        continues: report.jobs.filter(({ more }) => more).map(({ name }) => name) }),
        elapsed_ms: elapsed, steps_ms: outcomes.spent.reduce((sum, { ms }) => sum + ms, 0),
        longest: outcomes.spent.sort((a, b) => b.ms - a.ms).slice(0, SLOW_WAKE_JOBS) });
    }
  }
}

async function tickOnce(env: ServerEnv, now: number, options: TickOptions, outcomes: WakeOutcomes): Promise<TickReport> {
  const pacer = options.pacer;
  const telemetry = await telemetryWork(env.db);
  const failuresBefore = await failuresHeld(env);
  // Work arrived at a clock at rest: its next full wake comes at the active cadence, and sets the depth anew.
  if (options.workRequested && pacer?.state === 'sleep') pacer.state = 'active';
  if (drainOnlyAt(pacer, now) && !(pacer.heldBy === EMBEDDING_SWEEP_ASSERTION && await embeddingKeepsAwake(env, now))) {
    const workState = options.workRequested ? 'active' : pacer.state;
    const requested = options.workRequested ? jobsDueAt(workState, options.wake ?? 'clock').filter(job => job.onWorkWake).map(job => job.name) : [];
    const due = [...new Set([...pacer.draining.filter((name) => (pacer.drainAt?.[name] ?? 0) <= now), ...requested])];
    const turnsLeft = pacer.rawArchiveTurns ?? 0;
    const archiveTurn = turnsLeft > 0 && due.includes(RAW_RETENTION_JOB);
    const selected = archiveTurn ? [RAW_RETENTION_JOB] : due;
    const jobsToRun = selected.includes(SESSION_PACK_JOB) && !await packRetirementPending(env.db)
      ? selected.filter(name => name !== SESSION_PACK_JOB) : selected;
    const { jobs, rawArchiveDeferred } = await runJobs(env, now, workState, { jobs: jobsToRun, drainOnly: true, telemetry, outcomes });
    const drained = archiveTurn ? 0 : await drainAfterJobs(env, now, workState, outcomes);
    await keepFailures(env, now, failuresBefore, outcomes);
    const retained = [...new Set([...pacer.draining, ...requested])].filter((name) => !selected.includes(name));
    const archiveReport = archiveTurn ? jobs.find(job => job.name === RAW_RETENTION_JOB) : undefined;
    const rawArchiveTurns = rawArchiveDeferred ? RAW_ARCHIVE_RESERVED_WAKES
      : archiveTurn ? (archiveReport?.more ? turnsLeft - 1 : 0) : turnsLeft;
    if (archiveReport?.more && rawArchiveTurns > 0) archiveReport.continueAfterMs = BACKLOG_CHAINED_WAKE_MS;
    const continuation = continuedJobs(now, jobs, retained, pacer.drainAt);
    const untilFull = Math.max(0, pacer.fullAt + nextWakeDelayMs(pacer.state, WAKE_INTERVALS)! - now);
    const nextWakeMs = continuationDelay(now, untilFull, continuation.drainAt, rawArchiveTurns);
    Object.assign(pacer, continuation, { rawArchiveTurns });
    const backlog = await pendingPublication(env.db, now);
    return { state: workState, heldBy: pacer.heldBy, drained, scheduled: { dispatched: 0, skipped: 0 }, idleMs: pacer.idleMs, jobs, nextWakeMs, backlog, drainOnly: true };
  }
  const last = await lastActivityAt(env.db);
  const idleMs = last === null ? null : Math.max(0, now - last);
  const depth = (assertions: PowerAssertion[]) => resolvePowerState(idleMs ?? Number.POSITIVE_INFINITY, POWER_THRESHOLDS, assertions);
  // Recent activity alone keeps the Deployment active, whatever is asserted.
  const natural = depth([]);
  const [resolved, retiringPacks] = await Promise.all([
    natural.state === 'active' ? natural : engineAssertions(env, now, telemetry)
      // A request for work brings the server up to where every job a request can be for runs, activity or not.
      .then((held) => depth(options.workRequested ? [...held, { name: 'work:requested', maxDepth: 'idle' }] : held)),
    packRetirementPending(env.db),
  ]);
  const due = jobsDueAt(resolved.state, options.wake ?? 'request').filter(({ name }) => name !== SESSION_PACK_JOB || retiringPacks);
  const jobsDue = due.filter(({ name }) => (pacer?.restUntil?.[name] ?? 0) <= now).map(({ name }) => name);
  const { jobs, rawArchiveDeferred } = await runJobs(env, now, resolved.state, { jobs: jobsDue, telemetry, outcomes });
  if (!retiringPacks) outcomes.worked.add(SESSION_PACK_JOB);

  // The clock's own dispatches, then the drain: a scheduled task past a limit joins the queue this same wake.
  let scheduled: ScheduleReport = { dispatched: 0, skipped: 0 };
  if (resolved.state !== 'deep_sleep') {
    // A clock has no request in hand; the origin the operator declared is where its runs call back to.
    const serverUrl = options.serverUrl ?? env.origin ?? null;
    if (serverUrl === null) emit({ kind: 'schedule_skipped', state: resolved.state, skip: 'no_origin' });
    else {
      try {
        scheduled = await timed(outcomes, SCHEDULE_STEP, () => runScheduledTasks(env, resolved.state, now, serverUrl));
        if (scheduled.failed === undefined) outcomes.worked.add(SCHEDULE_STEP);
        else noteFailure(env, outcomes, SCHEDULE_STEP, new JobFailure('schedule_project_failed'));
      } catch (err) {
        noteFailure(env, outcomes, SCHEDULE_STEP, err);
        emit({ kind: 'schedule_failed', state: resolved.state, error_class: classify(err, env.platform?.classifyError) });
      }
    }
  }

  // Capacity the jobs freed is spent at once; a queue that stays held waits for the next wake.
  const drained = await drainAfterJobs(env, now, resolved.state, outcomes);
  await keepFailures(env, now, failuresBefore, outcomes);

  // Work a job left is taken by a wake soon after this one; the cadence is the longest the next wake waits.
  const cadence = nextWakeDelayMs(resolved.state, WAKE_INTERVALS);
  const continuation = continuedJobs(now, jobs);
  const rawArchiveTurns = rawArchiveDeferred ? RAW_ARCHIVE_RESERVED_WAKES : 0;
  const nextWakeMs = cadence === null ? null : continuationDelay(now, cadence, continuation.drainAt, rawArchiveTurns);
  const backlog = await pendingPublication(env.db, now);
  if (pacer !== undefined) Object.assign(pacer, { fullAt: now, state: resolved.state, heldBy: resolved.heldBy,
    idleMs, rawArchiveTurns, ...continuation,
    restUntil: { ...pacer.restUntil, ...Object.fromEntries(jobs.filter(restsAfter).map(({ name }) => [name, now + HOUSEKEEPING_REST_MS])) } });
  return { state: resolved.state, heldBy: resolved.heldBy, drained, scheduled, idleMs, jobs, nextWakeMs, backlog, drainOnly: false };
}
