import { STORED_KEY_READER_CODES } from '@goondocks/myco-shared/run-diagnostic';
import { loginRetryStatements } from './schema-v694.js';
import { turnSourceFailedTrigger } from './schema-steps-turn-coverage.js';
import { subjectInterruptionTriggers } from './runs/interruptions.js';
import { reportSessionContentIndex, reportSessionRedactionTriggers } from './runs/session-deletion-reports.js';
import { PLAN_RETIREMENT_INDEX, planRetirementPredicate } from './plans/retirement.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_SESSION_DELETION_REACH } from './schema-vNEXT-session-deletion-reach.js';
import { legacyWorkSourceTriggers } from './runs/history-schema.js';
import { runSessionRedactionTriggers, runSubjectTombstonedSql, runTargetDeletedSql, sessionReferenceIndexes } from './sessions/deletion-references.js';

const work = legacyWorkSourceTriggers();

const targetLives = `NOT ${runTargetDeletedSql('NEW')}`;
const interrupted = subjectInterruptionTriggers(`NOT (${runSubjectTombstonedSql('NEW')})`)[0]!;
const source = turnSourceFailedTrigger(" AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE z.project_id=turn_cards.project_id AND z.session_id=turn_cards.session_id)");

export const SESSION_DELETION_REACH_STEPS: readonly SchemaStep[] = [{
  version: NEXT_SESSION_DELETION_REACH,
  statements: [
    "ALTER TABLE session_deletion_jobs ADD COLUMN after_key TEXT NOT NULL DEFAULT ''",
    'ALTER TABLE session_deletion_jobs ADD COLUMN plan_assignments_done INTEGER NOT NULL DEFAULT 0',
    `DROP INDEX ${PLAN_RETIREMENT_INDEX}`,
    `CREATE INDEX IF NOT EXISTS ${PLAN_RETIREMENT_INDEX} ON session_deletion_jobs(project_id,session_id) WHERE ${planRetirementPredicate()}`,
    ...sessionReferenceIndexes(),
    'CREATE INDEX IF NOT EXISTS idx_run_subject_interruptions_session ON run_subject_interruptions(project_id,subject,task)',
    "CREATE INDEX IF NOT EXISTS idx_agent_runs_plan_deletion ON agent_runs(project_id,id) WHERE task='curate-plans'",
    `DROP TRIGGER IF EXISTS ${interrupted.name}`, interrupted.sql,
    'DROP TRIGGER IF EXISTS agent_run_login_retry',
    ...loginRetryStatements(['agent_invalid_key', ...Object.values(STORED_KEY_READER_CODES)], ` AND ${targetLives}`),
    'DROP TRIGGER IF EXISTS turn_source_failed', source,
    ...runSessionRedactionTriggers().map(({ sql }) => sql),
    reportSessionContentIndex,
    ...reportSessionRedactionTriggers().map(({ sql }) => sql),
    'CREATE INDEX IF NOT EXISTS idx_transcript_reread_session ON transcript_reread_jobs(project_id,session_id,id) WHERE session_id IS NOT NULL',
    ...work.flatMap(({ name, sql }) => [`DROP TRIGGER IF EXISTS ${name}`, sql]),
  ],
  retires: [
    ...retiring('index', [PLAN_RETIREMENT_INDEX], 'Plan reads hide contributions from acceptance through the plans phase.'),
    ...retiring('trigger', [...work.map(({ name }) => name), interrupted.name, 'card_run_retry', 'agent_run_login_retry', 'turn_source_failed'], 'Work history clears deleted title-session links while retaining counts and membership.'),
  ],
  reaches: [...changing(['session_deletion_jobs'], 'Plan assignments are walked in run-key order, with a durable checkpoint.'), ...reaching(['agent_runs', 'agent_reports', 'agent_run_events', 'spores', 'work_run_contribution', 'transcript_reread_jobs', 'run_subject_interruptions'],
    'Session deletion seeks references by Project and session. Work history omits deleted title-session links.')],
}];
