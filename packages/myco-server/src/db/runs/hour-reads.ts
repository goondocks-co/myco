/**
 * The Runs page's reads: the hourly counts over a window, and a page of the runs that finished in it across Projects,
 * newest end first, from the finished-run facts. Both read rows inside the window only, so their cost follows the
 * window, never the history a Deployment holds.
 */
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { read, readSet, type BindValue } from '../index.js';
import { admittedPageSql, admittedStatement, bindAdmitted, seekBefore } from '../auth/admitted-page.js';
import { slottedRead } from '../slotted-read.js';
import { runNotRetiring } from './evidence-schema.js';
import { RUN_CANCELLED } from '@goondocks/myco-shared/run-control';
import { readResult, type RunResult as OutputResult, type StoredRunResult } from './run-output.js';
import { FACT_FILTERS, RUN_HOUR_PROJECTION, type FactFilter } from './run-hours.js';
import { contactHourReads } from '../runners/contact-hours.js';
import { waitHourReads } from './wait-hours.js';

export type RunResult = OutputResult | 'interrupted';

/** One hour's count for one Project-less combination of task, runner, agent, result and error code. */
export interface RunHourRow { hour: number; task: string; runner_id: string; harness: string; result: StoredRunResult | 'interrupted'; error_code: string; runs: number; wait_ms: number }

const HOUR_KEY = 'h.hour,h.task,h.runner_id,h.harness,h.result,h.error_code';
/** The admitted Projects' own hours in the window, summed by every dimension and listed in that order. */
const hours = admittedStatement<RunHourRow>('runHours.window', `SELECT ${HOUR_KEY},SUM(h.runs) AS runs,SUM(h.wait_ms) AS wait_ms
  FROM v CROSS JOIN run_hour h INDEXED BY idx_run_hour_project ON h.project_id=v.project_id AND h.hour>={since} AND h.hour<{until}
  GROUP BY ${HOUR_KEY} ORDER BY ${HOUR_KEY}`);
const ready = read<[], { done: number }>({ name: 'runHours.ready', sql: `SELECT done FROM projection_catchup WHERE projection='${RUN_HOUR_PROJECTION}'` });
const runnerNames = read<[ids: string], { id: string; name: string }>({ name: 'runHours.runnerNames', sql: 'SELECT id,name FROM runners WHERE id IN (SELECT value FROM json_each(?1))' });

/**
 * The hourly counts of the admitted Projects in [since, until), whether every earlier run is counted yet, and the runners
 * they name; each runner's check-in hours from `checkinsSince`, the earliest hour check-ins are kept for, the waits in
 * the queue that ended from `checkinsSince` by the hours they began and ended, and the queued work still waiting.
 */
export async function runHourWindow(db: RelationalStore, admitted: AdmittedProjects, { since, until, checkinsSince }: { since: number; until: number; checkinsSince: number }) {
  const [rows, phase, checkins, earliest, waits, waiting] = await readSet(db, bindAdmitted(hours, admitted, { since, until }), ready.bind(),
    ...contactHourReads(checkinsSince, until), ...waitHourReads(admitted, checkinsSince, until));
  const ids = [...new Set([...rows.map((row) => row.runner_id), ...checkins.map((row) => row.runner_id)].filter((id) => id !== ''))];
  const [names] = ids.length === 0 ? [[]] : await readSet(db, runnerNames.bind(JSON.stringify(ids)));
  return {
    rows, counted: phase.length > 0 && phase.every((row) => row.done === 1), runners: new Map(names.map((row) => [row.id, row.name])),
    checkins, recordedSince: earliest[0]?.hour ?? null, waits, waiting,
  };
}

/** How a finished run reads on the Runs page: it changed something, changed nothing, failed, was interrupted, or was cancelled by a member. */
export const RUN_OUTCOMES = ['worked', 'unchanged', 'failed', 'interrupted', 'cancelled'] as const;
export type RunOutcome = typeof RUN_OUTCOMES[number];
/**
 * What narrows the page of finished runs: an absent filter keeps every run; '' keeps the runs that recorded none
 * (no task, runner, agent or error code); any other value keeps the runs that recorded it. `errorCodes` keeps the runs that
 * recorded any one of them, and no run when it names none.
 */
export interface EndedRunFilters { task?: string; runnerId?: string; harness?: string; errorCodes?: readonly string[]; outcome?: RunOutcome }
export interface EndedRunCursor { completedAt: number; projectId: string; runId: string }
export interface EndedRunRow {
  dry_run: number;
  runner_payer: string | null; runner_fallback_reason: string | null; runner_secret_slot: string | null; login_name: string | null; login_pays: string | null; fallback_run_id: string | null;
  project_id: string; project_name: string | null; id: string; task: string; result: RunResult; error_code: string;
  harness: string; model: string | null; runner_id: string; runner_name: string | null; queued_at: number | null; started_at: number | null; completed_at: number;
}

/** The page leads with the first supplied field in fact index order. */
const FILTER_KEYS = {
  error_code: 'errorCodes', runner_id: 'runnerId', harness: 'harness', task: 'task', outcome: 'outcome',
} as const satisfies Record<FactFilter, keyof EndedRunFilters>;
const FILTER_FIELDS = FACT_FILTERS.map(column => [FILTER_KEYS[column], column] as const);

/** Each secondary filter can eliminate a Project with one seek before the lead scans its window. */
const present = (lead: FactFilter, keyed: boolean) => FILTER_FIELDS.filter(([, column]) => column !== lead).map(([field, column]) =>
  `({${field}} IS NULL OR EXISTS (SELECT 1 FROM run_finished probe INDEXED BY idx_run_finished_project_${column}
    WHERE probe.project_id=v.project_id AND probe.${column}={${field}} AND probe.at>={since} AND probe.at${keyed ? '<={at}' : '<{until}'}))`).join(' AND ');

/**
 * Each admitted Project's next finished runs inside the window, along its own index led by the first filter given (or
 * by the Project alone), with every filter, the run's row and its standing inside the seek, so a seek's candidates are
 * all matches; merged newest end first by the end, the Project and the run, with each final run's names.
 */
const endedSql = (lead: FactFilter | null, keyed: boolean) => {
  const conditions = ['f.project_id=v.project_id', 'f.at>={since}',
    ...FILTER_FIELDS.map(([field, column]) => column === lead ? `f.${column}={${field}}` : `({${field}} IS NULL OR f.${column}={${field}})`),
    `({cancelled} IS NULL OR (f.error_code='${RUN_CANCELLED}')={cancelled})`,
    'EXISTS(SELECT 1 FROM agent_runs r WHERE r.project_id=f.project_id AND r.id=f.run_id)', runNotRetiring('f.project_id', 'f.run_id')];
  const initial = ['f.at<{until}'];
  if (keyed) initial.push(seekBefore('f.at', '{at}', '{afterProject}'),
    '(f.at<{at} OR (f.at={at} AND (v.project_id<{afterProject} OR (v.project_id={afterProject} AND f.run_id<{afterId}))))');
  return admittedPageSql({
    archived: false,
    keys: [['f.at', 'k_at'], ['f.run_id', 'k_id']],
    source: `run_finished f INDEXED BY idx_run_finished_project${lead === null ? '' : `_${lead}`} WHERE ${conditions.join(' AND ')}`,
    initial,
    eligible: lead === null ? undefined : present(lead, keyed),
    range: 'descending',
    order: 'k_at DESC,k_project DESC,k_id DESC',
    take: '{take}',
    select: `SELECT c.project_id,c.run_id AS id,c.task,c.result,c.error_code,c.harness,c.runner_id,c.at AS completed_at,r.dry_run,r.model,r.queued_at,r.started_at,
      r.runner_payer,r.runner_fallback_reason,r.runner_secret_slot,r.login_name,r.login_pays,CASE WHEN json_valid(r.run_context) THEN json_extract(r.run_context,'$.fallbackRunId') END AS fallback_run_id,
      (SELECT p.name FROM projects p WHERE p.project_id=c.project_id) AS project_name,(SELECT n.name FROM runners n WHERE n.id=c.runner_id) AS runner_name
    FROM top CROSS JOIN run_finished c ON c.project_id=top.k_project AND c.run_id=top.k_id CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id`,
  });
};
const LEADS: readonly (FactFilter | null)[] = [...FACT_FILTERS, null];
const leadName = (lead: FactFilter | null) => (lead ?? 'project').split('_').map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join('');
const endedPages = new Map(LEADS.map((lead) => [lead, [false, true].map((keyed) =>
  slottedRead<EndedRunRow>(`runHours.endedBy${leadName(lead)}${keyed ? 'After' : ''}`, endedSql(lead, keyed)))] as const));

/** One page of finished runs: the window [since, until), the filters, how many rows, and the run the page continues after. */
export interface EndedRunPage { since: number; until: number; filters: EndedRunFilters; limit: number; cursor?: EndedRunCursor }

const descending = <Value extends string | number>(a: Value, b: Value) => (a < b ? 1 : a > b ? -1 : 0);
/** The order `endedSql` lists runs in. */
const newestEndFirst = (a: EndedRunRow, b: EndedRunRow) =>
  descending(Number(a.completed_at), Number(b.completed_at)) || descending(a.project_id, b.project_id) || descending(a.id, b.id);

/**
 * Up to `limit` runs of the admitted Projects that finished in the window, newest end first, after `cursor` where one
 * is given, and where the next page starts: after the last row listed when another match follows, else null. Each
 * Project seeks by the first filter given, else by its own ends, and the other filters narrow inside that seek. Each
 * error code is its own seek, and their pages merge in the list's order. A cancelled run is counted as failed under its own
 * code, so the outcomes 'failed' and 'cancelled' split on that code.
 */
export async function endedRuns(db: RelationalStore, admitted: AdmittedProjects, { since, until, filters: asked, limit, cursor }: EndedRunPage): Promise<{ rows: EndedRunRow[]; next: EndedRunCursor | null }> {
  const cancelled = asked.outcome === 'cancelled' ? 1 : asked.outcome === 'failed' ? 0 : null;
  const filters: EndedRunFilters = cancelled === 1 ? { ...asked, outcome: 'failed', errorCodes: asked.errorCodes ?? [RUN_CANCELLED] } : asked;
  if (filters.errorCodes?.length === 0) return { rows: [], next: null };
  const first = FILTER_FIELDS.find(([field]) => filters[field] !== undefined);
  const page = endedPages.get(first?.[1] ?? null)![Number(cursor !== undefined)]!;
  const values: Record<string, BindValue> = { since, until, take: limit + 1, cancelled,
    ...Object.fromEntries(FILTER_FIELDS.map(([field]) => [field, field === 'errorCodes' ? null : filters[field] ?? null])),
    at: cursor?.completedAt ?? null, afterProject: cursor?.projectId ?? null, afterId: cursor?.runId ?? null };
  const pages = await readSet(db, ...(filters.errorCodes ?? [null]).map((errorCodes) => bindAdmitted(page, admitted, { ...values, errorCodes })));
  const found = pages.length === 1 ? pages[0]! : pages.flat().sort(newestEndFirst);
  const rows = found.slice(0, limit).map((row) => ({ ...row, result: readResult(row.result, row.error_code) }));
  const last = rows.at(-1);
  return { rows, next: found.length > limit && last !== undefined ? { completedAt: Number(last.completed_at), projectId: last.project_id, runId: last.id } : null };
}
