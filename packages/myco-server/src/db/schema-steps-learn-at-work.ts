import { LEARNING_WINDOW_MS } from './runs/learning-policy.js';
import { quietAtSql } from './learning/deadline.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_LEARN_AT_WORK } from './schema-vNEXT-learn-at-work.js';
import { PENDING_MINUTES, ROW_MINUTES } from './schema-vNEXT-s7.js';

const TRIGGERS = ['learning_session_quiet_insert', 'sessions_learning_quiet', 'learning_source_quiet', 'learning_source_refreshed'];
const NOW = 'unixepoch()*1000';
const quietAt = (minutes: string) => `COALESCE((SELECT ${quietAtSql('s', minutes)} FROM sessions s
  WHERE s.project_id=learning_sessions.project_id AND s.session_id=learning_sessions.session_id),0)`;
const SAME_ROW = 'WHERE project_id=NEW.project_id AND session_id=NEW.session_id';
const WAITED = `(pending_cards=1 AND next_model_due_at IS NULL) AND waiting_since+28800000<=${NOW}`;
const FINISHED = `(aged_out_at IS NULL AND init_state='ready' AND pending_cards=0 AND due_cards=0 AND last_carded_at IS NOT NULL AND last_carded_at>COALESCE(last_completed_at,-1)
    AND EXISTS(SELECT 1 FROM turn_cards c WHERE c.project_id=learning_sessions.project_id AND c.session_id=learning_sessions.session_id AND c.state='carded' AND c.carded_at>COALESCE(learning_sessions.last_completed_at,-1)))`;
/** A session's progress as this step settles it. */
const SETTLED = `eligible_at=CASE WHEN aged_out_at IS NULL AND init_state='ready' AND skipped_by_owner=0 AND due_cards>0 AND (pending_cards=0 OR (TRUE AND ${WAITED})) THEN COALESCE(eligible_at,${NOW}) ELSE NULL END,
    waiting_since=CASE WHEN pending_cards=0 AND due_cards=0 THEN NULL
    WHEN waiting_since IS NULL OR FALSE OR (due_cards=0 AND ${WAITED} AND last_carded_at>waiting_since) THEN ${NOW} ELSE waiting_since END,
    learned_seq=CASE WHEN ${FINISHED} THEN max_seq ELSE learned_seq END,
    last_completed_reason=CASE WHEN ${FINISHED} THEN CASE WHEN last_completed_at=${NOW} AND last_completed_reason='completed' THEN 'completed' ELSE 'no_signal' END ELSE last_completed_reason END,
    last_completed_at=CASE WHEN ${FINISHED} THEN ${NOW} ELSE last_completed_at END`;

/** A session still at work is learned from once what it holds has waited long enough, so a wait has a beginning. */
export const LEARN_AT_WORK_STEP: SchemaStep = {
  version: NEXT_LEARN_AT_WORK,
  statements: [
    'ALTER TABLE learning_sessions ADD COLUMN waiting_since INTEGER',
    ...TRIGGERS.map(name => `DROP TRIGGER IF EXISTS ${name}`),
    `CREATE TRIGGER IF NOT EXISTS learning_session_quiet_insert AFTER INSERT ON learning_sessions BEGIN
      UPDATE learning_sessions SET quiet_at=${quietAt(PENDING_MINUTES)},
        quiet_generation=(SELECT generation FROM learning_quiet_policy WHERE id=1) ${SAME_ROW}; END`,
    `CREATE TRIGGER IF NOT EXISTS sessions_learning_quiet AFTER UPDATE OF last_received_at,ended_at ON sessions
      WHEN NEW.last_received_at IS NOT OLD.last_received_at OR NEW.ended_at IS NOT OLD.ended_at BEGIN
      UPDATE learning_sessions SET quiet_at=${quietAtSql('NEW', ROW_MINUTES)} ${SAME_ROW}; END`,
    `CREATE TRIGGER IF NOT EXISTS learning_source_quiet AFTER UPDATE OF source_activity_at,waiting_since ON learning_sessions
      WHEN NEW.source_activity_at IS NOT OLD.source_activity_at OR NEW.waiting_since IS NOT OLD.waiting_since BEGIN
      UPDATE learning_sessions SET quiet_at=${quietAt(ROW_MINUTES)} ${SAME_ROW}; END`,
    `CREATE TRIGGER IF NOT EXISTS learning_source_refreshed AFTER UPDATE OF source_activity_at ON learning_sessions
      WHEN NEW.aged_out_at IS NOT NULL AND NEW.source_activity_at>OLD.source_activity_at AND NEW.source_activity_at>${NOW}-${LEARNING_WINDOW_MS} BEGIN
      UPDATE learning_sessions SET aged_out_at=NULL ${SAME_ROW};
      UPDATE learning_sessions SET ${SETTLED} ${SAME_ROW}; END`,
  ],
  retires: retiring('trigger', TRIGGERS, 'The same triggers are rebuilt to hold a session at work to the longest wait.'),
  reaches: [
    ...changing(['learning_sessions'], 'A nullable column: a session takes part from the next turn it publishes, and no stored deadline moves.'),
    ...reaching(['sessions'], 'A receipt moves the deadline no later than the longest wait.'),
  ],
};
