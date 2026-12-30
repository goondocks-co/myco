/**
 * Due queued work no machine has taken: per Project and task, the queued runs whose oldest has waited since before an
 * instant while it waits only for a machine to take it, in a Project that accepts the task's work now. A run a limit,
 * the budget, a busy fleet or a capability holds is not waiting for a taker. Read from the maintained queue heads in
 * `task_runtime`, one keyed seek per Project.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { PROFILE_HOLD_PREFIXES, type HeldBy } from '@goondocks/myco-shared/run-holds';
import { rowTaskAcceptedSql } from './task-acceptance.js';
import { read, readSet } from '../index.js';

/** The hold that means a run waits for a machine to take it, and nothing else. */
const WAITING_FOR_A_TAKER: HeldBy = 'worker';
const ACCEPTED = rowTaskAcceptedSql('t.project_id', 't.task');

export interface UnclaimedDue { project_id: string; task: string; runs: number; since: number; run_id: string }
const unclaimed = read<[projects: string, queuedBefore: number, hold: string, refused: string], UnclaimedDue>({ name: 'runs.unclaimedDue', sql: `SELECT project_id,task,runs,since,run_id FROM (
    SELECT t.project_id,t.task,SUM(t.queued_count) OVER w AS runs,t.oldest_queued_at AS since,t.oldest_run_id AS run_id,
      ROW_NUMBER() OVER (PARTITION BY t.project_id,t.task ORDER BY t.oldest_queued_at,t.oldest_run_id) AS position
    FROM json_each(?1) k CROSS JOIN task_runtime t ON t.project_id=k.value
    WHERE t.queued_count>0 AND t.oldest_queued_at<=?2 AND (COALESCE(t.hold_reason,?3)=?3 OR EXISTS(SELECT 1 FROM json_each(?4) p WHERE substr(t.hold_reason,1,length(p.value))=p.value)) AND ${ACCEPTED}
    WINDOW w AS (PARTITION BY t.project_id,t.task)) WHERE position=1 ORDER BY since,project_id,task` });

/**
 * For each of `projects`, each task whose due queued work has waited since before `queuedBefore` for a machine to take it,
 * or for an agent, login or model that can run it, oldest first. The budget and the server's own limits hold work too, and
 * end by themselves or are told of on their own.
 */
export async function unclaimedDue(db: RelationalStore, projects: readonly string[], queuedBefore: number): Promise<UnclaimedDue[]> {
  if (projects.length === 0) return [];
  const [rows] = await readSet(db, unclaimed.bind(JSON.stringify(projects), queuedBefore, WAITING_FOR_A_TAKER, JSON.stringify(PROFILE_HOLD_PREFIXES)));
  return rows;
}

/** Each task's queued runs across the server whose oldest has waited since before an instant, in a Project that accepts the task's work now, whatever holds them. */
export interface QueuedTaskWait { task: string; runs: number; since: number }
const queuedTasks = read<[tasks: string, queuedBefore: number], QueuedTaskWait>({ name: 'runs.queuedTaskWaits', sql: `SELECT t.task,SUM(t.queued_count) AS runs,MIN(t.oldest_queued_at) AS since
    FROM json_each(?1) k CROSS JOIN task_runtime t ON t.task=k.value
    WHERE t.queued_count>0 AND t.origin='automatic' AND ${ACCEPTED} GROUP BY t.task HAVING MIN(t.oldest_queued_at)<=?2 ORDER BY since,t.task` });

/** For each of `tasks`, its queued runs across the server whose oldest has waited since before `queuedBefore`. */
export async function queuedTaskWaits(db: RelationalStore, tasks: readonly string[], queuedBefore: number): Promise<QueuedTaskWait[]> {
  if (tasks.length === 0) return [];
  const [rows] = await readSet(db, queuedTasks.bind(JSON.stringify(tasks), queuedBefore));
  return rows;
}
