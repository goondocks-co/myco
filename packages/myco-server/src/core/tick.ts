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
import type { ServerEnv } from './adapters.js';
import { jobsDueAt, RAW_RETENTION_JOB, SESSION_PACK_JOB, type TickWake } from './jobs.js';
import { JOB_IMPLEMENTATIONS, type JobOutcome } from './jobs-run.js';
import { DEFAULT_DISPATCH_TIMEOUT_SECONDS, RUN_OVERRUN_MARGIN_MS } from './run-deadline.js';
import { nextWakeDelayMs, resolvePowerState, type PowerAssertion, type PowerState, type PowerThresholds, type WakeIntervals } from './power.js';
import { hasQueuedRun } from '../db/runs/queue.js';
import { hasRunInsideBound } from '../db/runs/claim.js';
import { drainQueue } from './harness.js';
import { runScheduledTasks, type ScheduleReport } from './scheduled-tasks.js';
import { lastActivityAt } from './activity.js';
import { classify, constraintDetail, emit } from '../telemetry.js';
import { searchBlobsDue } from '../db/search/blob-index.js';
import { recoveryAttemptDue } from './recovery-schedule.js';
import { stagingPruneDue } from './staging-retention.js';
import { holdSettlementDue } from './recovery-hold.js';
import { pendingPublication, type PublicationBacklog } from '../db/documents/status.js';
import { embeddingKeepsAwake, embeddingSweepPending, EMBEDDING_SWEEP_ASSERTION } from './embedding/jobs.js';
import { anyMaintenanceDue } from './store-maintenance.js';
import { SESSION_PACK_CONTINUE_MS } from './session-pack.js';
import { RawArchiveWallBudgetExhausted } from './raw-archive.js';

/** Inactivity before each depth: the same thresholds the 1.4 daemon applies on a machine. */
export const POWER_THRESHOLDS: PowerThresholds = { idleMs: 5 * 60_000, sleepMs: 30 * 60_000, deepSleepMs: 90 * 60_000 };
/** How long a woken Deployment waits before the next wake, by depth. Cadence, not a ceiling. */
export const WAKE_INTERVALS: WakeIntervals = { activeMs: 60_000, sleepMs: 5 * 60_000 };

interface JobReport extends JobOutcome {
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
const TRAILING_JOBS = new Set([SESSION_PACK_JOB]);
const ARCHIVE_JOBS = new Set(['storage-content-cleanup', RAW_RETENTION_JOB]);
/** A missed archive gets a bounded run of fresh wakes before capture resumes ordinary admission. */
const RAW_ARCHIVE_RESERVED_WAKES = 4;
export const SESSION_PACK_YIELD_LIMIT = 4;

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
 * other job therefore run no later than they would on a quiet Deployment. It is held in memory: a clock that loses it
 * runs every job on its next wake.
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
  /** Dedicated archive wakes left after an ordinary wake denied the job a budget. */
  rawArchiveTurns?: number;
  /** Consecutive due pack passes that had no allowance to examine work. */
  sessionPackYields?: number;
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

/** Runs `jobs` at `state`, reporting each as it ends. */
async function runJobs(env: ServerEnv, now: number, state: PowerState, options: { jobs: readonly string[]; drainOnly?: boolean; telemetry: TelemetryWork }) {
  const reports: JobReport[] = [];
  let rawArchiveDeferred = false;
  const started = Date.now();
  const measured = measuredContentEnv(env, { statements: WAKE_JOB_STATEMENT_LIMIT, blobCalls: WAKE_JOB_BLOB_LIMIT,wallMs:CONTENT_WALL_MS });
  const jobs = telemetryJobs({ work: options.telemetry, now, jobs: options.jobs });
  const drainOnly = options.drainOnly ?? false;
  const ordered = [...jobs.filter(name => name === 'transcript-parse'),
    ...jobs.filter(name => name !== 'transcript-parse' && !ARCHIVE_JOBS.has(name) && !TRAILING_JOBS.has(name)),
    ...jobs.filter(name => ARCHIVE_JOBS.has(name)),
    ...jobs.filter(name => TRAILING_JOBS.has(name))];
  for (const name of ordered) {
    const run = JOB_IMPLEMENTATIONS[name];
    if (run === undefined) {
      reports.push({ name, changed: 0, failed: 'unimplemented', more: false });
      continue;
    }
    const trailing = TRAILING_JOBS.has(name);
    if (measured.usage.statements + CONTENT_WAKE_JOB_RESERVE > WAKE_JOB_STATEMENT_LIMIT
      || measured.usage.blobCalls + CONTENT_BLOB_LIMIT > WAKE_JOB_BLOB_LIMIT
      || ((ARCHIVE_JOBS.has(name) || trailing) && Date.now() - started >= CONTENT_WALL_MS)
      || (trailing && rawArchiveDeferred)) {
      const deferred = name === RAW_RETENTION_JOB && reports.length > 0;
      rawArchiveDeferred ||= deferred;
      reports.push({ name, changed: 0, failed: null, more: name !== RAW_RETENTION_JOB || deferred,
        ...(deferred ? { continueAfterMs: BACKLOG_CHAINED_WAKE_MS }
          : trailing ? { continueAfterMs: SESSION_PACK_CONTINUE_MS, yielded: true as const } : {}) });
      continue;
    }
    try {
      const answered = await run(measured.env, now, state, { drainOnly });
      const { changed, more, continueAfterMs, yielded } = typeof answered === 'number' ? { changed: answered, more: false } : answered;
      reports.push({ name, changed, failed: null, more, ...(continueAfterMs === undefined ? {} : { continueAfterMs }),
        ...(yielded ? { yielded } : {}) });
    } catch (err) {
      const deferred = name === RAW_RETENTION_JOB && reports.length > 0 && err instanceof RawArchiveWallBudgetExhausted;
      rawArchiveDeferred ||= deferred;
      const failed = classify(err, env.platform?.classifyError);
      const detail = failed === 'constraint' ? constraintDetail(err) : undefined;
      const code = err instanceof Error && /^[a-z][a-z0-9_]{2,63}$/.test(err.message) ? err.message : undefined;
      emit({ kind: 'job_failed', job: name, state, error_class: failed, ...(code === undefined ? { error_name: err instanceof Error ? err.name : typeof err } : { error_code: code }),
        ...(detail === undefined ? {} : { constraint_detail: detail }) });
      reports.push({ name, changed: 0, failed, more: deferred,
        ...(deferred ? { continueAfterMs: BACKLOG_CHAINED_WAKE_MS } : {}) });
    }
  }
  return { jobs: reports, rawArchiveDeferred };
}

async function runWakeJobs(env: ServerEnv, now: number, state: PowerState, options: {
  jobs: readonly string[]; drainOnly?: boolean; telemetry: TelemetryWork; pacer?: TickPacer;
}) {
  const yields = options.pacer?.sessionPackYields ?? 0;
  const archiveReserved = (options.pacer?.rawArchiveTurns ?? 0) > 0 && options.jobs.includes(RAW_RETENTION_JOB);
  const archiveTurn = options.drainOnly === true && archiveReserved;
  const packTurn = yields >= SESSION_PACK_YIELD_LIMIT && options.jobs.includes(SESSION_PACK_JOB) && !archiveReserved;
  const selected = archiveTurn ? [RAW_RETENTION_JOB] : packTurn ? [SESSION_PACK_JOB] : options.jobs;
  if (packTurn) emit({ kind: 'session_pack_turn', yields });
  const result = await runJobs(env, now, state, { ...options, jobs: selected });
  const pack = result.jobs.find(job => job.name === SESSION_PACK_JOB);
  const sessionPackYields = packTurn ? 0 : pack === undefined ? yields : pack.yielded ? yields + 1 : 0;
  return { ...result, selected, archiveTurn, packTurn, sessionPackYields };
}

/** The queue's drain after the jobs: capacity the jobs freed is spent at once. */
async function drainAfterJobs(env: ServerEnv, now: number, state: PowerState): Promise<number> {
  try {
    return await drainQueue(env, now);
  } catch (err) {
    emit({ kind: 'drain_failed', state, error_class: classify(err, env.platform?.classifyError) });
    return 0;
  }
}

/** What the engine itself asserts about the Deployment's depth: a run inside its bound keeps it no deeper than idle. A run past its bound holds nothing — its runtime is gone, and the sweep is what it needs. One existence read, whatever the count. */
export async function engineAssertions(env: ServerEnv, now: number, telemetry?: TelemetryWork): Promise<PowerAssertion[]> {
  const [inside, queued,budgetQueued] = await Promise.all([hasRunInsideBound(env.db, now, DEFAULT_DISPATCH_TIMEOUT_SECONDS, RUN_OVERRUN_MARGIN_MS), hasQueuedRun(env.db,'other'),hasQueuedRun(env.db,'budget')]);
  const assertions: PowerAssertion[] = [];
  if (isTelemetryWorkDue(telemetry ?? await telemetryWork(env.db), now)) assertions.push({ name: 'telemetry:due', maxDepth: 'sleep' });
  if (await estimateRefreshDue(env.db,now)) assertions.push({name:'estimate:due',maxDepth:'sleep'});
  if (await deviceReclamationPending(env.db, now)) assertions.push({ name: 'device:pending', maxDepth: 'sleep' });
  if (await storageCleanupPending(env.db)) assertions.push({ name: 'storage-cleanup:pending', maxDepth: 'idle' });
  if (await rawBackfillPending(env.db)) assertions.push({ name: 'raw-provenance:pending', maxDepth: 'sleep' });
  if (await searchBlobsDue(env.db, now)) assertions.push({ name: 'search:pending', maxDepth: 'active' });
  const backlog = await pendingPublication(env.db, now);
  if (backlog.sessions > 0 && (backlog.state === 'building' || backlog.sessions > backlog.imported.sessions)) assertions.push({ name: 'transcript:pending', maxDepth: 'active' });
  if (backlog.sessions > 0 && (backlog.state === 'building' || backlog.imported.sessions > 0)) assertions.push({ name: 'import:pending', maxDepth: 'idle' });
  if (await embeddingKeepsAwake(env, now)) assertions.push({ name: 'embedding:pending', maxDepth: 'idle' });
  else if (await embeddingSweepPending(env, now)) assertions.push({ name: EMBEDDING_SWEEP_ASSERTION, maxDepth: 'sleep' });
  // Requested work that waits keeps the Deployment awake until it runs.
  if (queued) assertions.push({ name: 'queue:pending', maxDepth: 'active' });
  if (budgetQueued) assertions.push({ name: 'queue:budget', maxDepth: 'sleep' });
  if (inside) assertions.push({ name: 'run:live', maxDepth: 'idle' });
  // A configured backup that is due keeps the Deployment no deeper than sleep, where the job that admits it
  // runs. An inactive Deployment therefore still takes its due attempt, and deep sleep still runs nothing.
  if (await recoveryAttemptDue(env, now)) assertions.push({ name: 'recovery:due', maxDepth: 'sleep' });
  // Staged payloads waiting to be released keep it there too, until the last of them has gone.
  if (await stagingPruneDue(env)) assertions.push({ name: 'recovery:prune', maxDepth: 'sleep' });
  // So does a producer hold nothing has settled: it defers deletion until the job that settles it runs.
  if (await holdSettlementDue(env)) assertions.push({ name: 'recovery:hold', maxDepth: 'sleep' });
  // A due store check holds it there as well, and stops holding once a run claims it: a run that fails consumes
  // its interval as one that succeeds does, so a check that cannot succeed never keeps the Deployment awake. A
  // maintenance record that cannot be read asserts nothing and is reported by name; every other job still runs,
  // and the check's own job meets the same fault when its depth runs it.
  try {
    if (await anyMaintenanceDue(env, now)) assertions.push({ name: 'maintenance:due', maxDepth: 'sleep' });
  } catch (err) {
    emit({ kind: 'maintenance_due_failed', error_class: classify(err, env.platform?.classifyError) });
  }
  return assertions;
}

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

/**
 * `wake` names which wake this tick is: a target's own clock passes `'clock'`; a tick an owner requests is `'request'`.
 * A clock also passes its `pacer`, which this tick reads to decide whether it drains only, and updates.
 */
export async function runTick(env: ServerEnv, now: number, options: { serverUrl?: string; wake?: TickWake; pacer?: TickPacer; workRequested?: boolean } = {}): Promise<TickReport> {
  const pacer = options.pacer;
  const telemetry = await telemetryWork(env.db);
  if (drainOnlyAt(pacer, now) && !(pacer.heldBy === EMBEDDING_SWEEP_ASSERTION && await embeddingKeepsAwake(env, now))) {
    const workState = options.workRequested ? 'active' : pacer.state;
    const requested = options.workRequested ? jobsDueAt(workState, options.wake ?? 'clock').filter(job => job.onWorkWake).map(job => job.name) : [];
    const due = [...new Set([...pacer.draining.filter((name) => (pacer.drainAt?.[name] ?? 0) <= now), ...requested])];
    const turnsLeft = pacer.rawArchiveTurns ?? 0;
    const { jobs, rawArchiveDeferred, selected, archiveTurn, packTurn, sessionPackYields } = await runWakeJobs(env, now, workState, {
      jobs: due, drainOnly: true, telemetry, pacer,
    });
    const drained = archiveTurn || packTurn ? 0 : await drainAfterJobs(env, now, workState);
    const retained = [...new Set([...pacer.draining, ...requested])].filter((name) => !selected.includes(name));
    const archiveReport = archiveTurn ? jobs.find(job => job.name === RAW_RETENTION_JOB) : undefined;
    const rawArchiveTurns = rawArchiveDeferred ? RAW_ARCHIVE_RESERVED_WAKES
      : archiveTurn ? (archiveReport?.more ? turnsLeft - 1 : 0) : turnsLeft;
    if (archiveReport?.more && rawArchiveTurns > 0) archiveReport.continueAfterMs = BACKLOG_CHAINED_WAKE_MS;
    const continuation = continuedJobs(now, jobs, retained, pacer.drainAt);
    const untilFull = Math.max(0, pacer.fullAt + nextWakeDelayMs(pacer.state, WAKE_INTERVALS)! - now);
    const nextWakeMs = continuationDelay(now, untilFull, continuation.drainAt, rawArchiveTurns);
    Object.assign(pacer, continuation, { rawArchiveTurns, sessionPackYields });
    const backlog = await pendingPublication(env.db, now);
    return { state: workState, heldBy: pacer.heldBy, drained, scheduled: { dispatched: 0, skipped: 0 }, idleMs: pacer.idleMs, jobs, nextWakeMs, backlog, drainOnly: true };
  }
  const last = await lastActivityAt(env.db);
  const idleMs = last === null ? null : Math.max(0, now - last);
  const assertions = await engineAssertions(env, now, telemetry);
  const resolved = resolvePowerState(idleMs ?? Number.POSITIVE_INFINITY, POWER_THRESHOLDS, assertions);
  const { jobs, rawArchiveDeferred, packTurn, sessionPackYields } = await runWakeJobs(env, now, resolved.state, {
    jobs: jobsDueAt(resolved.state, options.wake ?? 'request').map((job) => job.name),
    telemetry, pacer,
  });
  if (packTurn && pacer !== undefined) {
    // The full wake stays due after the dedicated pack pass.
    const retained = pacer.draining.filter(name => name !== SESSION_PACK_JOB);
    const continuation = continuedJobs(now, jobs, retained, pacer.drainAt);
    Object.assign(pacer, continuation, { sessionPackYields });
    const backlog = await pendingPublication(env.db, now);
    return { ...resolved, drained: 0, scheduled: { dispatched: 0, skipped: 0 }, idleMs, jobs,
      nextWakeMs: BACKLOG_CHAINED_WAKE_MS, backlog, drainOnly: true };
  }

  // The clock's own dispatches, then the drain: a scheduled task past a limit joins the queue this same wake.
  let scheduled: ScheduleReport = { dispatched: 0, skipped: 0 };
  if (resolved.state !== 'deep_sleep') {
    // A clock has no request in hand; the origin the operator declared is where its runs call back to.
    const serverUrl = options.serverUrl ?? env.origin ?? null;
    if (serverUrl === null) emit({ kind: 'schedule_skipped', state: resolved.state, skip: 'no_origin' });
    else {
      try {
        scheduled = await runScheduledTasks(env, resolved.state, now, serverUrl);
      } catch (err) {
        emit({ kind: 'schedule_failed', state: resolved.state, error_class: classify(err, env.platform?.classifyError) });
      }
    }
  }

  // Capacity the jobs freed is spent at once; a queue that stays held waits for the next wake.
  const drained = await drainAfterJobs(env, now, resolved.state);

  // Work a job left is taken by a wake soon after this one; the cadence is the longest the next wake waits.
  const cadence = nextWakeDelayMs(resolved.state, WAKE_INTERVALS);
  const continuation = continuedJobs(now, jobs);
  const rawArchiveTurns = rawArchiveDeferred ? RAW_ARCHIVE_RESERVED_WAKES : 0;
  const nextWakeMs = cadence === null ? null : continuationDelay(now, cadence, continuation.drainAt, rawArchiveTurns);
  const backlog = await pendingPublication(env.db, now);
  if (pacer !== undefined) Object.assign(pacer, { fullAt: now, state: resolved.state, heldBy: resolved.heldBy,
    idleMs, rawArchiveTurns, sessionPackYields, ...continuation });
  return { state: resolved.state, heldBy: resolved.heldBy, drained, scheduled, idleMs, jobs, nextWakeMs, backlog, drainOnly: false };
}
