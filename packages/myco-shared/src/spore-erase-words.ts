import type { SporeEraseKept } from './vocabulary.js';

/** What can still hold an erased spore's text, and what removes it there, as the confirmation and the answer both say it. */
export const SPORE_ERASE_KEPT_WORDS: Readonly<Record<SporeEraseKept, string>> = {
  merged_spores: 'Spores merged from it or written to replace it. Erase each one that repeats the text.',
  source_session: 'The session it was learned from. Delete that session to remove it there.',
  run_records: 'Records of Myco’s runs that read or wrote it. They are removed when task records expire, after 30 days unless an administrator changed that.',
  backups: 'Backups and recovery copies made before the erase. They keep deleted text until they age out, and restoring one can bring this text back.',
};
