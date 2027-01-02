import { settledLearningSql } from './learning/progress.js';
import { LEARNING_WINDOW_MS } from './runs/learning-policy.js';
import { reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_LEARNING_WAIT } from './schema-vNEXT-learning-wait.js';

const TRIGGER = 'learning_source_refreshed';
const NOW = 'unixepoch()*1000';
const SAME_ROW = 'WHERE project_id=NEW.project_id AND session_id=NEW.session_id';

/** A session's wait begins again as soon as what was summarized held nothing to learn. */
export const LEARNING_WAIT_STEP: SchemaStep = {
  version: NEXT_LEARNING_WAIT,
  statements: [
    `DROP TRIGGER IF EXISTS ${TRIGGER}`,
    `CREATE TRIGGER IF NOT EXISTS ${TRIGGER} AFTER UPDATE OF source_activity_at ON learning_sessions
      WHEN NEW.aged_out_at IS NOT NULL AND NEW.source_activity_at>OLD.source_activity_at AND NEW.source_activity_at>${NOW}-${LEARNING_WINDOW_MS} BEGIN
      UPDATE learning_sessions SET aged_out_at=NULL ${SAME_ROW};
      UPDATE learning_sessions SET ${settledLearningSql(NOW)} ${SAME_ROW}; END`,
  ],
  retires: retiring('trigger', [TRIGGER], 'The same trigger is rebuilt with the rule by which a wait begins again.'),
  reaches: reaching(['learning_sessions'], 'The trigger writes a session that takes part again as its progress is written everywhere else.'),
};
