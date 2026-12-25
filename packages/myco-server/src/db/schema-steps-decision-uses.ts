import { PROJECT_ID_GRAMMAR } from './project-id.js';
import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_DECISION_USES } from './schema-vNEXT-decision-uses.js';

/**
 * The decisions made and what a person said of each. The hours table takes any use the server names, so a new use needs no new table. No release before this one asked a question, so it holds no row.
 */
export const DECISION_USES_STEP: SchemaStep = {
  version: NEXT_DECISION_USES,
  statements: [
    'DROP TABLE IF EXISTS decision_hour',
    `CREATE TABLE IF NOT EXISTS decision_hour (
      hour INTEGER NOT NULL, decision_use TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      requests INTEGER NOT NULL, items INTEGER NOT NULL, input_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, unmeasured INTEGER NOT NULL,
      PRIMARY KEY(hour,decision_use,provider,model)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS decision_records (
      id TEXT NOT NULL PRIMARY KEY, project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}), decided_at INTEGER NOT NULL, decision_use TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
      question TEXT, subject TEXT, items TEXT NOT NULL, acted INTEGER NOT NULL,
      verdict TEXT, pick INTEGER, answered_by TEXT, answered_at INTEGER) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS decision_records_newest ON decision_records(decided_at,id)',
  ],
  deploymentIndexes: [{ index: 'decision_records_newest', read: 'Settings lists the newest decisions of every Project, and the wake drops the oldest nobody answered.' }],
  retires: retiring('table', ['decision_hour'], 'Rebuilt empty without the list of uses its check held; nothing had asked a question yet.'),
};
