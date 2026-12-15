import type { SporeEraseKept } from './vocabulary.js';

/** What an erase removes and what it keeps, as the confirmation says it. */
export const SPORE_ERASE_WORDS = 'Clears its text, one line, context, tags, file path, properties and content fingerprint for good, and takes it out of search and out of what Myco gives your agents from now on. The reasons recorded about it go too, with every reason and quote in a curation decision it took part in, and that curation can’t be undone any more. Its id, type, author, source, creation date and links to other spores stay, marked erased with your name and the time. A current spore is retired by this.';

/** What can still hold an erased spore's text, and what removes it there, as the confirmation and the answer both say it. */
export const SPORE_ERASE_KEPT_WORDS: Readonly<Record<SporeEraseKept, string>> = {
  merged_spores: 'Spores merged from it or written to replace it, retired ones included. Erase each one that repeats the text.',
  source_session: 'The session it was learned from, and any other session that repeats the text. Delete each one to remove it there.',
  run_records: 'Records of Myco’s runs that read or wrote it, and instructions and prompt answers already prepared. The records of a finished run are cleaned up some time after task records expire, 30 days unless an administrator changed that.',
  backups: 'Backups and recovery copies, including later ones that copy a session or run record above. They keep the text until they age out, a pinned backup never does, and restoring one can bring this text back.',
};
