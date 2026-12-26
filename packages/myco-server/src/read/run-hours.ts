import { recordedRunPayer } from './accounting.js';
import { recordedRunErrorCodes, visibleRunErrorCode } from '../core/reader-codes.js';
import { interruptedEndings } from '../db/runs/interruptions.js';
/**
 * The Runs page: when runs finished, per runner and hour, and what failed, grouped by cause, runner, agent and task
 * with each group's count in the window, in the window before it and per slice of the window; beside each runner's
 * runs, the hours it checked in, and the waits in the queue by the hours they began and ended, so a quiet spell can
 * say whether anything waited and who checked in. Every number is a sum of hourly counters or the queue's own counts;
 * nothing here reads a run.
 */
import type { RelationalStore } from '../core/adapters.js';
import type { AdmittedProjects } from './scope.js';
import { endedRuns, runHourWindow, type EndedRunCursor, type EndedRunFilters, type EndedRunPage, type RunHourRow, type RunOutcome } from '../db/runs/hour-reads.js';
import { HOUR_MS } from '../db/runs/run-hours.js';
import { readResult, type RunEnding } from '../db/runs/run-output.js';

/** The spans the page reads: a day by the hour, or a week by the day. */
export const RUN_WINDOWS = { day: { hours: 24, sliceHours: 1 }, week: { hours: 7 * 24, sliceHours: 24 } } as const;
export type RunWindow = keyof typeof RUN_WINDOWS;

const OUTCOME: Readonly<Record<RunEnding, RunOutcome>> = { produced: 'worked', unchanged: 'unchanged', failed: 'failed', failed_with_output: 'failed', interrupted: 'interrupted', cancelled: 'cancelled' };

/** The dimensions failures are grouped by. */
export const FAILURE_DIMENSIONS = ['cause', 'runner', 'agent', 'task'] as const;
type FailureDimension = typeof FAILURE_DIMENSIONS[number];
const KEY_OF: Readonly<Record<FailureDimension, (row: RunHourRow, includeSignIn: boolean) => string>> = {
  cause: (row, includeSignIn) => visibleRunErrorCode(row.error_code, includeSignIn) ?? '', runner: (row) => row.runner_id, agent: (row) => row.harness, task: (row) => row.task,
};

interface Counts { worked: number; unchanged: number; failed: number; interrupted?: number; cancelled?: number }
const empty = (): Counts => ({ worked: 0, unchanged: 0, failed: 0 });
/** '' in a counter row means the run recorded none; the page reads that as null. */
const named = (value: string): string | null => (value === '' ? null : value);

export interface RunHoursAnswer {
  window: { name: RunWindow; since: number; until: number; sliceMs: number };
  /** Whether every run that finished before the counts began is counted yet; until it is, earlier hours read low. */
  counted: boolean;
  totals: Counts & { waitedMs: number };
  /**
   * One lane per runner that finished a run or checked in (null for runs no runner ran): each hour that had a finished
   * run, and each hour the runner checked in, oldest first.
   */
  lanes: { runnerId: string | null; name: string | null; hours: (Counts & { hour: number })[]; checkins: number[] }[];
  /** The earliest hour check-ins and waits are recorded for; hours before it say nothing about either. Null when none is. */
  recordedSince: number | null;
  /**
   * Waits in the queue that ended in the window: one per stay of a run in the queue, by the hour it began and the hour it
   * ended, and whether a machine took the run (else it expired, was cancelled, skipped or deleted while waiting).
   */
  waits: { enteredHour: number; leftHour: number; taken: boolean; waits: number }[];
  /** Queued work still waiting now: per Project, since its earliest current wait began and how many wait. */
  stillWaiting: { since: number; runs: number }[];
  /** Per dimension, the groups that failed in this window or the one before it, most failures first. */
  failures: Record<FailureDimension, { key: string | null; name: string | null; runs: number; prior: number; slices: number[]; latestHour: number | null }[]>;
}

/** The current hour's window of `name`, ending after the hour `now` falls in. */
export function runWindow(name: RunWindow, now: number): { since: number; until: number } {
  const until = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
  return { since: until - RUN_WINDOWS[name].hours * HOUR_MS, until };
}

/** The window's counts; a failure's cause is the code its run's detail shows the same reader. */
export async function readRunHours(db: RelationalStore, admitted: AdmittedProjects, name: RunWindow, now: number, includeSignIn = false): Promise<RunHoursAnswer> {
  const { since, until } = runWindow(name, now);
  const span = until - since;
  const sliceMs = RUN_WINDOWS[name].sliceHours * HOUR_MS;
  const { rows, counted, runners, checkins, recordedSince, waits, waiting } = await runHourWindow(db, admitted, { since: since - span, until, checkinsSince: since });
  const totals = { ...empty(), waitedMs: 0 };
  const lanes = new Map<string, Map<number, Counts>>();
  const groups = Object.fromEntries(FAILURE_DIMENSIONS.map((d) => [d, new Map<string, { runs: number; prior: number; slices: number[]; latestHour: number | null }>()])) as Record<FailureDimension, Map<string, { runs: number; prior: number; slices: number[]; latestHour: number | null }>>;
  for (const row of rows) {
    const outcome = OUTCOME[readResult(row.result, row.error_code)];
    const current = row.hour >= since;
    if (current) {
      totals[outcome] = (totals[outcome] ?? 0) + row.runs;
      totals.waitedMs += row.wait_ms;
      const lane = lanes.get(row.runner_id) ?? new Map<number, Counts>();
      lanes.set(row.runner_id, lane);
      const hour = lane.get(row.hour) ?? empty();
      lane.set(row.hour, hour);
      hour[outcome] = (hour[outcome] ?? 0) + row.runs;
    }
    if (outcome !== 'failed') continue;
    for (const dimension of FAILURE_DIMENSIONS) {
      const key = KEY_OF[dimension](row, includeSignIn);
      const group = groups[dimension].get(key) ?? { runs: 0, prior: 0, slices: Array.from({ length: span / sliceMs }, () => 0), latestHour: null };
      groups[dimension].set(key, group);
      if (!current) { group.prior += row.runs; continue; }
      group.runs += row.runs;
      group.slices[Math.floor((row.hour - since) / sliceMs)]! += row.runs;
      group.latestHour = Math.max(group.latestHour ?? row.hour, row.hour);
    }
  }
  const checked = new Map<string, number[]>();
  for (const row of checkins) {
    const hours = checked.get(row.runner_id) ?? [];
    hours.push(row.hour);
    checked.set(row.runner_id, hours);
    if (!lanes.has(row.runner_id)) lanes.set(row.runner_id, new Map());
  }
  const nameOf = (dimension: FailureDimension, key: string) => dimension === 'runner' ? runners.get(key) ?? null : null;
  return {
    window: { name, since, until, sliceMs },
    counted,
    totals,
    lanes: [...lanes].map(([runnerId, hours]) => ({
      runnerId: named(runnerId), name: runners.get(runnerId) ?? null,
      hours: [...hours].map(([hour, counts]) => ({ hour, ...counts })).sort((a, b) => a.hour - b.hour),
      checkins: (checked.get(runnerId) ?? []).sort((a, b) => a - b),
    })).sort((a, b) => (a.name ?? '￿').localeCompare(b.name ?? '￿')),
    recordedSince,
    waits: waits.map((row) => ({ enteredHour: row.entered_hour, leftHour: row.left_hour, taken: row.taken === 1, waits: row.waits })),
    stillWaiting: waiting.map((row) => ({ since: row.since, runs: row.runs })),
    failures: Object.fromEntries(FAILURE_DIMENSIONS.map((dimension) => [dimension, [...groups[dimension]]
      .map(([key, group]) => ({ key: named(key), name: nameOf(dimension, key), ...group }))
      .sort((a, b) => b.runs - a.runs || b.prior - a.prior)])) as RunHoursAnswer['failures'],
  };
}

/** The most runs one page of finished runs lists, and the page it lists when none is asked for. */
export const FINISHED_RUNS_PAGE = 50;

/** One finished run as the page lists it, with the runner that ran it. */
export interface FinishedRun {
  payment?: NonNullable<ReturnType<typeof recordedRunPayer>>;
  fallbackQueued?: boolean;
  dryRun: boolean;
  projectId: string; projectName: string | null; runId: string; task: string | null; result: RunEnding; errorCode: string | null;
  harness: string | null; model: string | null; runner: { id: string; name: string | null } | null;
  queuedAt: number | null; startedAt: number | null; completedAt: number; interruptionMachine?: string | null;
}

/** A page of finished runs as a reader asks for it: its cause is a code as that reader is shown it, '' for runs that recorded none. */
export interface FinishedRunsPage extends Omit<EndedRunPage, 'filters'> { filters: Omit<EndedRunFilters, 'errorCodes'> & { cause?: string } }

/**
 * A page of the runs that finished in the window, newest first, and the cursor of the next page: the last run listed
 * when another match follows, else null.
 */
export async function readFinishedRuns(db: RelationalStore, admitted: AdmittedProjects, { filters: { cause, ...filters }, ...page }: FinishedRunsPage, includeSignIn = false): Promise<{ rows: FinishedRun[]; cursor: EndedRunCursor | null }> {
  const { rows, next } = await endedRuns(db, admitted, { ...page, filters: { ...filters, ...(cause === undefined ? {} : { errorCodes: recordedRunErrorCodes(cause, includeSignIn) }) } });
  const endings = await interruptedEndings(db, rows.map(row => ({ projectId: row.project_id, runId: row.id })));
  return {
    rows: rows.map((row): FinishedRun => {
      const ending = endings.find(end => end.projectId === row.project_id && end.runId === row.id);
      const payment = recordedRunPayer(includeSignIn, row);
      return {
        ...(payment === null ? {} : { payment }),
        ...(!includeSignIn || row.fallback_run_id === null ? {} : { fallbackQueued: true }),
        ...(ending === undefined ? {} : { interruptionMachine: ending.machine }),
        dryRun: Number(row.dry_run) === 1,
        projectId: row.project_id, projectName: row.project_name, runId: row.id, task: named(row.task), result: row.result, errorCode: visibleRunErrorCode(named(row.error_code), includeSignIn),
        harness: named(row.harness), model: row.model, runner: row.runner_id === '' ? null : { id: row.runner_id, name: row.runner_name },
        queuedAt: row.queued_at, startedAt: row.started_at, completedAt: Number(row.completed_at),
      };
    }),
    cursor: next,
  };
}
