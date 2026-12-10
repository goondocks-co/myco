/**
 * The runs list collapses runs that changed nothing: most finished runs are routine checks that found nothing to do,
 * and a row each buries the runs that did something. Runs of one task in one project that changed nothing become one
 * line at the place of the newest of them; runs that worked, failed, were interrupted or were previews stay as rows.
 */
import { taskWords } from '../admin/workers';

/** The fields of a finished run the collapse reads. */
export interface CollapsibleRun { projectId: string; task: string | null; result: string; dryRun?: boolean; completedAt: number }

/** One entry of the list: a run shown as its own row, or every run of one task and project that changed nothing. */
export type RunEntry<R> = { kind: 'run'; run: R } | { kind: 'quiet'; key: string; runs: R[] };

const quietKey = (run: CollapsibleRun): string | null =>
  run.result === 'unchanged' && run.dryRun !== true ? `${run.projectId}\u0000${run.task ?? ''}` : null;

/** The runs in order, those that changed nothing gathered per task and project; a lone such run stays a row. */
export function collapseQuietRuns<R extends CollapsibleRun>(runs: readonly R[]): RunEntry<R>[] {
  const groups = new Map<string, R[]>();
  for (const run of runs) {
    const key = quietKey(run);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  const placed = new Set<string>();
  const entries: RunEntry<R>[] = [];
  for (const run of runs) {
    const key = quietKey(run);
    const group = key === null ? undefined : groups.get(key);
    if (key === null || group === undefined || group.length < 2) { entries.push({ kind: 'run', run }); continue; }
    if (placed.has(key)) continue;
    placed.add(key);
    entries.push({ kind: 'quiet', key, runs: group });
  }
  return entries;
}

/** "12 search index updates changed nothing", or "Learning ran 12 times and changed nothing" for a task with no countable name. */
export function quietRunsWords(task: string | null, count: number): string {
  const name = taskWords(task);
  const n = count.toLocaleString();
  if (name.startsWith('a ')) return `${n} ${name.slice(2)}s changed nothing`;
  return `${name.charAt(0).toUpperCase()}${name.slice(1)} ran ${n} times and changed nothing`;
}
