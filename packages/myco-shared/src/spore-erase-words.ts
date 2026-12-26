import type { SporeEraseKept } from './vocabulary.js';

/** What an erase removes and what it keeps, as the confirmation says it. */
export const SPORE_ERASE_WORDS = 'Clears its text, one line, context, tags, file path, properties, content fingerprint and the reasons in its own history for good, and takes it out of search. A curation it took part in can’t be undone any more. Its id, type, author, source, creation date and links stay, with your name and the time. A current spore is retired by this.';

/** What can still hold an erased spore's text, and what removes it there, as the confirmation and the answer both say it. */
export const SPORE_ERASE_KEPT_WORDS: Readonly<Record<SporeEraseKept, string>> = {
  merged_spores: 'Spores merged from it or replacing it, retired ones too. Erase each that repeats it.',
  decision_reasons: 'The explanation of a curation decision it took part in, and other spores’ reasons, which an erase doesn’t change. Secrets Myco recognises are masked; a plain word can remain. Erase that decision’s spores too.',
  source_session: 'The session it was learned from, and any other that repeats it. Delete each one.',
  run_records: 'Records of Myco’s runs that read or wrote it. They are cleaned up some time after a run ends for good, 30 days or more unless an administrator changed that.',
  backups: 'Backups and recovery copies, later ones too. Automatic recovery copies keep it until they age out; an export made with an earlier version stays in the server’s storage. Restoring a backup made before the erase can bring it back.',
};
