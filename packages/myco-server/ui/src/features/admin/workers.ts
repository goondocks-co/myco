/**
 * A machine running Myco's work, in the words the admin pages use.
 *
 * Every line is either the task the server has handed a machine or something
 * the machine reported about itself. A reported login is not a tested provider,
 * and a check's outcome describes that one check rather than the queue. A worker is named
 * by its machine and a run by its project's name: never by an id.
 */
import type { WorkerRow } from '../../lib/api';

/** Why the last check for work took nothing, in an owner's words. Each describes that one check, not the whole queue. */
export const REASON_WORDS: Record<NonNullable<WorkerRow['lastReason']>, string> = {
  claimed: 'took a run',
  no_work: 'nothing it could take',
  no_harness: 'the work waiting needs an agent it doesn’t have',
  at_limit: 'a limit was already reached',
  lost_race: 'another machine took it first',
  paused: 'paused; assigned work may finish',
};

/** What Myco's tasks are called, by the task name a run carries. */
const TASK_WORDS: Readonly<Record<string, string>> = {
  'extract-curate': 'learning',
  'title-summary': 'titling',
  'canopy-map': 'a code map update',
  'embedding-reconcile': 'a search index update',
  'vault-seed': 'seeding',
  'turn-cards': 'learning turn cards',
  'curate-spores': 'curating overlapping spores',
  'curate-plans': 'curating stale plans',
};

/** A task in words: "learning", "titling", else "a task". */
export const taskWords = (task: string | null): string => (task === null ? 'a task' : TASK_WORDS[task] ?? 'a task');

export const LEGACY_WORKER_LABEL = 'Legacy worker, signed in as its member';
