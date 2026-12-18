import { FINISHED_SQL, LIVE_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { subjectCompletionAt } from './interruptions.js';
/**
 * Run history reads: Work summaries over supported UTC windows from the maintained rollups, keyset run timelines, the
 * run list and one run's row, and the failure and hold reads attention takes.
 *
 * Window totals read maintained rollups. Map skips are classified by the stored run reason within the indexed
 * window. A range that is not a supported UTC window has no totals; it reads the paged timeline only.
 */
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { INPUT_UNCHANGED } from '../schedule-entry.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, ProjectKey, ProjectFilter } from '../../read/scope.js';
import { admittedPageSql, bindNamed, namedStatement, seekBefore } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { EMBEDDING_TASK } from '../../core/embedding/task.js';
import { producedSql, ROUTINE_WORK_TASKS, runResultSql, WORK_TASKS } from './run-output.js';
import { costProvenanceValue } from '../run-accounting.js';
import { requestedProfileValue } from '../run-profile.js';
import { contextValue, DISPATCH_ACTOR_SQL, ENDED_NOTE_KEY, FAILURE_REASON_KEY, HARNESS_STOP_KEY, REPOSITORY_FAILURE_CODE_KEY, REPOSITORY_FAILURE_SUMMARY_KEY } from '../run-context.js';
import { read, readSet, type BindValue } from '../index.js';
import { RUN_ADMISSION_READY_SQL } from './live.js';
import { WORK_HISTORY_READY_SQL, WORK_WINDOW_SPANS } from './history-schema.js';
import { failureHandedOn, failureThreshold, unresolvedFailure } from './outcomes.js';
import { runNotRetiring } from './evidence-schema.js';

/** A window read by supported UTC days, its end excluded. */
export interface UtcWindow { since: number; until: number; firstDay: number; lastDay: number; spanDays: number }
export const DAY_MS = 86_400_000;

/** The window as supported UTC days, or null for a range the rollups do not answer. */
export function supportedUtcWindow(since: number, until: number): UtcWindow | null {
  if (since % DAY_MS !== 0 || until % DAY_MS !== 0) return null;
  const spanDays = (until - since) / DAY_MS;
  if (!(WORK_WINDOW_SPANS as readonly number[]).includes(spanDays)) return null;
  return { since, until, firstDay: since / DAY_MS, lastDay: until / DAY_MS - 1, spanDays };
}

type Row = Record<string, unknown>;
const TASKS_JSON = JSON.stringify(WORK_TASKS);
const setIn = (all: boolean, column: string) => all
  ? `${column} IN (SELECT project_id FROM projects WHERE archived_at IS NULL AND ?1 IS NOT NULL)`
  : `${column} IN (SELECT value FROM json_each(?1))`;
const setValue = (set: ProjectFilter) => set.all ? '' : JSON.stringify(set.projectIds);
const bySet = <T>(build: (all: boolean, tag: string) => T): [T, T] => [build(true, 'All'), build(false, 'Named')];
const forSet = <T>(pair: [T, T], set: ProjectFilter): T => pair[set.all ? 0 : 1];

const readiness = read<[], { history: number; admission: number }>({ name: 'runs.workReadiness', sql: `SELECT ${WORK_HISTORY_READY_SQL} AS history,${RUN_ADMISSION_READY_SQL} AS admission` });
/** Whether the rollups cover history yet: a timeline read answers `building` until they do, never a partial page. */
export async function workHistoryReady(db: RelationalStore): Promise<boolean> {
  const [rows] = await readSet(db, readiness.bind());
  return rows[0]?.history === 1;
}

const daily = bySet((all, tag) => read<[projects: string, firstDay: number, lastDay: number], Row>({ name: `runs.workDaily${tag}`, sql: `SELECT d.project_id,d.task,d.status,SUM(d.runs) AS runs,SUM(d.tokens) AS tokens,
    SUM(d.cost)+SUM(d.cost_carry) AS cost,SUM(d.no_cost) AS no_cost,SUM(d.produced) AS produced,SUM(d.spores) AS spores,
    CASE WHEN d.task='${MAP_TASK}' AND d.status='${runStatus.key.skipped}' THEN (
      SELECT COUNT(*) FROM work_run_contribution c INDEXED BY idx_work_run_latest
      CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE c.project_id=d.project_id AND c.task=d.task AND c.status='${runStatus.key.skipped}'
        AND c.at>=?2*${DAY_MS} AND c.at<(?3+1)*${DAY_MS} AND r.status='${runStatus.key.skipped}'
        AND CASE WHEN json_valid(r.run_context) THEN json_extract(r.run_context,'$.reason') END='${INPUT_UNCHANGED}'
    ) ELSE 0 END AS carried_runs,
    MIN(d.tokens_low) AS tokens_low,MAX(d.tokens_high) AS tokens_high,MIN(d.cost_low) AS cost_low,MAX(d.cost_high) AS cost_high,MIN(d.duration_low) AS duration_low,MAX(d.duration_high) AS duration_high
  FROM work_daily d WHERE ${setIn(all, 'd.project_id')} AND d.day BETWEEN ?2 AND ?3 GROUP BY d.project_id,d.task,d.status` }));
const sessions = bySet((all, tag) => read<[string, number, number, string], Row>({ name: `runs.workSessions${tag}`, sql: `SELECT w.project_id,w.task,w.sessions FROM work_window_totals w
  WHERE ${setIn(all, 'w.project_id')} AND w.span_days=?2 AND w.end_day=?3 AND w.task IN (SELECT value FROM json_each(?4))` }));
const heads = bySet((all, tag) => read<[string, number, number, number, number], Row>({ name: `runs.workHeads${tag}`, sql: `SELECT h.*,
    CASE WHEN h.failed_run IS NULL THEN 0 ELSE EXISTS(SELECT 1 FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE c.project_id=h.project_id AND c.task=h.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>=MAX(?4,h.threshold) AND c.at<?5 AND ${unresolvedFailure('r', 'h.threshold')}) END AS unresolved FROM (
    SELECT p.project_id,p.task,${failureThreshold('p.project_id', 'p.task')} AS threshold,
      (SELECT MAX(c.at) FROM work_run_contribution c INDEXED BY idx_work_run_latest WHERE c.project_id=p.project_id AND c.task=p.task AND c.at>=?4 AND c.at<?5) AS latest_at,
      (SELECT c.run_id FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
        WHERE c.project_id=p.project_id AND c.task=p.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>=?4 AND c.at<?5
          AND NOT (${failureHandedOn('r')}) ORDER BY c.at DESC,c.run_id DESC LIMIT 1) AS failed_run,
      (SELECT MAX(c.at) FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
        WHERE c.project_id=p.project_id AND c.task=p.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>=?4 AND c.at<?5
          AND NOT (${failureHandedOn('r')})) AS failed_at,
      (SELECT COUNT(*) FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
        WHERE c.project_id=p.project_id AND c.task=p.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>=?4 AND c.at<?5
          AND ${failureHandedOn('r')}) AS handed_on
    FROM (SELECT DISTINCT project_id,task FROM work_daily d WHERE ${setIn(all, 'd.project_id')} AND d.day BETWEEN ?2 AND ?3) p) h` }));
const queued = bySet((all, tag) => read<[string, string], Row>({ name: `runs.workQueued${tag}`, sql: `SELECT t.project_id,t.task,t.queued_count AS runs,
    (SELECT MAX(d.queued_at) FROM task_due d WHERE d.project_id=t.project_id AND d.task=t.task AND d.origin=t.origin) AS latest
  FROM task_runtime t WHERE ${setIn(all, 't.project_id')} AND t.task IN (SELECT value FROM json_each(?2)) AND t.queued_count>0` }));
const running = bySet((all, tag) => read<[string, string], Row>({ name: `runs.workRunning${tag}`, sql: `SELECT r.project_id,r.task,r.status,COUNT(*) AS runs,MAX(COALESCE(r.queued_at,r.started_at)) AS latest
  FROM agent_runs r INDEXED BY idx_agent_runs_claimable WHERE r.${LIVE_RUN_STATUSES} AND r.task IN (SELECT value FROM json_each(?2)) AND ${setIn(all, 'r.project_id')}
  GROUP BY r.project_id,r.task,r.status` }));

/** Full-window counts by Project, task and status from the rollups, read in one snapshot; `liveNow` adds running and queued work. */
export async function workSummary(db: RelationalStore, set: ProjectFilter, window: UtcWindow, liveNow: boolean) {
  const arg = setValue(set);
  const [ready, dailyRows, sessionRows, headRows, queuedRows, runningRows] = await readSet(db,
    readiness.bind(),
    forSet(daily, set).bind(arg, window.firstDay, window.lastDay),
    forSet(sessions, set).bind(arg, window.spanDays, window.lastDay, TASKS_JSON),
    forSet(heads, set).bind(arg, window.firstDay, window.lastDay, window.since, window.until),
    forSet(queued, set).bind(arg, TASKS_JSON),
    forSet(running, set).bind(arg, TASKS_JSON));
  return { ready: { history: ready[0]?.history === 1, admission: ready[0]?.admission === 1 }, daily: dailyRows, sessions: sessionRows, heads: headRows, queued: liveNow ? queuedRows : [], running: liveNow ? runningRows : [] };
}

const SCOPE_PAGE = 201;
const timelineRow = `c.project_id,c.run_id AS id,c.task,c.status,c.at,c.tokens AS tokens_used,c.cost AS cost_usd,c.produced,c.spores,c.sessions AS spore_sessions,c.title_session AS titled_session,
  r.dry_run,r.queued_at,r.started_at,r.completed_at,${requestedProfileValue('r.')} AS requested_profile,r.harness,r.model,r.provider,r.usage_data,r.runner_payer,r.runner_fallback_reason,r.runner_secret_slot,${costProvenanceValue('r.')} AS cost_provenance,
  CASE WHEN c.status='${runStatus.key.failed}' THEN r.error END AS error, ${contextValue('fallbackRunId')} AS fallback_run_id,CASE WHEN c.status='${runStatus.key.failed}' THEN r.error_code END AS error_code,
  CASE WHEN c.status='${runStatus.key.failed}' THEN ${contextValue(FAILURE_REASON_KEY)} END AS error_reason,
  CASE WHEN c.status='${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_CODE_KEY)} END AS repository_failure_code,
  CASE WHEN c.status='${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_SUMMARY_KEY)} END AS repository_failure_summary`;
const routineTasks = ROUTINE_WORK_TASKS.map(task => `'${task}'`).join(',');
/**
 * Each admitted Project's next listed contributions along its own timeline index, each with its run, merged newest
 * first by the instant, the Project and the run: one statement for one Project and for every Project.
 */
const timeline = (keyed: boolean) => {
  const conditions = ['c.project_id=v.project_id', 'c.listed=1', 'c.at>={since}', 'c.at<{until}',
    `({routine}=1 OR c.status='${runStatus.key.failed}' OR c.task NOT IN (${routineTasks}))`];
  if (keyed) conditions.push(seekBefore('c.at', '{at}', '{afterProject}'),
    '(c.at<{at} OR (c.at={at} AND (v.project_id<{afterProject} OR (v.project_id={afterProject} AND c.run_id<{afterId}))))');
  return namedStatement(`runs.workTimeline${Number(keyed)}`, admittedPageSql({
    v: { every: '{every}', named: '{named}', archived: false },
    keys: [['c.at', 'k_at'], ['c.run_id', 'k_id']],
    seek: `FROM work_run_contribution c INDEXED BY idx_work_timeline_project CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE ${conditions.join(' AND ')}`,
    within: 'c.at DESC,c.run_id DESC',
    order: 'k_at DESC,k_project DESC,k_id DESC',
    take: String(SCOPE_PAGE),
    select: `SELECT ${timelineRow} FROM top CROSS JOIN work_run_contribution c ON c.project_id=top.k_project AND c.run_id=top.k_id
      CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id`,
  }));
};
const timelines = [timeline(false), timeline(true)];
export interface TimelineCursor { at: number; projectId: string; id: string }
export const WORK_TIMELINE_PAGE = SCOPE_PAGE - 1;

/** One keyset page of the runs that published output or failed, newest first. Bounded by the page however wide the range. */
export async function workTimeline(db: RelationalStore, admitted: AdmittedProjects, since: number, until: number, cursor: TimelineCursor | undefined, includeRoutine: boolean): Promise<{ rows: Row[]; hasMore: boolean }> {
  const values: Record<string, BindValue> = { ...admittedProjectsBinds(admitted), since, until, routine: includeRoutine ? 1 : 0,
    at: cursor?.at ?? null, afterProject: cursor?.projectId ?? null, afterId: cursor?.id ?? null };
  const [rows] = await readSet(db, bindNamed(timelines[Number(cursor !== undefined)]!, values));
  return { rows: rows.slice(0, WORK_TIMELINE_PAGE), hasMore: rows.length > WORK_TIMELINE_PAGE };
}

const maps = bySet((all, tag) => read<[string], Row>({ name: `runs.workMaps${tag}`, sql: `SELECT m.project_id,m.repository_branch,m.repository_commit,m.generated_at,m.source_run_id,
    EXISTS(SELECT 1 FROM agent_runs source WHERE source.project_id=m.project_id AND source.id=m.source_run_id
      AND json_extract(source.run_context,'$.repository.commit') IS NOT NULL
      AND json_extract(source.run_context,'$.repository.commit')<>m.repository_commit) AS carried_forward
  FROM canopy_maps m WHERE ${setIn(all, 'm.project_id')}` }));
export async function currentMaps(db: RelationalStore, set: ProjectFilter): Promise<Row[]> {
  const [rows] = await readSet(db, forSet(maps, set).bind(setValue(set)));
  return rows;
}

const failedAfter = (bound: string) => `FROM agent_runs r WHERE r.project_id=u.project_id AND r.task=?2 AND r.status='${runStatus.key.failed}' AND r.started_at>${bound}`;
const upkeep = bySet((all, tag) => read<[string, string, number, number], Row>({ name: `runs.workUpkeep${tag}`, sql: `SELECT u.project_id,u.last_success,u.failed_in_window,
    (SELECT COUNT(*) ${failedAfter('COALESCE(u.last_success,-1)')}) AS unrecovered,
    (SELECT MIN(r.started_at) ${failedAfter('COALESCE(u.last_success,-1)')}) AS unrecovered_since,
    (SELECT json_object('projectId',r.project_id,'runId',r.id,'at',COALESCE(r.completed_at,r.started_at),'code',r.error_code,'error',r.error) ${failedAfter('COALESCE(u.last_success,-1)')} ORDER BY COALESCE(r.completed_at,r.started_at) DESC,r.id DESC LIMIT 1) AS latest_failure
  FROM (SELECT p.project_id,
      (SELECT MAX(r.started_at) FROM agent_runs r WHERE r.project_id=p.project_id AND r.task=?2 AND r.status='${runStatus.key.completed}') AS last_success,
      (SELECT COUNT(*) FROM agent_runs r WHERE r.project_id=p.project_id AND r.task=?2 AND r.status='${runStatus.key.failed}' AND r.started_at>=?3 AND r.started_at<?4) AS failed_in_window
    FROM projects p WHERE ${setIn(all, 'p.project_id')}) u` }));
export async function upkeepRows(db: RelationalStore, set: ProjectFilter, since: number, until: number): Promise<Row[]> {
  const [rows] = await readSet(db, forSet(upkeep, set).bind(setValue(set), EMBEDDING_TASK, since, until));
  return rows;
}

const FAILING_AT = 'COALESCE(r.started_at,r.queued_at,r.completed_at)';
const VISIBLE = `r.project_id IN (SELECT project_id FROM projects WHERE archived_at IS NULL)`;
/**
 * The failed runs whose failing instant is at or after ?2 for each Project and task `keys` names: started runs by their
 * start through the task index, and runs that failed before starting by their queue or completion instant through the
 * unstarted-failure index. `keys` joins ahead of the runs, so both seek an equal Project and task under any statistics.
 */
const failedSince = (a: string, keys: { from: string; where: string }): string => [
  ['idx_agent_runs_task', `${a}.started_at>=?2`],
  ['idx_agent_runs_failed_unstarted', `${a}.started_at IS NULL AND COALESCE(${a}.queued_at,${a}.completed_at)>=?2`],
].map(([index, since]) =>
  `SELECT ${a}.project_id,${a}.id,${a}.task,${a}.dry_run,${a}.started_at,${a}.queued_at,${a}.completed_at,${a}.subject,${a}.error_code FROM ${keys.from} agent_runs ${a} INDEXED BY ${index}
    WHERE ${keys.where} AND ${a}.status='${runStatus.key.failed}' AND NOT (${failureHandedOn(a)}) AND ${since}`).join(' UNION ALL ');
/** Every task ?1 names in each Project that accepts capture. */
const VISIBLE_TASKS = { from: 'projects p CROSS JOIN (SELECT DISTINCT value FROM json_each(?1)) t CROSS JOIN', where: 'p.archived_at IS NULL AND r.project_id=p.project_id AND r.task=t.value' };
/**
 * A failed outcome is a failure since the lookback that produced nothing, after the task's last completed run there.
 * The latest such failure is also the latest failure that produced nothing at all, since any later one is in the window.
 */
const unresolvedOutcome = (row: string): string => `COALESCE(${row}.started_at,${row}.queued_at,${row}.completed_at)>CASE WHEN ${row}.error_code='run_interrupted_repeated' THEN ${subjectCompletionAt(row)} ELSE ${failureThreshold(`${row}.project_id`, `${row}.task`)} END`;
const failing = read<[string, number], Row>({ name: 'runs.failingOutcomes', sql: `SELECT r.project_id,r.task,COUNT(*) AS failures,MIN(${FAILING_AT}) AS since,MAX(${FAILING_AT}) AS latest_at,
    (SELECT l.id FROM (${failedSince('l', { from: '', where: 'l.project_id=r.project_id AND l.task=r.task' })}) l WHERE NOT ${producedSql('l')} AND ${unresolvedOutcome('l')}
      ORDER BY COALESCE(l.started_at,l.queued_at,l.completed_at) DESC,l.id DESC LIMIT 1) AS latest_run
  FROM (${failedSince('r', VISIBLE_TASKS)}) r
  WHERE r.dry_run=0 AND ${unresolvedOutcome('r')}
    AND NOT ${producedSql('r')}
  GROUP BY r.project_id,r.task ORDER BY latest_at DESC` });
export const failingRows = async (db: RelationalStore, tasks: readonly string[], lookbackFrom: number): Promise<Row[]> => (await readSet(db, failing.bind(JSON.stringify(tasks), lookbackFrom)))[0];

const audits = read<[string, string, number], Row>({ name: 'runs.auditFailures', sql: `SELECT r.project_id,COUNT(*) AS closed,SUM(r.error_code=?1) AS runs,
    MIN(CASE WHEN r.error_code=?1 THEN r.completed_at END) AS since,MAX(CASE WHEN r.error_code=?1 THEN r.completed_at END) AS latest_at,
    (SELECT l.id FROM agent_runs l INDEXED BY idx_agent_runs_list_window WHERE l.project_id=r.project_id AND l.error_code=?1 AND l.task IN (SELECT value FROM json_each(?2)) AND l.completed_at>=?3 AND COALESCE(l.completed_at,l.queued_at,l.started_at)>=?3
      ORDER BY l.completed_at DESC,l.id DESC LIMIT 1) AS latest_run
  FROM agent_runs r INDEXED BY idx_agent_runs_list_window
  WHERE ${VISIBLE} AND r.task IN (SELECT value FROM json_each(?2)) AND r.status IN (${FINISHED_SQL}) AND r.completed_at>=?3 AND COALESCE(r.completed_at,r.queued_at,r.started_at)>=?3
    AND EXISTS (SELECT 1 FROM agent_run_attempts a WHERE a.project_id=r.project_id AND a.run_id=r.id)
  GROUP BY r.project_id HAVING SUM(r.error_code=?1)>0 ORDER BY latest_at DESC` });
export const auditRows = async (db: RelationalStore, code: string, tasks: readonly string[], lookbackFrom: number): Promise<Row[]> => (await readSet(db, audits.bind(code, JSON.stringify(tasks), lookbackFrom)))[0];

const holds = read<[number, string], Row>({ name: 'runs.capabilityHolds', sql: `SELECT held_by,COUNT(*) AS runs,MIN(queued_at) AS since FROM agent_runs r
  WHERE r.status='${runStatus.key.queued}' AND r.queued_at<=?1 AND r.held_by IN (SELECT value FROM json_each(?2)) AND ${VISIBLE} GROUP BY held_by ORDER BY held_by` });
export const holdRows = async (db: RelationalStore, capabilities: readonly string[], queuedBefore: number): Promise<Row[]> => (await readSet(db, holds.bind(queuedBefore, JSON.stringify(capabilities))))[0];

const awaiting = read<[string], Row>({ name: 'runs.awaitingWorker', sql: `SELECT COUNT(*) AS runs,MIN(queued_at) AS since FROM agent_runs r
  WHERE r.status='${runStatus.key.queued}' AND r.dispatched_by IS NULL AND r.task IS NOT NULL AND r.task NOT IN (SELECT value FROM json_each(?1)) AND ${VISIBLE}` });
export const awaitingRow = async (db: RelationalStore, runtimeServed: readonly string[]): Promise<Row> => (await readSet(db, awaiting.bind(JSON.stringify(runtimeServed))))[0][0] ?? {};

/** The run list's filters; a set filter narrows a page before its cursor applies. */
/** A windowed page reads newest first, or oldest first to find the runs nearest after an instant. */
export type RunListOrder = 'newest' | 'oldest';
/** `subject` null keeps runs that name no subject; absent, it keeps every run. */
interface RunListFilters { status?: string; task?: string; agentId?: string; since?: number; until?: number; subject?: string | null; order?: RunListOrder }
interface RunListCursor { at: number; id: string }
const LIST_ORDER = 'COALESCE(queued_at, started_at)';
const WINDOW_ORDER = 'COALESCE(completed_at, queued_at, started_at)';
const COLUMNS = `id, agent_id, task, subject, status, provider, model, usage_data,
  ${runResultSql('agent_runs')} AS result,
  ${requestedProfileValue()} AS requested_profile,
  ${costProvenanceValue()} AS cost_provenance, started_at, resumed_at, completed_at,
  runner_payer,runner_fallback_reason,runner_secret_slot,${contextValue('fallbackRunId')} AS fallback_run_id,
  (SELECT p.runner_secret_outcome FROM agent_runs p WHERE p.project_id=agent_runs.project_id AND p.id=agent_runs.runner_fallback_from) AS retry_key_reason,
  tokens_used, cost_usd, cost_source, dry_run, resumable, resume_status, (error IS NOT NULL) AS failed,
  queued_at, held_by,
  harness, leased_by, lease_expires_at, leased_runner_id, leased_runner_credential_id,
  (SELECT r.name FROM runners r WHERE r.id = agent_runs.leased_runner_id) AS leased_runner_name,
  (SELECT c.machine_id FROM member_credentials c WHERE c.id = agent_runs.leased_by) AS leased_machine,
  (SELECT c.member_id FROM member_credentials c WHERE c.id = agent_runs.leased_by) AS leased_member,
  (SELECT m.label FROM member_credentials c CROSS JOIN members m ON m.id = c.member_id WHERE c.id = agent_runs.leased_by) AS leased_member_label,
  ${DISPATCH_ACTOR_SQL} AS started_by, ${contextValue('session_id')} AS target_session_id,
  CASE WHEN status = '${runStatus.key.skipped}' THEN ${contextValue('reason')} END AS skip_reason`;
const DETAIL_COLUMNS = `${COLUMNS},
  ${contextValue('repository.branch')} AS source_branch, ${contextValue('repository.commit')} AS source_commit,
  instruction, session_ref, actual_cost_usd, estimated_cost_usd, reasoning_level,
  resume_mode, resume_attempts, error, error_code, last_renewed_at, CASE WHEN status = '${runStatus.key.failed}' THEN ${contextValue(FAILURE_REASON_KEY)} END AS error_reason,
  CASE WHEN status = '${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_CODE_KEY)} END AS repository_failure_code,
  CASE WHEN status = '${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_SUMMARY_KEY)} END AS repository_failure_summary,
  CASE WHEN json_valid(${contextValue(HARNESS_STOP_KEY)}) THEN ${contextValue(HARNESS_STOP_KEY)} END AS harness_stop,
  ${contextValue(ENDED_NOTE_KEY)} AS ended_note,
  dispatched_by, actions_taken, checkpoints`;

const FILTERS = [['status', 'status = ?'], ['task', 'task = ?'], ['agentId', 'agent_id = ?'], ['since', 'WINDOW >= ?'], ['until', 'WINDOW < ?'], ['subject', 'subject IS ?']] as const;
const pageStatement = (mask: number, order: string, direction: 'ASC' | 'DESC', keyed: boolean) => read<BindValue[], Row>({ name: `runs.listPage${order === WINDOW_ORDER ? 'Window' : 'Entry'}${direction === 'ASC' ? 'Oldest' : ''}${mask}${keyed ? 'After' : ''}`,
  sql: `SELECT ${COLUMNS} FROM agent_runs WHERE NOT EXISTS (SELECT 1 FROM run_retirements x WHERE x.project_id = agent_runs.project_id AND x.run_id = agent_runs.id) AND project_id = ?${FILTERS.filter((_, bit) => mask & (1 << bit)).map(([, condition]) => ` AND ${condition.replace('WINDOW', WINDOW_ORDER)}`).join('')}
    ${keyed ? (direction === 'ASC' ? `AND ${order} >= ? AND (${order} > ? OR (${order} = ? AND id > ?))` : `AND ${order} <= ? AND (${order} < ? OR (${order} = ? AND id < ?))`) : ''} ORDER BY ${order} ${direction}, id ${direction} LIMIT ?` });
const pageStatements = Array.from({ length: 1 << FILTERS.length }, (_, mask) => ({
  windowed: [false, true].map(keyed => pageStatement(mask, WINDOW_ORDER, 'DESC', keyed)),
  windowedOldest: [false, true].map(keyed => pageStatement(mask, WINDOW_ORDER, 'ASC', keyed)),
  entry: [false, true].map(keyed => pageStatement(mask, LIST_ORDER, 'DESC', keyed)),
}));
/**
 * One page of a Project's runs, newest first, on the entry order or, for a windowed read, on the effective-time order;
 * a windowed read may instead go oldest first.
 */
export async function runListRows(db: RelationalStore, scope: ProjectKey, filters: RunListFilters, limit: number, cursor?: RunListCursor): Promise<Row[]> {
  const mask = FILTERS.reduce((bits, [key], bit) => filters[key] === undefined ? bits : bits | (1 << bit), 0);
  const windowed = filters.since !== undefined || filters.until !== undefined;
  const statement = pageStatements[mask]![!windowed ? 'entry' : filters.order === 'oldest' ? 'windowedOldest' : 'windowed'][Number(cursor !== undefined)]!;
  const filtered = FILTERS.flatMap(([key]) => filters[key] === undefined ? [] : [filters[key]!]);
  const [rows] = await readSet(db, statement.bind(scope.projectId, ...filtered, ...(cursor === undefined ? [] : [cursor.at, cursor.at, cursor.at, cursor.id]), limit));
  return rows;
}

const detail = read<[string, string], Row>({ name: 'runs.detailRow', sql: `SELECT ${DETAIL_COLUMNS} FROM agent_runs WHERE project_id = ?1 AND id = ?2 AND ${runNotRetiring('?1', '?2')}` });
const visible = read<[string, string], { one: number }>({ name: 'runs.visible', sql: `SELECT 1 AS one FROM agent_runs WHERE project_id = ?1 AND id = ?2 AND ${runNotRetiring('?1', '?2')}` });
/** Whether a reader may reach this run: it exists in the Project and is not being retired. */
export async function runIsVisible(db: RelationalStore, scope: ProjectKey, runId: string): Promise<boolean> {
  const [rows] = await readSet(db, visible.bind(scope.projectId, runId));
  return rows.length === 1;
}
export async function runDetailRow(db: RelationalStore, scope: ProjectKey, runId: string): Promise<Row | null> {
  const [rows] = await readSet(db, detail.bind(scope.projectId, runId));
  return rows[0] ?? null;
}
