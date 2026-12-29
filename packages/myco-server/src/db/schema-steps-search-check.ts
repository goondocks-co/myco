import { PROJECT_ID_GRAMMAR } from './project-id.js';
import type { SchemaStep } from './schema-step.js';
import { NEXT_SEARCH_CHECK } from './schema-vNEXT-search-check.js';

/**
 * The questions a Project keeps with what should answer each, the check that asks them, and one row of totals a day. An
 * answer is held by its id and, for a plan section, a digest of its heading, so no row repeats what a session wrote.
 */
export const SEARCH_CHECK_STEP: SchemaStep = {
  version: NEXT_SEARCH_CHECK,
  statements: [
    `CREATE TABLE IF NOT EXISTS search_questions (
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}), id TEXT NOT NULL, question TEXT NOT NULL,
      answer_kind TEXT NOT NULL, answer_id TEXT NOT NULL, answer_section TEXT, created_at INTEGER NOT NULL,
      check_id TEXT, checked_at INTEGER, outcome TEXT, place INTEGER,
      PRIMARY KEY(project_id,id)) WITHOUT ROWID`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_search_questions_text ON search_questions(project_id,question)',
    `CREATE TABLE IF NOT EXISTS search_checks (
      project_id TEXT NOT NULL PRIMARY KEY CHECK (${PROJECT_ID_GRAMMAR}), due_at INTEGER NOT NULL, asked_at INTEGER,
      check_id TEXT, started_at INTEGER, waiting_since INTEGER) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_search_checks_due ON search_checks(due_at)',
    `CREATE TABLE IF NOT EXISTS search_check_days (
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}), day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      measured_at INTEGER NOT NULL, asked INTEGER NOT NULL, in_first INTEGER NOT NULL, in_three INTEGER NOT NULL, in_twenty INTEGER NOT NULL, gone INTEGER NOT NULL,
      PRIMARY KEY(project_id,day)) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_search_check_days_day ON search_check_days(day)',
  ],
  deploymentIndexes: [
    { index: 'idx_search_checks_due', read: 'The wake takes the check that has been due longest, whichever Project it is in.' },
    { index: 'idx_search_check_days_day', read: 'The wake drops the oldest days of every Project.' },
  ],
};
