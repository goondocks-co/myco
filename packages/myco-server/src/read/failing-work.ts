import type { ServerEnv } from '../core/adapters.js';
import { failuresRetrying } from '../core/outcome-retry.js';
import { WORK_TASKS } from '../db/runs/run-output.js';
import { failingOutcomes } from './work.js';

type Failing = Awaited<ReturnType<typeof failingOutcomes>>[number];

/** A task that fails in a Project, and whether Myco takes all of it again by itself. */
export type FailingWork = Failing & { retrying: boolean; /** How many subjects it is told of. */ subjects: number };

/**
 * Each task that fails in a Project, over every subject that fails there: the ones Myco no longer takes again by itself
 * where there are any, or else all of them. `projects` keeps it to those; without it, it is asked of every Project.
 */
export async function failingWork(env: ServerEnv, now: number, projects?: readonly string[]): Promise<FailingWork[]> {
  const failures = await failingOutcomes(env.db, WORK_TASKS, projects);
  const retried = await failuresRetrying(env, failures.map(({ projectId, task, latestRunId }) => ({ projectId, task, runId: latestRunId })), now);
  const tasks = new Map<string, Failing[]>();
  for (const failure of failures) {
    const key = `${failure.projectId}/${failure.task}`;
    tasks.set(key, [...tasks.get(key) ?? [], failure]);
  }
  return [...tasks.values()].map((subjects) => {
    const stopped = subjects.filter(({ projectId, latestRunId }) => !retried.has(`${projectId}/${latestRunId}`));
    const told = stopped.length > 0 ? stopped : subjects;
    const latest = told.reduce((a, b) => b.latestAt > a.latestAt ? b : a);
    return { ...latest, retrying: stopped.length === 0, subjects: told.length, failures: told.reduce((sum, { failures: n }) => sum + n, 0), since: Math.min(...told.map(({ since }) => since)) };
  });
}
