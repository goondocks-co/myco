import { reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_SESSION_DELETION_REACH } from './schema-vNEXT-session-deletion-reach.js';
import { workSourceTriggers } from './runs/history-schema.js';
import { runSessionRedactionTriggers, sessionReferenceIndexes } from './sessions/deletion-references.js';

const work = workSourceTriggers();

export const SESSION_DELETION_REACH_STEPS: readonly SchemaStep[] = [{
  version: NEXT_SESSION_DELETION_REACH,
  statements: [
    ...sessionReferenceIndexes(),
    ...runSessionRedactionTriggers().map(({ sql }) => sql),
    'CREATE INDEX IF NOT EXISTS idx_transcript_reread_session ON transcript_reread_jobs(project_id,session_id,id) WHERE session_id IS NOT NULL',
    ...work.flatMap(({ name, sql }) => [`DROP TRIGGER IF EXISTS ${name}`, sql]),
  ],
  retires: retiring('trigger', work.map(({ name }) => name), 'Work history clears deleted title-session links while retaining counts and membership.'),
  reaches: reaching(['agent_runs', 'agent_run_events', 'spores', 'work_run_contribution', 'transcript_reread_jobs'],
    'Session deletion seeks references by Project and session. Work history omits deleted title-session links.'),
}];
