import { IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { taskHoldSql } from './queue.js';
import type { RelationalStore } from '../../core/adapters.js';
import { NOW_WATCHED_TASKS, unresolvedFailureRows } from './outcomes.js';
import { RUN_TOOL_EVENT } from './evidence.js';
import { read, readSet } from '../index.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedPageSql, bindNamed, namedStatement } from '../auth/admitted-page.js';
import { admittedProjectsBinds, admittedProjectsSql } from '../auth/visibility.js';
import { latestListedSessionReceipt } from '../sessions/last-receipt.js';

export const NOW_PROJECTS_MAX = 25;
const NOW_RUNNING_MAX = 20;
type TodayScope = { projectId: string } | { all: true };
/** The admitted Projects as the reads Today keeps whole take them: one Project, or every Project; never another set. */
export function todayScopeOf(admitted: AdmittedProjects): TodayScope {
  if (admitted.kind !== 'named') return { all: true };
  if (admitted.projectIds.length !== 1) throw new Error('Work now covers one Project or every Project');
  return { projectId: admitted.projectIds[0]! };
}
export interface ProjectCursor { priority: number; activity: number; projectId: string }
type Row = Record<string, unknown>;
/**
 * Each admitted Project once, with whether work of it is running or failing unresolved (priority) and its latest
 * listed session's receipt (activity), after the cursor, at most a page and one more.
 */
const projects = namedStatement<{ project_id: string; priority: number; activity: number }>('runs.todayProjects', `WITH v(project_id) AS (${admittedProjectsSql('{every}', '{named}', false)})
  SELECT * FROM (SELECT p.project_id,CASE WHEN EXISTS(SELECT 1 FROM agent_runs r INDEXED BY idx_agent_runs_project_live
      WHERE r.project_id=p.project_id AND r.${IN_FLIGHT_RUN_STATUSES})
    OR EXISTS(SELECT 1 FROM json_each('${JSON.stringify(NOW_WATCHED_TASKS)}') t
      WHERE EXISTS(SELECT 1 FROM (${unresolvedFailureRows('p.project_id', 't.value')}))) THEN 1 ELSE 0 END AS priority,
    COALESCE((${latestListedSessionReceipt('p.project_id')}),p.created_at) AS activity
    FROM v CROSS JOIN projects p ON p.project_id=v.project_id)
  WHERE {priority} IS NULL OR priority<{priority} OR (priority={priority} AND (activity<{activity} OR (activity={activity} AND project_id>{after})))
  ORDER BY priority DESC,activity DESC,project_id LIMIT ${NOW_PROJECTS_MAX + 1}`);
const projectScope = ({ all }: { all: boolean }) => all ? '?1 IS NULL AND p.archived_at IS NULL' : 'p.project_id=?1';
const projectTotal = [true, false].map(all => read<[project: string | null], { n: number }>({ name: `runs.todayProjectTotal${all ? 'All' : 'Named'}`, sql: `SELECT COUNT(*) AS n FROM projects p WHERE ${projectScope({ all })}` }));
export async function todayProjects(db: RelationalStore, admitted: AdmittedProjects, cursor: ProjectCursor | null = null) {
  const scope = todayScopeOf(admitted);
  const id = 'projectId' in scope ? scope.projectId : null;
  const [rows, total] = await readSet(db, bindNamed(projects, { ...admittedProjectsBinds(admitted),
    priority: cursor?.priority ?? null, activity: cursor?.activity ?? null, after: cursor?.projectId ?? null }),
    projectTotal['projectId' in scope ? 1 : 0]!.bind(id));
  const page = rows.slice(0, NOW_PROJECTS_MAX);
  const last = page.at(-1);
  const hasMore = rows.length > NOW_PROJECTS_MAX;
  return { read: page.map(row => row.project_id), total: total[0]!.n, hasMore,
    cursor: hasMore && last ? { priority: last.priority, activity: last.activity, projectId: last.project_id } : null };
}
/**
 * The runs running now, oldest queued first: each admitted Project's own first runs along its live index, merged by
 * the queued instant, the run and the Project, at most a page of them.
 */
const RUNNING_SQL = admittedPageSql({
  v: { every: '{every}', named: '{named}', archived: false },
  keys: [['r.queued_at', 'k_at'], ['r.id', 'k_id']],
  seek: `FROM agent_runs r INDEXED BY idx_agent_runs_project_live WHERE r.project_id=v.project_id AND r.status='${runStatus.key.running}' AND r.${IN_FLIGHT_RUN_STATUSES}`,
  within: 'r.queued_at,r.id',
  order: 'k_at,k_id,k_project',
  take: String(NOW_RUNNING_MAX),
  select: `SELECT r.project_id,r.id,r.task,r.harness,r.model,r.started_at,n.name AS runner,n.id AS runner_id,
  (SELECT c.last_seen_at FROM runner_contacts c WHERE c.runner_id=r.leased_runner_id) AS heard_at
  FROM top CROSS JOIN agent_runs r ON r.project_id=top.k_project AND r.id=top.k_id LEFT JOIN runners n ON n.id=r.leased_runner_id`,
});
const runningPage = namedStatement('runs.todayRunning', RUNNING_SQL);
const scopeSql = ({ all }: { all: boolean }) => all ? '?1 IS NULL AND EXISTS(SELECT 1 FROM projects p WHERE p.project_id=r.project_id AND p.archived_at IS NULL)' : 'r.project_id=?1';
const runningCount = [true, false].map(all => read<[project: string | null], { n: number }>({ name: `runs.todayRunningCount${all ? 'All' : 'Named'}`, sql: `SELECT COUNT(*) AS n
  FROM agent_runs r INDEXED BY ${all ? 'idx_agent_runs_claimable' : 'idx_agent_runs_project_live'} WHERE r.status='${runStatus.key.running}' ${all ? '' : `AND r.${IN_FLIGHT_RUN_STATUSES}`} AND ${scopeSql({ all })}` }));
const KEYS = `WITH keys AS (SELECT json_extract(value,'$[0]') AS project_id,json_extract(value,'$[1]') AS id
  FROM json_each((SELECT json_group_array(json_array(project_id,id)) FROM (${RUNNING_SQL}))))`;
const profile = namedStatement('runs.todayProfiles', `${KEYS} SELECT k.project_id,k.id,
  json_extract(a.profile_json,'$.harness') AS harness,json_extract(a.profile_json,'$.profile.model') AS model
  FROM keys k JOIN agent_run_attempts a ON a.project_id=k.project_id AND a.run_id=k.id AND a.attempt_id=(
    SELECT attempt_id FROM agent_run_attempts WHERE project_id=k.project_id AND run_id=k.id ORDER BY claimed_at DESC LIMIT 1)`);
const steps = namedStatement('runs.todaySteps', `${KEYS} SELECT k.project_id,k.id,s.kind,s.tool,s.target,s.started_at
  FROM keys k JOIN agent_run_steps s ON s.project_id=k.project_id AND s.run_id=k.id
    AND s.attempt_id=(SELECT attempt_id FROM agent_run_attempts WHERE project_id=k.project_id AND run_id=k.id ORDER BY claimed_at DESC LIMIT 1)
    AND s.seq=(SELECT seq FROM agent_run_steps WHERE project_id=k.project_id AND run_id=k.id AND attempt_id=s.attempt_id ORDER BY seq DESC LIMIT 1)`);
const calls = namedStatement('runs.todayCalls', `${KEYS} SELECT k.project_id,k.id,e.tool_name,CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.op') END AS op,e.recorded_at
  FROM keys k JOIN agent_run_events e ON e.project_id=k.project_id AND e.run_id=k.id AND e.id=(
    SELECT id FROM agent_run_events WHERE project_id=k.project_id AND run_id=k.id AND event_type='${RUN_TOOL_EVENT}' ORDER BY recorded_at DESC LIMIT 1)`);
export async function todayRunning(db: RelationalStore, admitted: AdmittedProjects) {
  const scope = todayScopeOf(admitted);
  const id = 'projectId' in scope ? scope.projectId : null;
  const values = admittedProjectsBinds(admitted);
  const [rows, total, profiles, latestSteps, latestCalls] = await readSet(db, bindNamed(runningPage, values),
    runningCount['projectId' in scope ? 1 : 0]!.bind(id), bindNamed(profile, values), bindNamed(steps, values), bindNamed(calls, values));
  const index = (entries: Row[]) => new Map(entries.map(row => [`${String(row.project_id)}\0${String(row.id)}`, row]));
  return { rows, total: total[0]!.n, hasMore: total[0]!.n > rows.length, profiles: index(profiles), steps: index(latestSteps), calls: index(latestCalls) };
}
const queued = [true, false].map(all => read<[project: string | null], Row>({ name: `runs.todayQueued${all ? 'All' : 'Named'}`, sql: `SELECT r.project_id,NULLIF(r.task,'') AS task,${taskHoldSql('r.hold_reason', 'r.origin')} AS held_by,r.queued_count AS count,
  r.oldest_queued_at AS since,r.oldest_run_id AS oldest_id
  FROM task_runtime r WHERE r.queued_count>0 AND ${scopeSql({ all })}` }));
export async function todayQueued(db: RelationalStore, scope: TodayScope): Promise<Row[]> {
  const [rows] = await readSet(db, queued['projectId' in scope ? 1 : 0]!.bind('projectId' in scope ? scope.projectId : null));
  return rows;
}
