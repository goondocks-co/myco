import { IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { taskHoldSql } from './queue.js';
import type { RelationalStore } from '../../core/adapters.js';
import { unresolvedFailureRows } from './outcomes.js';
import { WORK_TASKS } from './run-output.js';
import { RUN_TOOL_EVENT } from './evidence.js';
import { read, readSet } from '../index.js';
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { admittedPageSql, admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { slottedRead } from '../slotted-read.js';
import { latestListedSessionReceipt } from '../sessions/last-receipt.js';

export const NOW_PROJECTS_MAX = 25;
const NOW_RUNNING_MAX = 20;
export interface ProjectCursor { priority: number; activity: number; projectId: string }
type Row = Record<string, unknown>;
/**
 * Each admitted Project once, with whether work of it is running or failing unresolved since {since} (priority) and its latest
 * listed session's receipt (activity), after the cursor, at most a page and one more.
 */
const projects = admittedStatement<{ project_id: string; priority: number; activity: number }>('runs.todayProjects', `SELECT * FROM (SELECT p.project_id,CASE WHEN EXISTS(SELECT 1 FROM agent_runs r INDEXED BY idx_agent_runs_project_live
      WHERE r.project_id=p.project_id AND r.${IN_FLIGHT_RUN_STATUSES})
    OR EXISTS(SELECT 1 FROM json_each('${JSON.stringify(WORK_TASKS)}') t
      WHERE EXISTS(SELECT 1 FROM (${unresolvedFailureRows('p.project_id', 't.value', '{since}')}))) THEN 1 ELSE 0 END AS priority,
    COALESCE((${latestListedSessionReceipt('p.project_id')}),p.created_at) AS activity
    FROM v CROSS JOIN projects p ON p.project_id=v.project_id)
  WHERE {priority} IS NULL OR priority<{priority} OR (priority={priority} AND (activity<{activity} OR (activity={activity} AND project_id>{after})))
  ORDER BY priority DESC,activity DESC,project_id LIMIT ${NOW_PROJECTS_MAX + 1}`);
const projectTotal = admittedStatement<{ n: number }>('runs.todayProjectTotal', 'SELECT COUNT(*) AS n FROM v');
export async function todayProjects(db: RelationalStore, admitted: AdmittedProjects, failingSince: number, cursor: ProjectCursor | null = null) {
  const [rows, total] = await readSet(db, bindAdmitted(projects, admitted, {
    since: failingSince, priority: cursor?.priority ?? null, activity: cursor?.activity ?? null, after: cursor?.projectId ?? null }), bindAdmitted(projectTotal, admitted));
  const page = rows.slice(0, NOW_PROJECTS_MAX);
  const last = page.at(-1);
  const hasMore = rows.length > NOW_PROJECTS_MAX;
  return { read: page.map(row => row.project_id), total: total[0]!.n, hasMore,
    cursor: hasMore && last ? { priority: last.priority, activity: last.activity, projectId: last.project_id } : null };
}
const active = read<[], { project_id: string }>({ name: 'runs.activeProjects', sql: 'SELECT project_id FROM projects WHERE archived_at IS NULL ORDER BY project_id' });
/** Every Project that is not archived, for a question about the whole server. */
export async function activeProjects(db: RelationalStore): Promise<string[]> {
  const [rows] = await readSet(db, active.bind());
  return rows.map(({ project_id }) => project_id);
}
/**
 * The runs running now, oldest queued first: each admitted Project's own first runs along its live index, merged by
 * the queued instant, the run and the Project, at most a page of them.
 */
const RUNNING_SQL = admittedPageSql({
  archived: false,
  keys: [['r.queued_at', 'k_at'], ['r.id', 'k_id']],
  source: `agent_runs r INDEXED BY idx_agent_runs_project_live WHERE r.project_id=v.project_id AND r.status='${runStatus.key.running}' AND r.${IN_FLIGHT_RUN_STATUSES}`,
  range: 'ascendingNullsFirst',
  order: 'k_at,k_id,k_project',
  take: String(NOW_RUNNING_MAX),
  // The run, its runner, and its latest attempt's profile, step and tool call, for the page's runs alone.
  select: `SELECT r.project_id,r.id,r.task,r.harness,r.model,r.started_at,n.name AS runner,n.id AS runner_id,
  (SELECT c.last_seen_at FROM runner_contacts c WHERE c.runner_id=r.leased_runner_id) AS heard_at,
  a.attempt_id AS attempt,json_extract(a.profile_json,'$.harness') AS attempt_harness,json_extract(a.profile_json,'$.profile.model') AS attempt_model,
  s.seq AS step,s.kind AS step_kind,s.tool AS step_tool,s.target AS step_target,s.started_at AS step_at,
  e.id AS call,e.tool_name AS call_tool,CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.op') END AS call_op,e.recorded_at AS call_at
  FROM top CROSS JOIN agent_runs r ON r.project_id=top.k_project AND r.id=top.k_id LEFT JOIN runners n ON n.id=r.leased_runner_id
  LEFT JOIN agent_run_attempts a ON a.project_id=r.project_id AND a.run_id=r.id AND a.attempt_id=(
    SELECT attempt_id FROM agent_run_attempts WHERE project_id=r.project_id AND run_id=r.id ORDER BY claimed_at DESC LIMIT 1)
  LEFT JOIN agent_run_steps s ON s.project_id=r.project_id AND s.run_id=r.id AND s.attempt_id=a.attempt_id
    AND s.seq=(SELECT seq FROM agent_run_steps WHERE project_id=r.project_id AND run_id=r.id AND attempt_id=a.attempt_id ORDER BY seq DESC LIMIT 1)
  LEFT JOIN agent_run_events e ON e.project_id=r.project_id AND e.run_id=r.id AND e.id=(
    SELECT id FROM agent_run_events WHERE project_id=r.project_id AND run_id=r.id AND event_type='${RUN_TOOL_EVENT}' ORDER BY recorded_at DESC LIMIT 1)`,
});
const runningPage = slottedRead('runs.todayRunning', RUNNING_SQL);
const runningCount = admittedStatement<{ n: number }>('runs.todayRunningCount', `SELECT COUNT(*) AS n
  FROM v CROSS JOIN agent_runs r INDEXED BY idx_agent_runs_project_live ON r.project_id=v.project_id AND r.status='${runStatus.key.running}' AND r.${IN_FLIGHT_RUN_STATUSES}`);
export async function todayRunning(db: RelationalStore, admitted: AdmittedProjects) {
  const [rows, total] = await readSet(db, bindAdmitted(runningPage, admitted), bindAdmitted(runningCount, admitted));
  return { rows, total: total[0]!.n, hasMore: total[0]!.n > rows.length };
}
/** The queue heads of the admitted Projects, by task, then Project, then origin. */
const queued = admittedStatement('runs.todayQueued', `SELECT r.project_id,NULLIF(r.task,'') AS task,${taskHoldSql('r.hold_reason', 'r.origin')} AS held_by,r.queued_count AS count,
  r.oldest_queued_at AS since,r.oldest_run_id AS oldest_id
  FROM v CROSS JOIN task_runtime r ON r.project_id=v.project_id WHERE r.queued_count>0 ORDER BY r.task,r.project_id,r.origin`);
export async function todayQueued(db: RelationalStore, admitted: AdmittedProjects | ProjectKey): Promise<Row[]> {
  const [rows] = await readSet(db, bindAdmitted(queued, admitted));
  return rows;
}
