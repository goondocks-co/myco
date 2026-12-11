import type { OutcomeKind } from '../today/wire';

/** The task names and recorded outcomes shared by Myco’s work, Today and run details. */
export const ADDITIONAL_WORK_COPY = {
  card: { name: 'Card session turns', output: 'Wrote session turn cards', failure: 'couldn’t write session turn cards' },
  'spore-curation': { name: 'Curate overlapping spores', output: 'Curated overlapping spores', failure: 'couldn’t curate overlapping spores' },
  'plan-curation': { name: 'Curate stale plans', output: 'Curated stale plans', failure: 'couldn’t curate stale plans' },
} satisfies Partial<Record<OutcomeKind, { name: string; output: string; failure: string }>>;
