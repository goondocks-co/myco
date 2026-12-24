/** What every page and tool calls each task of Myco's, and what one run of it did. */
import { MAP_TASK } from './canopy.js';
import { CARD_TASK } from './turn-card.js';

export interface TaskWords {
  /** The task's name: "Learn from sessions". */
  name: string;
  /** The same in the middle of a sentence: "learning from sessions". */
  doing: string;
  /** What a run of it did: "Learned from sessions". */
  did: string;
  /** One run of it, and several: "learning run", "learning runs". */
  run: readonly [one: string, many: string];
}

/** Every task Myco runs, in the order pages list them. */
export const TASK_WORDS = {
  'extract-curate': { name: 'Learn from sessions', doing: 'learning from sessions', did: 'Learned from sessions', run: ['learning run', 'learning runs'] },
  'title-summary': { name: 'Title and summarize sessions', doing: 'titling and summarizing sessions', did: 'Titled and summarized sessions', run: ['titling run', 'titling runs'] },
  [MAP_TASK]: { name: 'Update the code map', doing: 'updating the code map', did: 'Updated the code map', run: ['code map update', 'code map updates'] },
  'vault-seed': { name: 'Learn from the code', doing: 'learning from the code', did: 'Learned from the code', run: ['run over the code', 'runs over the code'] },
  [CARD_TASK]: { name: 'Summarize session turns', doing: 'summarizing session turns', did: 'Summarized session turns', run: ['turn summary run', 'turn summary runs'] },
  'curate-spores': { name: 'Curate overlapping spores', doing: 'curating overlapping spores', did: 'Curated overlapping spores', run: ['spore curation run', 'spore curation runs'] },
  'curate-plans': { name: 'Curate stale plans', doing: 'curating stale plans', did: 'Curated stale plans', run: ['plan curation run', 'plan curation runs'] },
  'embedding-reconcile': { name: 'Update the search index', doing: 'updating the search index', did: 'Updated the search index', run: ['search index update', 'search index updates'] },
} as const satisfies Record<string, TaskWords>;

const UNNAMED: TaskWords = { name: 'A task', doing: 'a task', did: 'Finished', run: ['run', 'runs'] };

/** A task's words; a task no page names, or none recorded, reads as "a task". */
export const taskWords = (task: string | null): TaskWords => task !== null && Object.hasOwn(TASK_WORDS, task) ? TASK_WORDS[task as keyof typeof TASK_WORDS] : UNNAMED;

/** What a task does, after "to" or "couldn’t": "learn from sessions". */
export const taskVerb = ({ name }: Pick<TaskWords, 'name'>): string => name.charAt(0).toLowerCase() + name.slice(1);

/** A task's `doing` at the start of a sentence: "Learning from sessions". */
export const taskDoing = ({ doing }: Pick<TaskWords, 'doing'>): string => doing.charAt(0).toUpperCase() + doing.slice(1);
