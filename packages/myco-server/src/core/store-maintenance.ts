import type { maintenanceRefusal } from '@goondocks/myco-shared/vocabulary';
/**
 * Routine store maintenance: optimizing the query planner's statistics and checking the store's integrity.
 *
 * One operation serves the clock's job and an owner's request. It reads the owner's cadence, claims the check
 * under a unique run id, asks the target's port to do the work, and records what the port found. The record is
 * the Deployment's latest outcome per check, held in its own key-value row (`schema_meta`); the cadence reads the
 * last claim's start, so a restart keeps it and a duplicate wake in one interval claims nothing.
 *
 * What a target can do is its port's declaration, never inferred: a check the port does not support is stated as
 * unavailable with its reason, and a measurement the target has no source for is unavailable rather than zero.
 *
 * One check runs at a time on a Deployment. How that is held depends on what bounds the work on the target, which
 * its port declares (`Exclusivity`). A completion lands only on the record its own run created, so no run ever
 * replaces the outcome of a newer one.
 *
 * Whoever asks for a check is admitted by its claim. What the claimed run writes after that is the server's own
 * (`MaintenanceRecords`), so a check keeps what it finds when the standing of whoever started it changes meanwhile.
 *
 * A run on a `serving-owner` target has no bound but the store's size, so its caller claims it and hands the work
 * to the env's deferral (`afterResponse`), which the serving process drains before it closes the store; the tick
 * carries on with its other jobs, and an owner's request is answered with the running claim. A `platform-limit`
 * run is bounded and finishes inside the invocation that claimed it.
 */
import type { ServerEnv } from './adapters.js';
import type { PowerState } from './power.js';
import { storedSettings } from './settings.js';
import { claimMaintenanceOutcome, maintenanceOutcomeText, maintenanceRecords } from '../db/maintenance/outcomes.js';
import { boundFindings, MAX_FINDINGS, type BoundedFindings } from '../db/maintenance/findings.js';
import { IntegrityWalkInterrupted } from '../db/maintenance/store-checks.js';
import { readDeploymentStorageUsage } from '../db/storage/usage.js';
import { classify, emit } from '../telemetry.js';

export const MAINTENANCE_CHECKS = ['optimize', 'integrity'] as const;
export type MaintenanceCheck = (typeof MAINTENANCE_CHECKS)[number];

export const isMaintenanceCheck = (value: string): value is MaintenanceCheck =>
  (MAINTENANCE_CHECKS as readonly string[]).includes(value);

/** The job each check runs as. This registry of names is `jobs.ts`'s; the checks map onto it one to one. */
export const MAINTENANCE_JOB = {
  optimize: 'database-optimize',
  integrity: 'database-integrity-check',
} as const satisfies Readonly<Record<MaintenanceCheck, string>>;

/**
 * The owner's settings for each check and the interval bounds the dashboard offers.
 *
 * No leaf here has a declared default: an unset toggle or interval is not configured, and nothing runs. A value
 * outside the bounds or of the wrong type is reported as invalid rather than clamped or replaced.
 */
export const MAINTENANCE_SETTINGS: Readonly<Record<MaintenanceCheck, { enabled: string; interval: string; minHours: number; maxHours: number }>> = {
  optimize: { enabled: 'maintenance.auto_optimize', interval: 'maintenance.auto_optimize_interval_hours', minHours: 1, maxHours: 720 },
  integrity: { enabled: 'maintenance.auto_integrity_check', interval: 'maintenance.auto_integrity_check_interval_hours', minHours: 1, maxHours: 8760 },
};

const HOUR_MS = 3_600_000;

/** What a target measured, or why it could not. */
export type StoreMeasurement =
  | { name: MeasurementName; state: 'measured'; value: number; unit: 'bytes' }
  | { name: MeasurementName; state: 'unavailable'; reason: string; reasonCode?: string };
export type MeasurementName = 'size' | 'reclaimable' | 'size_limit' | 'daily_quota' | 'blob_bytes';

/** A measurement with the instant the check that took it finished. */
type DatedMeasurement = StoreMeasurement & { measuredAt: number };

/** What a port reports from one check. `findings` are the store's own words, one per problem. */
export interface PortResult {
  findings: string[];
  /** Findings the port found but did not hand over, when it bounds them itself. */
  findingsOmitted?: number;
  measurements: StoreMeasurement[];
}

type CheckSupport = { supported: true; label: string } | { supported: false; reason: string; reasonCode?: string };

/**
 * How a target keeps one check running at a time.
 *
 * `serving-owner`: the port belongs to the one process that serves the store for its whole lifetime, so the
 * port's own record of the work it has in flight is the whole truth. A check is running exactly while this
 * process has it in flight, however long that takes, and a running record another holder left behind is dead.
 *
 * `platform-limit`: every statement ends within `statementLimitMs`. The initial claim covers discovery,
 * its first progress checkpoint and completion; each checkpoint records the remaining statements and metadata
 * commits before the next bounded batch. A running record is live until that recorded budget expires.
 */
export type Exclusivity =
  | { kind: 'serving-owner'; holder: string }
  | { kind: 'platform-limit'; statementLimitMs: number; statements: Readonly<Record<MaintenanceCheck, number>> };

/** The statements a claim sends before the check's own: one conditional write answering whether it landed. */
const CLAIM_STATEMENTS = 1;
export const MAINTENANCE_PROGRESS_STATEMENTS = 2;
const MAINTENANCE_COMPLETION_STATEMENTS = 1;

/** The statements this module sends inside a check beside the port's own: optimize also measures the bytes recorded blobs hold. */
const RECORD_STATEMENTS: Readonly<Record<MaintenanceCheck, number>> = { optimize: 1, integrity: 0 };

/** What a check measures on every target beside what the port reports: optimize reads the registered bytes counters hold. */
async function recordMeasurements(env: ServerEnv, check: MaintenanceCheck): Promise<StoreMeasurement[]> {
  if (check !== 'optimize') return [];
  try {
    const usage = await readDeploymentStorageUsage(env.db);
    return usage.state === 'ready'
      ? [{ name: 'blob_bytes', state: 'measured', value: usage.registeredLogicalBytes, unit: 'bytes' }]
      : [{ name: 'blob_bytes', state: 'unavailable', reason: 'existing stored files are still being counted', reasonCode: 'building' }];
  } catch (error) {
    return [{ name: 'blob_bytes', state: 'unavailable', reason: classify(error, env.platform?.classifyError) }];
  }
}

/** How far a check has got, counted in the tables and statements its target actually sends. */
export interface MaintenanceProgress {
  completedTables: number;
  totalTables: number;
  completedStatements: number;
  totalStatements: number;
  remainingBatches: number;
}

/** One target's store maintenance: what it supports, how it holds a check exclusive, and the work. */
export interface StoreMaintenancePort {
  support: Readonly<Record<MaintenanceCheck, CheckSupport>>;
  exclusivity: Exclusivity;
  /** What ends the store's growth: the plan an administrator states, or the disk under it. */
  limitedBy: 'plan' | 'disk';
  /** The store as it is now, at a cost that does not grow with it. */
  measure(): Promise<StoreMeasurement[]>;
  /** `progress` receives the coverage so far and everything found so far, which it records together. */
  run(check: MaintenanceCheck, progress?: (value: MaintenanceProgress, found: BoundedFindings) => Promise<void>): Promise<PortResult>;
}

/** How an outcome ended. `failed` carries `errorClass`; `findings` means the store answered with problems. */
type OutcomeState = 'running' | 'healthy' | 'findings' | 'failed';
type MaintenanceTrigger = 'schedule' | 'owner';

/** The latest outcome of one check, as recorded. */
export interface MaintenanceOutcome {
  progress?: MaintenanceProgress;
  runId: string;
  check: MaintenanceCheck;
  trigger: MaintenanceTrigger;
  state: OutcomeState;
  startedAt: number;
  /** For a `platform-limit` target, when the run's work is over at the latest, counted from the write of its claim; null on a `serving-owner` target. */
  claimExpiresAt: number | null;
  /** The serving process that ran it, on a `serving-owner` target. */
  holder: string | null;
  finishedAt: number | null;
  /** The named cause when `state` is `failed`. */
  errorClass: string | null;
  findings: string[];
  findingCodes?: string[];
  /** Findings beyond `MAX_FINDINGS` that were not kept. */
  findingsOmitted: number;
  measurements: StoreMeasurement[];
  /** The power state the wake resolved, for a scheduled run. */
  powerState: PowerState | null;
  /** Runs in a row, this one the last, that stopped before their end. */
  unfinished?: number;
  /** On a running record, the last finished outcome of this check, which this run has not yet replaced; on a failed one, what was found before it and still stands. */
  previous?: MaintenanceOutcome | null;
}

/** Where a claimed run writes. `progress` refuses once the run no longer holds a live claim; `finish` answers whether its outcome landed on its own record. */
export interface MaintenanceRecords {
  progress(record: MaintenanceOutcome, now: number): Promise<void>;
  finish(record: MaintenanceOutcome): Promise<boolean>;
}

/** Why a run did not start. */
type MaintenanceRefusal = typeof maintenanceRefusal.values[number];

/**
 * `recorded` is false when the run's own record had been replaced before it finished, and the newer record stands.
 * `started` is a claimed run whose work continues in the env's deferral; `record` is its running claim.
 */
type RunAnswer =
  | { outcome: 'ran'; record: MaintenanceOutcome; recorded: boolean }
  | { outcome: 'started'; record: MaintenanceOutcome }
  | { outcome: 'refused'; refusal: MaintenanceRefusal; reason: string };

/**
 * A check's cadence as the owner's leaves state it. `not_configured` names the unset leaf; `invalid` names the
 * leaf whose stored value the dashboard could not have written. Only `on` schedules anything.
 */
type Cadence =
  | { state: 'on'; intervalHours: number }
  | { state: 'off' }
  | { state: 'not_configured'; leaf: string }
  | { state: 'invalid'; leaf: string; reason: string };

/** The owner's cadence for a check, read from the stored leaves alone. */
export async function cadenceOf(env: Pick<ServerEnv, 'db'>, check: MaintenanceCheck): Promise<Cadence> {
  const spec = MAINTENANCE_SETTINGS[check];
  const held = await storedSettings(env.db, [spec.enabled, spec.interval]);
  const enabled = held.get(spec.enabled);
  if (enabled === undefined) return { state: 'not_configured', leaf: spec.enabled };
  if (enabled.violation !== null) return { state: 'invalid', leaf: spec.enabled, reason: 'expected on or off' };
  if (enabled.value !== true) return { state: 'off' };
  const interval = held.get(spec.interval);
  if (interval === undefined) return { state: 'not_configured', leaf: spec.interval };
  if (interval.violation !== null) {
    return { state: 'invalid', leaf: spec.interval, reason: `expected a whole number of hours from ${spec.minHours} to ${spec.maxHours}` };
  }
  const hours = interval.value as number;
  return { state: 'on', intervalHours: hours };
}

/** A recorded outcome. This module is the row's only writer, so an unreadable row is a fault to surface, never a check that never ran. */
function parseOutcome(raw: string | null): MaintenanceOutcome | null {
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as MaintenanceOutcome;
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.runId !== 'string') throw new Error('the recorded maintenance outcome is unreadable');
  return maintenanceWordsCodes(parsed);
}

/** The latest recorded outcome of a check, or null when it has never run. */
export async function latestOutcome(env: Pick<ServerEnv, 'db'>, check: MaintenanceCheck): Promise<MaintenanceOutcome | null> {
  return parseOutcome(await maintenanceOutcomeText(env.db, check));
}

/**
 * The newest recorded value of every measurement, each dated by the finish of the check that took it. A measurement
 * two checks take is the later one's. Read from the recorded outcomes alone: the store is not measured again.
 */
export async function latestMeasurements(env: Pick<ServerEnv, 'db'>): Promise<DatedMeasurement[]> {
  const newest = new Map<MeasurementName, DatedMeasurement>();
  for (const check of MAINTENANCE_CHECKS) {
    const outcome = await latestOutcome(env, check);
    if (outcome === null || outcome.finishedAt === null) continue;
    for (const m of outcome.measurements) {
      const held = newest.get(m.name);
      if (held === undefined || outcome.finishedAt > held.measuredAt) newest.set(m.name, { ...m, measuredAt: outcome.finishedAt });
    }
  }
  return [...newest.values()];
}

/** Checks in flight in this process, per serving-owner port: the port is made once per serving process. */
const inFlight = new WeakMap<StoreMaintenancePort, Set<MaintenanceCheck>>();

function inFlightOf(port: StoreMaintenancePort): Set<MaintenanceCheck> {
  let held = inFlight.get(port);
  if (held === undefined) { held = new Set(); inFlight.set(port, held); }
  return held;
}

/** Whether a check is running now, by the port's own exclusivity. */
function checkRunning(port: StoreMaintenancePort, latest: MaintenanceOutcome | null, check: MaintenanceCheck, now: number): boolean {
  if (port.exclusivity.kind === 'serving-owner') return inFlightOf(port).has(check);
  return latest !== null && latest.state === 'running' && latest.claimExpiresAt !== null && latest.claimExpiresAt > now;
}

/** When a configured check next falls due: the last run's start plus the interval, or now when it never ran. */
function dueAt(cadence: Cadence, latest: MaintenanceOutcome | null, now: number): number | null {
  if (cadence.state !== 'on') return null;
  return latest === null ? now : latest.startedAt + cadence.intervalHours * HOUR_MS;
}

/**
 * Whether the clock should run this check now: supported, configured, not running, and due.
 *
 * A run that failed consumed its interval exactly as one that succeeded did, so a check that cannot succeed is
 * not due again until its next interval and never holds the Deployment awake in between.
 */
export async function maintenanceDue(env: ServerEnv, check: MaintenanceCheck, now: number): Promise<boolean> {
  const port = env.storeMaintenance;
  if (port === undefined || !port.support[check].supported) return false;
  const cadence = await cadenceOf(env, check);
  if (cadence.state !== 'on') return false;
  const latest = await latestOutcome(env, check);
  if (checkRunning(port, latest, check, now)) return false;
  const due = dueAt(cadence, latest, now);
  return due !== null && now >= due;
}

/** Whether any check is due, for the engine's depth assertion. */
export async function anyMaintenanceDue(env: ServerEnv, now: number): Promise<boolean> {
  if (env.storeMaintenance === undefined) return false;
  for (const check of MAINTENANCE_CHECKS) if (await maintenanceDue(env, check, now)) return true;
  return false;
}

/**
 * Asks the port for the check a claimed run holds and records what it answered, over that run's record alone. A
 * port failure is recorded under its named class, with its progress and whatever it had already found, so a check that
 * did not cover every table is never healthy. Nothing is recorded as healthy that the store did not answer.
 * Every finished run is reported as a `store_maintenance` event.
 */
async function finishRun(env: ServerEnv, port: StoreMaintenancePort, records: MaintenanceRecords, record: MaintenanceOutcome, clock: () => number): Promise<{ record: MaintenanceOutcome; recorded: boolean }> {
  let finished: MaintenanceOutcome;
  try {
    const result = await port.run(record.check,async (progress,found) => {
      const now = clock();
      const limit = port.exclusivity;
      const claimExpiresAt = limit.kind === 'platform-limit'
        ? now + (progress.totalStatements-progress.completedStatements
          + (progress.remainingBatches+(progress.completedStatements<progress.totalStatements?1:0)+1)*MAINTENANCE_PROGRESS_STATEMENTS
          + MAINTENANCE_COMPLETION_STATEMENTS)*limit.statementLimitMs
        : null;
      const next = { ...record, ...found, progress, claimExpiresAt };
      await records.progress(next, now);
      Object.assign(record,next);
    });
    const measurements = [...result.measurements, ...(await recordMeasurements(env, record.check))];
    const kept = boundFindings(result.findings);
    finished = {
      ...record, ...kept, findingsOmitted: kept.findingsOmitted + (result.findingsOmitted ?? 0), measurements, finishedAt: clock(),
      state: result.findings.length === 0 ? 'healthy' : 'findings',
    };
  } catch (err) {
    const interrupted = err instanceof IntegrityWalkInterrupted ? err : null;
    finished = {
      ...record, ...(interrupted?.found ?? { findings: [], findingsOmitted: 0 }), state: 'failed', finishedAt: clock(),
      errorClass: classify(interrupted?.cause ?? err, env.platform?.classifyError),
    };
  }
  const recorded = await records.finish(finished);
  emit({ kind: 'store_maintenance', check: finished.check, state: finished.state, error_class: finished.errorClass ?? 'none', recorded });
  return { record: maintenanceWordsCodes(finished), recorded };
}

/**
 * Runs one check: the clock's job and the owner's request both come here.
 *
 * A scheduled run is refused unless the check is configured and due; an owner's run skips the cadence but never
 * exclusivity. On a `serving-owner` target the in-flight mark is taken before the first await, so two callers in
 * the serving process cannot both pass it, and it is released only when the port's work has settled inside the
 * deferral that carries it, which reports a failure to record the outcome as a `store_maintenance_failed` event.
 *
 * The claim is written through `env.db`, under the authority that store carries; `records` is where the claimed run
 * writes from then on, the same store where none is named.
 */
export async function runMaintenance(
  env: ServerEnv, check: MaintenanceCheck, trigger: MaintenanceTrigger, now: number,
  options: { powerState?: PowerState; clock?: () => number; records?: MaintenanceRecords; runId?: string } = {},
): Promise<RunAnswer> {
  const port = env.storeMaintenance;
  if (port === undefined) return { outcome: 'refused', refusal: 'unsupported', reason: 'this server cannot run store checks' };
  const support = port.support[check];
  if (!support.supported) return { outcome: 'refused', refusal: 'unsupported', reason: support.reason };
  const exclusivity = port.exclusivity;
  const running = exclusivity.kind === 'serving-owner' ? inFlightOf(port) : null;
  if (running?.has(check)) return alreadyRunning(check);
  running?.add(check);
  let deferred = false;
  try {
    let notBefore: number | null = null;
    if (trigger === 'schedule') {
      const cadence = await cadenceOf(env, check);
      if (cadence.state !== 'on') {
        return { outcome: 'refused', refusal: 'not_configured', reason: cadence.state === 'off' ? `automatic ${check} is off` : `${cadence.leaf} is ${cadence.state === 'invalid' ? 'invalid' : 'not set'}` };
      }
      notBefore = now - cadence.intervalHours * HOUR_MS;
    }
    const clock = options.clock ?? (() => Date.now());
    const records = options.records ?? maintenanceRecords(env.db);
    const claimedAt = clock();
    const record: MaintenanceOutcome = {
      runId: options.runId ?? crypto.randomUUID(), check, trigger, state: 'running', startedAt: now,
      claimExpiresAt: exclusivity.kind === 'platform-limit'
        ? claimedAt + (exclusivity.statements[check] + RECORD_STATEMENTS[check] + CLAIM_STATEMENTS + MAINTENANCE_COMPLETION_STATEMENTS) * exclusivity.statementLimitMs
        : null,
      holder: exclusivity.kind === 'serving-owner' ? exclusivity.holder : null,
      finishedAt: null, errorClass: null, findings: [], findingsOmitted: 0, measurements: [], powerState: options.powerState ?? null,
    };
    if (!(await claimMaintenanceOutcome(env.db, record, { bounded: exclusivity.kind === 'platform-limit', claimedAt, notBefore }))) {
      const held = await latestOutcome(env, check);
      return exclusivity.kind === 'platform-limit' && checkRunning(port, held, check, claimedAt)
        ? alreadyRunning(check)
        : { outcome: 'refused', refusal: 'not_due', reason: `${check} is not due yet` };
    }
    if (running !== null) {
      env.afterResponse(() => finishRun(env, port, records, record, clock).then(
        () => undefined,
        (err: unknown) => { emit({ kind: 'store_maintenance_failed', check, error_class: classify(err, env.platform?.classifyError) }); },
      ).finally(() => { running.delete(check); }));
      deferred = true;
      return { outcome: 'started', record };
    }
    return { outcome: 'ran', ...(await finishRun(env, port, records, record, clock)) };
  } finally {
    if (!deferred) running?.delete(check);
  }
}

const alreadyRunning = (check: MaintenanceCheck): RunAnswer =>
  ({ outcome: 'refused', refusal: 'already_running', reason: `an ${check} run is already in progress` });

/** What an owner is told about one check. */
export interface MaintenanceCheckStatus {
  check: MaintenanceCheck;
  support: CheckSupport;
  cadence: Cadence;
  /** When the clock next runs it, or null when nothing is scheduled. */
  dueAt: number | null;
  running: boolean;
  latest: MaintenanceOutcome | null;
  /** What still stands: the last run that ended, or what earlier ones and one under way found and none has settled. */
  standing: MaintenanceOutcome | null;
}

/**
 * What the last run of a check that has ended says, or null. Only a run that reached its end settles what an earlier one
 * found, so a finding stands past a run that stopped. One the server stopped with ended without recording it: it did not
 * finish. The next run's claim keeps the same of both.
 */
function lastEnded(running: boolean, latest: MaintenanceOutcome | null): MaintenanceOutcome | null {
  if (latest === null || (latest.state !== 'running' && latest.state !== 'failed')) return latest;
  const { previous = null, ...run } = latest;
  if (previous !== null && previous.findings.length > 0) return maintenanceWordsCodes({ ...previous, findings: [...new Set([...previous.findings, ...run.findings])].slice(0, MAX_FINDINGS) });
  if (latest.state === 'failed') return run;
  if (running && run.findings.length > 0) return { ...run, state: 'findings' };
  if (running) return previous === null ? null : maintenanceWordsCodes(previous);
  return { ...run, state: 'failed', errorClass: 'interrupted', unfinished: 1 + (previous?.state === 'failed' ? previous.unfinished ?? 1 : 0) };
}

/** Every check's support, cadence and latest outcome, read fresh. */
export async function maintenanceStatus(env: ServerEnv, now: number): Promise<MaintenanceCheckStatus[]> {
  const port = env.storeMaintenance;
  return Promise.all(MAINTENANCE_CHECKS.map(async (check) => {
    const support: CheckSupport = port?.support[check] ?? { supported: false, reason: 'this server cannot run store checks' };
    const cadence = await cadenceOf(env, check);
    const latest = await latestOutcome(env, check);
    const running = port !== undefined && checkRunning(port, latest, check, now);
    return {
      check, support: support.supported ? support : { ...support, reasonCode: 'check_unsupported' }, cadence, latest, running,
      standing: lastEnded(running, latest),
      dueAt: support.supported ? dueAt(cadence, latest, now) : null,
    };
  }));
}

/** Stored outcomes and direct results carry codes beside store-provided text. */
function maintenanceWordsCodes(record: MaintenanceOutcome): MaintenanceOutcome {
  return {
    ...record,
    findingCodes: record.findings.map(() => 'store_problem'),
    measurements: record.measurements.map((measurement) => measurement.state === 'measured'
      ? measurement : { ...measurement, reasonCode: measurement.reasonCode === 'building' ? 'building' : 'measurement_unavailable' }),
  };
}
