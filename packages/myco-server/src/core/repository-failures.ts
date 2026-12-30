/** Projects whose repository Myco keeps failing to prepare, with when its work is next due. */
import { repositoryFailureStreaks, type RepositoryFailureStreak } from '../db/runs/repository-failures.js';
import type { ServerEnv } from './adapters.js';
import { scheduleLeaves, scheduledTasks } from './schedule-rules.js';

/** A repository's failure streak; `retryAt` is null while no schedule that is on starts its work. */
export type RepositoryNotPrepared = Omit<RepositoryFailureStreak, 'retryAt'> & { retryAt: number | null };

/** The next try follows the configured normal interval unless the failure requires back-off. */
export async function repositoriesNotPrepared(env: ServerEnv, projectId?: string): Promise<RepositoryNotPrepared[]> {
  const failures = await repositoryFailureStreaks(env.db, projectId);
  if (failures.length === 0) return [];
  const leaves = await scheduleLeaves(env);
  const tasks = leaves.enabled ? scheduledTasks(leaves.overrides) : [];
  return failures.map(failure => {
    const schedule = tasks.find(row => row.task === failure.task)?.schedule;
    if (schedule === undefined) return { ...failure, retryAt: null };
    return failure.backoff ? failure : { ...failure, retryAt: failure.latestAt + schedule.intervalSeconds * 1000 };
  });
}
