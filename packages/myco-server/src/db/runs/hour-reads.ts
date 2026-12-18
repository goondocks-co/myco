/**
 * The Runs page's reads: the hourly counts over a window, and a page of the runs that finished in it across Projects,
 * newest end first, from the finished-run facts. Both read rows inside the window only, so their cost follows the
 * window, never the history a Deployment holds.
 */
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, ProjectFilter } from '../../read/scope.js';
import { read, readSet, type BindValue } from '../index.js';
import { admittedPageSql, bindNamed, namedStatement, seekBefore } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { runNotRetiring } from './evidence-schema.js';
import type { RunResult as OutputResult } from './run-output.js';
import { RUN_HOUR_PROJECTION, type FactFilter } from './run-hours.js';
import { contactHourReads } from '../runners/contact-hours.js';
import { waitHourReads } from './wait-hours.js';

export type RunResult = OutputResult | 'interrupted';

/** One hour's count for one Project-less combination of task, runner, agent, result and error code. */
export interface RunHourRow { hour: number; task: string; runner_id: string; harness: string; result: RunResult; error_code: string; runs: number; wait_ms: number }

const visible = (all: boolean, column: string) => all
  ? `?1 IS NOT NULL AND EXISTS(SELECT 1 FROM projects vp WHERE vp.project_id=${column} AND vp.archived_at IS NULL)`
  : `${column} IN (SELECT value FROM json_each(?1))`;
const setValue = (set: ProjectFilter) => set.all ? '' : JSON.stringify(set.projectIds);

const hours = [true, false].map((all) => read<[projects: string, since: number, until: number], RunHourRow>({ name: `runHours.window${all ? 'All' : 'Named'}`,
  sql: `SELECT hour,task,runner_id,harness,result,error_code,SUM(runs) AS runs,SUM(wait_ms) AS wait_ms FROM run_hour h
    WHERE hour>=?2 AND hour<?3 AND ${visible(all, 'h.project_id')} GROUP BY hour,task,runner_id,harness,result,error_code` }));
const ready = read<[], { done: number }>({ name: 'runHours.ready', sql: `SELECT done FROM projection_catchup WHERE projection='${RUN_HOUR_PROJECTION}'` });
const runnerNames = read<[ids: string], { id: string; name: string }>({ name: 'runHours.runnerNames', sql: 'SELECT id,name FROM runners WHERE id IN (SELECT value FROM json_each(?1))' });

/**
 * The hourly counts of the visible Projects in [since, until), whether every earlier run is counted yet, and the runners
 * they name; each runner's check-in hours from `checkinsSince`, the earliest hour check-ins are kept for, the waits in
 * the queue that ended from `checkinsSince` by the hours they began and ended, and the queued work still waiting.
 */
export async function runHourWindow(db: RelationalStore, set: ProjectFilter, { since, until, checkinsSince }: { since: number; until: number; checkinsSince: number }) {
  const projects = setValue(set);
  const [rows, phase, checkins, earliest, waits, waiting] = await readSet(db, hours[set.all ? 0 : 1]!.bind(projects, since, until), ready.bind(),
    ...contactHourReads(checkinsSince, until), ...waitHourReads(set, projects, checkinsSince, until));
  const ids = [...new Set([...rows.map((row) => row.runner_id), ...checkins.map((row) => row.runner_id)].filter((id) => id !== ''))];
  const [names] = ids.length === 0 ? [[]] : await readSet(db, runnerNames.bind(JSON.stringify(ids)));
  return {
    rows, counted: phase.length > 0 && phase.every((row) => row.done === 1), runners: new Map(names.map((row) => [row.id, row.name])),
    checkins, recordedSince: earliest[0]?.hour ?? null, waits, waiting,
  };
}

/** How a finished run reads on the Runs page: it changed something, changed nothing, or failed. */
export const RUN_OUTCOMES = ['worked', 'unchanged', 'failed', 'interrupted'] as const;
export type RunOutcome = typeof RUN_OUTCOMES[number];
/**
 * What narrows the page of finished runs: an absent filter keeps every run; '' keeps the runs that recorded none
 * (no task, runner, agent or error code); any other value keeps the runs that recorded it.
 */
export interface EndedRunFilters { task?: string; runnerId?: string; harness?: string; errorCode?: string; outcome?: RunOutcome }
export interface EndedRunCursor { completedAt: number; projectId: string; runId: string }
export interface EndedRunRow {
  dry_run: number;
  runner_payer: string | null; runner_fallback_reason: string | null; runner_secret_slot: string | null; fallback_run_id: string | null;
  project_id: string; project_name: string | null; id: string; task: string; result: RunResult; error_code: string;
  harness: string; model: string | null; runner_id: string; runner_name: string | null; queued_at: number | null; started_at: number | null; completed_at: number;
}

/** Each filter's field, in the order a page leads by the first one given. */
const FILTER_FIELDS: ReadonlyArray<[keyof EndedRunFilters, FactFilter]> = [['errorCode', 'error_code'], ['runnerId', 'runner_id'], ['harness', 'harness'], ['task', 'task'], ['outcome', 'outcome']];
/**
 * Each admitted Project's next finished runs inside the window, along its own index led by the first filter given (or
 * by the Project alone), with every filter, the run's row and its standing inside the seek, so a seek's candidates are
 * all matches; merged newest end first by the end, the Project and the run, with each final run's names.
 */
const endedSql = (lead: FactFilter | null, keyed: boolean) => {
  const conditions = ['f.project_id=v.project_id', 'f.at>={since}', 'f.at<{until}',
    ...FILTER_FIELDS.map(([field, column]) => column === lead ? `f.${column}={${field}}` : `({${field}} IS NULL OR f.${column}={${field}})`),
    'EXISTS(SELECT 1 FROM agent_runs r WHERE r.project_id=f.project_id AND r.id=f.run_id)', runNotRetiring('f.project_id', 'f.run_id')];
  if (keyed) conditions.push(seekBefore('f.at', '{at}', '{afterProject}'),
    '(f.at<{at} OR (f.at={at} AND (v.project_id<{afterProject} OR (v.project_id={afterProject} AND f.run_id<{afterId}))))');
  return admittedPageSql({
    v: { every: '{every}', named: '{named}', archived: false },
    keys: [['f.at', 'k_at'], ['f.run_id', 'k_id']],
    seek: `FROM run_finished f INDEXED BY idx_run_finished_project${lead === null ? '' : `_${lead}`} WHERE ${conditions.join(' AND ')}`,
    within: 'f.at DESC,f.run_id DESC',
    order: 'k_at DESC,k_project DESC,k_id DESC',
    take: '{take}',
    select: `SELECT c.project_id,c.run_id AS id,c.task,c.result,c.error_code,c.harness,c.runner_id,c.at AS completed_at,r.dry_run,r.model,r.queued_at,r.started_at,
      r.runner_payer,r.runner_fallback_reason,r.runner_secret_slot,CASE WHEN json_valid(r.run_context) THEN json_extract(r.run_context,'$.fallbackRunId') END AS fallback_run_id,
      (SELECT p.name FROM projects p WHERE p.project_id=c.project_id) AS project_name,(SELECT n.name FROM runners n WHERE n.id=c.runner_id) AS runner_name
    FROM top CROSS JOIN run_finished c ON c.project_id=top.k_project AND c.run_id=top.k_id CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id`,
  });
};
const LEADS: readonly (FactFilter | null)[] = [...FILTER_FIELDS.map(([, column]) => column), null];
const leadName = (lead: FactFilter | null) => (lead ?? 'project').split('_').map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join('');
const endedPages = new Map(LEADS.map((lead) => [lead, [false, true].map((keyed) =>
  namedStatement<EndedRunRow>(`runHours.endedBy${leadName(lead)}${keyed ? 'After' : ''}`, endedSql(lead, keyed)))] as const));

/** One page of finished runs: the window [since, until), the filters, how many rows, and the run the page continues after. */
export interface EndedRunPage { since: number; until: number; filters: EndedRunFilters; limit: number; cursor?: EndedRunCursor }

/**
 * Up to `limit` runs of the admitted Projects that finished in the window, newest end first, after `cursor` where one
 * is given, and where the next page starts: after the last row listed when another match follows, else null. Each
 * Project seeks by the first filter given, else by its own ends, and the other filters narrow inside that seek.
 */
export async function endedRuns(db: RelationalStore, admitted: AdmittedProjects, { since, until, filters, limit, cursor }: EndedRunPage): Promise<{ rows: EndedRunRow[]; next: EndedRunCursor | null }> {
  const first = FILTER_FIELDS.find(([field]) => filters[field] !== undefined);
  const page = endedPages.get(first?.[1] ?? null)![Number(cursor !== undefined)]!;
  const values: Record<string, BindValue> = { ...admittedProjectsBinds(admitted), since, until, take: limit + 1,
    ...Object.fromEntries(FILTER_FIELDS.map(([field]) => [field, filters[field] ?? null])),
    at: cursor?.completedAt ?? null, afterProject: cursor?.projectId ?? null, afterId: cursor?.runId ?? null };
  const [found] = await readSet(db, bindNamed(page, values));
  const rows = found.slice(0, limit);
  const last = rows.at(-1);
  return { rows, next: found.length > limit && last !== undefined ? { completedAt: Number(last.completed_at), projectId: last.project_id, runId: last.id } : null };
}
