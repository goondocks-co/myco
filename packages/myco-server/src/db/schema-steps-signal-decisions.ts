import { trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';
import type { SchemaStep } from './schema-step.js';
import { NEXT_SIGNAL_DECISIONS } from './schema-vNEXT-signal-decisions.js';

/**
 * What people decided of the signals that needed them. A signal is named by its kind and key; `facts` keeps only the ones
 * that name it and that say whether it got worse, never a run's or a session's own text.
 */
export const SIGNAL_DECISIONS_STEP: SchemaStep = {
  version: NEXT_SIGNAL_DECISIONS,
  statements: [
    `CREATE TABLE IF NOT EXISTS signal_decisions (
      id TEXT NOT NULL PRIMARY KEY, project_id TEXT CHECK (project_id IS NULL OR ${PROJECT_ID_GRAMMAR}),
      kind TEXT NOT NULL, signal_key TEXT NOT NULL, facts TEXT NOT NULL CHECK (json_valid(facts)),
      choice TEXT NOT NULL, ref TEXT, decided_at INTEGER NOT NULL, decided_by TEXT NOT NULL,
      undone_at INTEGER, undone_by TEXT) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_signal_decisions_signal ON signal_decisions(kind,signal_key,decided_at)',
    'CREATE INDEX IF NOT EXISTS idx_signal_decisions_newest ON signal_decisions(decided_at,id)',
    ...['INSERT', 'UPDATE', 'DELETE'].map(event => trigger(`change_mark_attention_decided_${event.toLowerCase()}`, 'signal_decisions', event,
      "UPDATE change_marks SET revision=revision+1 WHERE kind='attention'").sql),
  ],
  deploymentIndexes: [
    { index: 'idx_signal_decisions_signal', read: 'The newest decision of each open signal, whichever Project it is of.' },
    { index: 'idx_signal_decisions_newest', read: 'Health lists the newest decisions of the server and every Project.' },
  ],
};
