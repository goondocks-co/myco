import { FINISHED_SQL, IN_FLIGHT_RUN_STATUSES, LIVE_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { MAX_CONSECUTIVE_INTERRUPTION_ATTEMPTS } from '@goondocks/myco-shared/run-control';
import { STOPPED_FOR_UPDATE } from './interruptions.js';
import { queuedAgainSql } from './queue-stay.js';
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
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { admittedPageSql, admittedStatement, bindAdmitted, seekBefore } from '../auth/admitted-page.js';
import { slottedRead } from '../slotted-read.js';
import { EMBEDDING_TASK } from '../../core/embedding/task.js';
import { cancelledRunSql, producedSql, ROUTINE_WORK_TASKS, runResultSql, WORK_TASKS } from './run-output.js';
import { costProvenanceValue } from '../run-accounting.js';
import { requestedProfileValue } from '../run-profile.js';
import { contextValue, DISPATCH_ACTOR_SQL, ENDED_NOTE_KEY, FAILURE_REASON_KEY, HARNESS_STOP_KEY, REPOSITORY_FAILURE_CODE_KEY, REPOSITORY_FAILURE_SUMMARY_KEY } from '../run-context.js';
import { read, readSet, type BindValue } from '../index.js';
import { RUN_ADMISSION_READY_SQL } from './live.js';
import { WORK_HISTORY_READY_SQL, WORK_WINDOW_SPANS } from './history-schema.js';
import { countsAsFailure, failureHandedOn, failureThreshold, unresolvedFailure } from './outcomes.js';
import { runNotRetiring } from './evidence-schema.js';
import { rowTaskAcceptedSql } from './task-acceptance.js';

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

const readiness = read<[], { history: number; admission: number }>({ name: 'runs.workReadiness', sql: `SELECT ${WORK_HISTORY_READY_SQL} AS history,${RUN_ADMISSION_READY_SQL} AS admission` });
/** Whether the rollups cover history yet: a timeline read answers `building` until they do, never a partial page. */
export async function workHistoryReady(db: RelationalStore): Promise<boolean> {
  const [rows] = await readSet(db, readiness.bind());
  return rows[0]?.history === 1;
}

/**
 * A Project's runs of a task a member cancelled in the window's days, by whether they had saved output; each is counted as
 * failed in the rollup. Both seek failed runs alone: those without output by their own index, and those with it from the
 * runs, which had started, no more than a day before the window they ended in.
 */
const cancelledRuns = (produced: 0 | 1): string => `(SELECT COUNT(*) FROM ${produced === 0
    ? 'work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id'
    : `agent_runs r INDEXED BY idx_agent_runs_task CROSS JOIN work_run_contribution c ON c.project_id=r.project_id AND c.run_id=r.id
      AND r.project_id=d.project_id AND r.task=d.task AND r.status='${runStatus.key.failed}' AND r.started_at>=({firstday}-1)*${DAY_MS}`}
      WHERE c.project_id=d.project_id AND c.task=d.task AND c.status='${runStatus.key.failed}' AND c.produced=${produced}
        AND c.at>={firstday}*${DAY_MS} AND c.at<({lastday}+1)*${DAY_MS} AND ${cancelledRunSql('r')})`;
const daily = admittedStatement('runs.workDaily', `SELECT d.project_id,d.task,d.status,SUM(d.runs) AS runs,SUM(d.tokens) AS tokens,
    SUM(d.cost)+SUM(d.cost_carry) AS cost,SUM(d.no_cost) AS no_cost,SUM(d.produced) AS produced,SUM(d.spores) AS spores,
    CASE WHEN d.task='${MAP_TASK}' AND d.status='${runStatus.key.skipped}' THEN (
      SELECT COUNT(*) FROM work_run_contribution c INDEXED BY idx_work_run_latest
      CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE c.project_id=d.project_id AND c.task=d.task AND c.status='${runStatus.key.skipped}'
        AND c.at>={firstday}*${DAY_MS} AND c.at<({lastday}+1)*${DAY_MS} AND r.status='${runStatus.key.skipped}'
        AND CASE WHEN json_valid(r.run_context) THEN json_extract(r.run_context,'$.reason') END='${INPUT_UNCHANGED}'
    ) ELSE 0 END AS carried_runs,
    CASE WHEN d.status='${runStatus.key.failed}' THEN ${cancelledRuns(0)} ELSE 0 END AS cancelled_runs,
    CASE WHEN d.status='${runStatus.key.failed}' AND SUM(d.produced)>0 THEN ${cancelledRuns(1)} ELSE 0 END AS cancelled_with_output,
    MIN(d.tokens_low) AS tokens_low,MAX(d.tokens_high) AS tokens_high,MIN(d.cost_low) AS cost_low,MAX(d.cost_high) AS cost_high,MIN(d.duration_low) AS duration_low,MAX(d.duration_high) AS duration_high
  FROM v CROSS JOIN work_daily d ON d.project_id=v.project_id WHERE d.day BETWEEN {firstday} AND {lastday}
  GROUP BY d.project_id,d.task,d.status ORDER BY d.project_id,d.task,d.status`);
const sessions = admittedStatement('runs.workSessions', `SELECT w.project_id,w.task,w.sessions FROM v CROSS JOIN work_window_totals w ON w.project_id=v.project_id
  WHERE w.span_days={span} AND w.end_day={lastday} AND w.task IN (SELECT value FROM json_each({tasks}))`);
/** A failure handed to a fallback run, for a reader who may know of it; for any other it is a failure like the rest. */
const handedOnShown = `{signin}=1 AND ${failureHandedOn('r')}`;
const heads = admittedStatement('runs.workHeads', `SELECT h.*,
    CASE WHEN h.failed_run IS NULL THEN 0 ELSE EXISTS(SELECT 1 FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
      WHERE c.project_id=h.project_id AND c.task=h.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>=MAX({since},h.threshold) AND c.at<{until} AND ${unresolvedFailure('r', 'h.threshold', handedOnShown)}) END AS unresolved FROM (
    SELECT p.project_id,p.task,${failureThreshold('p.project_id', 'p.task')} AS threshold,
      (SELECT MAX(c.at) FROM work_run_contribution c INDEXED BY idx_work_run_latest WHERE c.project_id=p.project_id AND c.task=p.task AND c.at>={since} AND c.at<{until}) AS latest_at,
      (SELECT c.run_id FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
        WHERE c.project_id=p.project_id AND c.task=p.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>={since} AND c.at<{until}
          AND ${countsAsFailure('r', handedOnShown)} ORDER BY c.at DESC,c.run_id DESC LIMIT 1) AS failed_run,
      (SELECT MAX(c.at) FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
        WHERE c.project_id=p.project_id AND c.task=p.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>={since} AND c.at<{until}
          AND ${countsAsFailure('r', handedOnShown)}) AS failed_at,
      (SELECT COUNT(*) FROM work_run_contribution c INDEXED BY idx_work_run_failed CROSS JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id
        WHERE c.project_id=p.project_id AND c.task=p.task AND c.status='${runStatus.key.failed}' AND c.produced=0 AND c.at>={since} AND c.at<{until}
          AND ${handedOnShown}) AS handed_on
    FROM (SELECT DISTINCT d.project_id,d.task FROM v CROSS JOIN work_daily d ON d.project_id=v.project_id WHERE d.day BETWEEN {firstday} AND {lastday}) p) h`);
const queued = admittedStatement('runs.workQueued', `SELECT t.project_id,t.task,t.queued_count AS runs,
    (SELECT MAX(d.queued_at) FROM task_due d WHERE d.project_id=t.project_id AND d.task=t.task AND d.origin=t.origin) AS latest
  FROM v CROSS JOIN task_runtime t ON t.project_id=v.project_id WHERE t.task IN (SELECT value FROM json_each({tasks})) AND t.queued_count>0`);
const running = admittedStatement('runs.workRunning', `SELECT r.project_id,r.task,r.status,COUNT(*) AS runs,MAX(COALESCE(r.queued_at,r.started_at)) AS latest
  FROM v CROSS JOIN agent_runs r INDEXED BY idx_agent_runs_project_live ON r.project_id=v.project_id
  WHERE r.${IN_FLIGHT_RUN_STATUSES} AND r.${LIVE_RUN_STATUSES} AND r.task IN (SELECT value FROM json_each({tasks}))
  GROUP BY r.project_id,r.task,r.status ORDER BY r.project_id,r.task,r.status`);

/** The admitted Projects' full-window counts by Project, task and status from the rollups, read in one snapshot; `liveNow` adds running and queued work, and `includeSignIn` tells failures handed to a fallback run apart. */
export async function workSummary(db: RelationalStore, admitted: AdmittedProjects, window: UtcWindow, liveNow: boolean, includeSignIn: boolean) {
  const values = { firstday: window.firstDay, lastday: window.lastDay, span: window.spanDays,
    since: window.since, until: window.until, tasks: TASKS_JSON, signin: Number(includeSignIn) };
  const [ready, dailyRows, sessionRows, headRows, queuedRows, runningRows] = await readSet(db,
    readiness.bind(),
    ...[daily, sessions, heads, queued, running].map(statement => bindAdmitted(statement, admitted, values)));
  return { ready: { history: ready[0]?.history === 1, admission: ready[0]?.admission === 1 }, daily: dailyRows, sessions: sessionRows, heads: headRows, queued: liveNow ? queuedRows : [], running: liveNow ? runningRows : [] };
}

interface TimelineSelection extends Row {
  at: number;
  project_id: string;
  id: string;
  has_run: number;
}
const SCOPE_PAGE = 201;
const timelineRow = `c.project_id,c.run_id AS id,c.task,c.status,c.at,c.tokens AS tokens_used,c.cost AS cost_usd,c.produced,c.spores,c.sessions AS spore_sessions,c.title_session AS titled_session,
  r.dry_run,r.queued_at,r.started_at,r.completed_at,${requestedProfileValue('r.')} AS requested_profile,r.harness,r.model,r.provider,r.usage_data,r.runner_payer,r.runner_fallback_reason,r.runner_secret_slot,r.login_name,r.login_pays,${costProvenanceValue('r.')} AS cost_provenance,
  CASE WHEN c.status='${runStatus.key.failed}' THEN r.error END AS error, ${contextValue('fallbackRunId')} AS fallback_run_id,CASE WHEN c.status='${runStatus.key.failed}' THEN r.error_code END AS error_code,
  CASE WHEN c.status='${runStatus.key.failed}' THEN ${contextValue(FAILURE_REASON_KEY)} END AS error_reason,
  CASE WHEN c.status='${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_CODE_KEY)} END AS repository_failure_code,
  CASE WHEN c.status='${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_SUMMARY_KEY)} END AS repository_failure_summary`;
const routineTasks = ROUTINE_WORK_TASKS.map(task => `'${task}'`).join(',');
/**
 * Merge listed contributions newest first by instant, Project and run. Hydration preserves every selected key
 * through pagination, including the boundary and lookahead when either contribution has lost its run.
 */
const timeline = (keyed: boolean) => {
  const conditions = ['c.project_id=v.project_id', 'c.listed=1', 'c.at>={since}',
    `({routine}=1 OR c.status='${runStatus.key.failed}' OR c.task NOT IN (${routineTasks}))`];
  const initial = ['c.at<{until}'];
  if (keyed) initial.push(seekBefore('c.at', '{at}', '{afterProject}'),
    '(c.at<{at} OR (c.at={at} AND (v.project_id<{afterProject} OR (v.project_id={afterProject} AND c.run_id<{afterId}))))');
  return slottedRead<TimelineSelection>(`runs.workTimeline${Number(keyed)}`, admittedPageSql({
    archived: false,
    keys: [['c.at', 'k_at'], ['c.run_id', 'k_id']],
    source: `work_run_contribution c INDEXED BY idx_work_timeline_project
      WHERE ${conditions.join(' AND ')}`,
    initial,
    range: 'descending',
    order: 'k_at DESC,k_project DESC,k_id DESC',
    take: String(SCOPE_PAGE),
    select: `SELECT ${timelineRow},r.id IS NOT NULL AS has_run FROM top CROSS JOIN work_run_contribution c ON c.project_id=top.k_project AND c.run_id=top.k_id
      LEFT JOIN agent_runs r ON r.project_id=c.project_id AND r.id=c.run_id`,
  }));
};
const timelines = [timeline(false), timeline(true)];
export interface TimelineCursor { at: number; projectId: string; id: string }
export const WORK_TIMELINE_PAGE = SCOPE_PAGE - 1;

/** One keyset page of the runs that published output or failed, newest first. Bounded by the page however wide the range. */
export async function workTimeline(db: RelationalStore, admitted: AdmittedProjects, since: number, until: number, cursor: TimelineCursor | undefined, includeRoutine: boolean): Promise<{ rows: Row[]; next: TimelineCursor | null }> {
  const values: Record<string, BindValue> = { since, until, routine: includeRoutine ? 1 : 0,
    at: cursor?.at ?? null, afterProject: cursor?.projectId ?? null, afterId: cursor?.id ?? null };
  const [selected] = await readSet(db, bindAdmitted(timelines[Number(cursor !== undefined)]!, admitted, values));
  const page = selected.slice(0, WORK_TIMELINE_PAGE);
  const last = page.at(-1);
  const next = selected.length > WORK_TIMELINE_PAGE && last !== undefined ? {
    at: last.at,
    projectId: last.project_id,
    id: last.id,
  } : null;
  const rows = page.flatMap(({ has_run, ...run }) => has_run ? [run] : []);
  return { rows, next };
}

const maps = admittedStatement('runs.workMaps', `SELECT m.project_id,m.repository_branch,m.repository_commit,m.generated_at,m.source_run_id,
    EXISTS(SELECT 1 FROM agent_runs source WHERE source.project_id=m.project_id AND source.id=m.source_run_id
      AND json_extract(source.run_context,'$.repository.commit') IS NOT NULL
      AND json_extract(source.run_context,'$.repository.commit')<>m.repository_commit) AS carried_forward
  FROM v CROSS JOIN canopy_maps m ON m.project_id=v.project_id ORDER BY m.project_id`);
export async function currentMaps(db: RelationalStore, admitted: AdmittedProjects): Promise<Row[]> {
  const [rows] = await readSet(db, bindAdmitted(maps, admitted));
  return rows;
}

const failedAfter = (bound: string) => `FROM agent_runs r WHERE r.project_id=u.project_id AND r.task={task} AND r.status='${runStatus.key.failed}' AND NOT (${cancelledRunSql('r')}) AND r.started_at>${bound}`;
const upkeep = admittedStatement('runs.workUpkeep', `SELECT u.project_id,u.last_success,u.failed_in_window,
    (SELECT COUNT(*) ${failedAfter('COALESCE(u.last_success,-1)')}) AS unrecovered,
    (SELECT MIN(r.started_at) ${failedAfter('COALESCE(u.last_success,-1)')}) AS unrecovered_since,
    (SELECT json_object('projectId',r.project_id,'runId',r.id,'at',COALESCE(r.completed_at,r.started_at),'code',r.error_code,'error',r.error) ${failedAfter('COALESCE(u.last_success,-1)')} ORDER BY COALESCE(r.completed_at,r.started_at) DESC,r.id DESC LIMIT 1) AS latest_failure
  FROM (SELECT v.project_id,
      (SELECT MAX(r.started_at) FROM agent_runs r WHERE r.project_id=v.project_id AND r.task={task} AND r.status='${runStatus.key.completed}') AS last_success,
      (SELECT COUNT(*) FROM agent_runs r WHERE r.project_id=v.project_id AND r.task={task} AND r.status='${runStatus.key.failed}' AND NOT (${cancelledRunSql('r')}) AND r.started_at>={since} AND r.started_at<{until}) AS failed_in_window
    FROM v) u ORDER BY u.project_id`);
export async function upkeepRows(db: RelationalStore, admitted: AdmittedProjects, since: number, until: number): Promise<Row[]> {
  const [rows] = await readSet(db, bindAdmitted(upkeep, admitted, { task: EMBEDDING_TASK, since, until }));
  return rows;
}

const FAILING_AT = 'COALESCE(r.started_at,r.queued_at,r.completed_at)';
const VISIBLE = `r.project_id IN (SELECT project_id FROM projects WHERE archived_at IS NULL)`;
/**
 * The ids of one Project's failed runs of one task that nothing has settled: those after the task's last completed run
 * there, started ones by their start and those that failed before starting by their queue or completion instant; and, for
 * each subject no claim takes again after repeated interruptions, its latest, which only that subject's own completion
 * settles.
 */
const unsettled = (project: string, task: string): string => {
  const failed = (index: string, range: string) => `SELECT f.id FROM agent_runs f INDEXED BY ${index}
    WHERE f.project_id=${project} AND f.task=${task} AND f.status='${runStatus.key.failed}' AND ${countsAsFailure('f')} AND ${range}`;
  return `${failed('idx_agent_runs_task', `f.started_at>${failureThreshold(project, task)}`)}
    UNION ALL ${failed('idx_agent_runs_failed_unstarted', `f.started_at IS NULL AND COALESCE(f.queued_at,f.completed_at)>${failureThreshold(project, task)}`)}
    UNION ALL SELECT (${failed('idx_agent_runs_task', 'f.subject=i.subject')} ORDER BY f.started_at DESC LIMIT 1) FROM run_subject_interruptions i
      WHERE i.project_id=${project} AND i.task=${task} AND i.interruptions>=${MAX_CONSECUTIVE_INTERRUPTION_ATTEMPTS}`;
};
/**
 * Each failed outcome by the subject that failed, its latest failure standing for it: whether Myco takes the work again
 * is a subject's own. A failure stands until work settles it, however long ago it was. Only a task its Project accepts
 * now is told: turning a feature off leaves its earlier failures with nothing to act on.
 */
const failing = read<[string], Row>({ name: 'runs.failingOutcomes', sql: `SELECT project_id,task,run,at,failures,since FROM (
    SELECT r.project_id,r.task,r.id AS run,${FAILING_AT} AS at,COUNT(*) OVER subject AS failures,MIN(${FAILING_AT}) OVER subject AS since,
      ROW_NUMBER() OVER (PARTITION BY r.project_id,r.task,r.subject ORDER BY ${FAILING_AT} DESC,r.id DESC) AS place
    FROM projects p CROSS JOIN json_each(?1) t CROSS JOIN agent_runs r
    WHERE r.project_id=p.project_id AND r.id IN (${unsettled('p.project_id', 't.value')}) AND r.dry_run=0 AND ${rowTaskAcceptedSql('r.project_id', 'r.task')} AND NOT ${producedSql('r')}
    WINDOW subject AS (PARTITION BY r.project_id,r.task,r.subject)) WHERE place=1 ORDER BY at DESC,run DESC` });
export const failingRows = async (db: RelationalStore, tasks: readonly string[]): Promise<Row[]> => (await readSet(db, failing.bind(JSON.stringify(tasks))))[0];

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
  runner_payer,runner_fallback_reason,runner_secret_slot,login_name,login_pays,${contextValue('fallbackRunId')} AS fallback_run_id,
  (SELECT p.runner_secret_outcome FROM agent_runs p WHERE p.project_id=agent_runs.project_id AND p.id=agent_runs.runner_fallback_from) AS retry_key_reason,
  tokens_used, cost_usd, cost_source, dry_run, resumable, resume_status, (error IS NOT NULL) AS failed,
  queued_at, held_by,
  harness, leased_by, lease_expires_at, leased_runner_id, leased_runner_credential_id,
  (SELECT r.name FROM runners r WHERE r.id = agent_runs.leased_runner_id) AS leased_runner_name,
  (SELECT c.machine_id FROM member_credentials c WHERE c.id = agent_runs.leased_by) AS leased_machine,
  (SELECT c.member_id FROM member_credentials c WHERE c.id = agent_runs.leased_by) AS leased_member,
  (SELECT m.label FROM member_credentials c CROSS JOIN members m ON m.id = c.member_id WHERE c.id = agent_runs.leased_by) AS leased_member_label,
  ${DISPATCH_ACTOR_SQL} AS started_by, ${contextValue('session_id')} AS target_session_id,
  CASE WHEN status = '${runStatus.key.skipped}' THEN ${contextValue('reason')} END AS skip_reason,
  CASE status WHEN '${runStatus.key.queued}' THEN ${queuedAgainSql('queue_entered_at')}
    WHEN '${runStatus.key.skipped}' THEN CASE error_code ${Object.entries(STOPPED_FOR_UPDATE).map(([update, code]) => `WHEN '${code}' THEN '${update}'`).join(' ')} END END AS queued_again`;
const DETAIL_COLUMNS = `${COLUMNS},
  ${contextValue('repository.branch')} AS source_branch, ${contextValue('repository.commit')} AS source_commit,
  instruction, session_ref, actual_cost_usd, estimated_cost_usd, reasoning_level,
  resume_mode, resume_attempts, error, error_code, last_renewed_at, CASE WHEN status = '${runStatus.key.failed}' THEN ${contextValue(FAILURE_REASON_KEY)} END AS error_reason,
  CASE WHEN status = '${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_CODE_KEY)} END AS repository_failure_code,
  CASE WHEN status = '${runStatus.key.failed}' THEN ${contextValue(REPOSITORY_FAILURE_SUMMARY_KEY)} END AS repository_failure_summary,
  CASE WHEN json_valid(${contextValue(HARNESS_STOP_KEY)}) THEN ${contextValue(HARNESS_STOP_KEY)} END AS harness_stop,
  ${contextValue(ENDED_NOTE_KEY)} AS ended_note, (${cancelledRunSql('agent_runs')} AND ${producedSql('agent_runs')}) AS cancelled_with_output,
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
