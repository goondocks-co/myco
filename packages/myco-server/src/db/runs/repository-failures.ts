import { runStatus, terminalRun } from '@goondocks/myco-shared/vocabulary';
import { REQUIRED_REPOSITORY_TASKS, type RepositoryFailure } from '@goondocks/myco-shared/repository';
import { parseRepositoryFailure, parseRunError } from '@goondocks/myco-shared/run-text';
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';
import { rowTaskAcceptedSql } from './task-acceptance.js';
import { SCHEDULE_ACTOR_SQL, SCHEDULE_ENTRY_SQL } from '../schedule-entry.js';

const STREAK_LIMIT = 8;
const RETRY_BASE_MS = 6 * 60 * 60 * 1000;
const SETTINGS_FAILURES = new Set(['not_found', 'access_refused', 'revision_missing', 'app_not_configured', 'account_not_approved', 'installation_unavailable', 'repository_not_granted', 'permissions_missing']);
const RETRY_MAX_MS = 7 * 24 * 60 * 60 * 1000;
interface Evidence { projectId: string; attempts: string; successAt: number | null; settingsAt: number }
interface Attempt { id: string; status: string; error: string | null; code: string | null; summary: string | null; task: string; at: number }
export interface RepositoryFailureStreak {
  projectId: string;
  runId: string;
  failure: RepositoryFailure;
  failures: number;
  retryAt: number;
  latestAt: number;
  code: RepositoryFailure['code'];
  /** When its work last succeeded or its settings last changed, which ends any earlier streak. */
  okAt: number;
  task: string;
  backoff: boolean;
}

/** `from` names the Projects read: every one, or the named set looked up by key so the cost is the set's, not the Deployment's. */
const evidenceSql = (from: string, scoped: string): string => `SELECT p.project_id AS projectId,connection.updated_at AS settingsAt,
    (SELECT json_group_array(json_object('id',id,'status',status,'error',error,'code',code,'summary',summary,'task',t.value,'at',at)) FROM (
      SELECT id,status,error,CASE WHEN json_valid(run_context) THEN json_extract(run_context,'$.repositoryFailureCode') END AS code,
        CASE WHEN json_valid(run_context) THEN json_extract(run_context,'$.repositoryFailureSummary') END AS summary,COALESCE(queued_at,started_at) AS at FROM agent_runs INDEXED BY idx_agent_runs_schedule_entry
      WHERE project_id=p.project_id AND task=t.value AND ${SCHEDULE_ENTRY_SQL} AND ${SCHEDULE_ACTOR_SQL}='clock' AND ${rowTaskAcceptedSql('p.project_id', 't.value')}
      ORDER BY COALESCE(queued_at,started_at) DESC LIMIT ${STREAK_LIMIT}
    )) AS attempts,
    (SELECT started_at FROM agent_runs INDEXED BY idx_agent_runs_task WHERE project_id=p.project_id AND task=t.value
      AND status='${runStatus.key.completed}' AND dry_run=0 ORDER BY started_at DESC LIMIT 1) AS successAt
    FROM ${from} JOIN project_repositories connection ON connection.project_id=p.project_id CROSS JOIN json_each(?1) t WHERE p.archived_at IS NULL${scoped}`;
const evidence = read<[tasks: string], Evidence>({ name: 'runs.repositoryFailureStreaks', sql: evidenceSql('projects p', '') });
const namedEvidence = read<[tasks: string, projects: string], Evidence>({ name: 'runs.repositoryFailureStreaksNamed',
  sql: evidenceSql('json_each(?2) named CROSS JOIN projects p', ' AND p.project_id=named.value') });

/** Bounded scheduled evidence of the tasks a Project accepts now yields one Project hold; any later successful source run clears it. */
export async function repositoryFailureStreaks(db: RelationalStore, projectId?: string): Promise<RepositoryFailureStreak[]> {
  const request = repositoryFailureRead(projectId);
  const [rows] = await readSet(db, request.statement);
  return request.read(rows);
}

/** The scheduler reads repository evidence in its shared snapshot. */
export function repositoryFailureRead(projectId?: string | readonly string[]) {
  const tasks = JSON.stringify(REQUIRED_REPOSITORY_TASKS);
  return { statement: projectId === undefined ? evidence.bind(tasks) : namedEvidence.bind(tasks, JSON.stringify(typeof projectId === 'string' ? [projectId] : projectId)), read: streaks };
}

function streaks(rows: readonly Evidence[]): RepositoryFailureStreak[] {
  const projects = new Map<string, { attempts: Attempt[]; successAt: number; settingsAt: number }>();
  for (const row of rows) {
    const held = projects.get(row.projectId) ?? { attempts: [], successAt: -1, settingsAt: row.settingsAt };
    held.attempts.push(...JSON.parse(row.attempts) as Attempt[]);
    held.successAt = Math.max(held.successAt, row.successAt ?? -1);
    projects.set(row.projectId, held);
  }
  return [...projects].flatMap(([projectId, { attempts, successAt, settingsAt }]) => {
    const settled = attempts.filter(row => terminalRun(row.status)).sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
    let failure: RepositoryFailure | null = null;
    let failures = 0;
    const latest = settled[0];
    for (const row of settled.slice(0, STREAK_LIMIT)) {
      if (row.at < settingsAt || row.at <= successAt || row.status !== runStatus.key.failed || parseRunError(row.error ?? '')?.code !== 'repository_unprepared') break;
      const reason = parseRepositoryFailure({ code: row.code, summary: row.summary }) ?? { code: 'checkout_failed' as const };
      if (failure !== null && reason.code !== failure.code) break;
      failure ??= reason;
      failures++;
    }
    return latest === undefined || failure === null || failures < 2 ? [] : [{ projectId, runId: latest.id, failure, code: failure.code, failures, latestAt: latest.at, okAt: Math.max(successAt, settingsAt), task: latest.task, backoff: SETTINGS_FAILURES.has(failure.code),
      retryAt: latest.at + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (SETTINGS_FAILURES.has(failure.code) ? 2 ** (failures - 1) : 1)) }];
  });
}
