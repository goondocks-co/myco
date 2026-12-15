import type { ServerEnv } from './adapters.js';
import type { ProjectKey } from '../read/scope.js';
import { getRun } from '../db/runs/lifecycle.js';
import { listSupersededSporeIds, listSupersedingSporeIds } from '../db/spores/edges.js';
import { getSpore } from '../db/spores/records.js';
import { latestSporeResolution } from '../db/spores/resolutions.js';
import { TASK_WORDS, type RetainedTask } from './task-catalogue.js';

/**
 * One spore and its lineage in both directions, so a reader sees a retired spore's replacement rather than a dead end, and a
 * replacement what it grew out of; its newest lifecycle event, naming who moved it, when and why; and the name of the task whose
 * run wrote it, when a run did. Null for a spore the Project does not hold.
 */
export async function sporeArticle(env: Pick<ServerEnv, 'db'>, scope: ProjectKey, sporeId: string) {
  const spore = await getSpore(env.db, scope, sporeId);
  if (spore === null) return null;
  const [supersededBy, supersedes, resolution, authorRun] = await Promise.all([
    listSupersedingSporeIds(env.db, scope, spore.id),
    listSupersededSporeIds(env.db, scope, spore.id),
    latestSporeResolution(env.db, scope, spore.id),
    spore.authorKind === 'run' && spore.author !== null ? getRun(env.db, scope, spore.author) : null,
  ]);
  // The task of the run that wrote it, by its catalogue name, so the reader is told what Myco was reading; null when no run names one.
  const task = authorRun?.task ?? null;
  const authorTask = task !== null && Object.hasOwn(TASK_WORDS, task) ? TASK_WORDS[task as RetainedTask].name : null;
  return { spore, supersededBy, supersedes, resolution, authorTask };
}
