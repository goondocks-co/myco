import { changing, reaching, type SchemaStep } from './schema-step.js';
import { LAST_SESSION_PACKS, NEXT_SESSION_PACK_INELIGIBILITY, NEXT_SESSION_PACKS } from './schema-vNEXT-session-packs.js';
import { sessionPackSchemaStatements } from './sessions/session-pack-schema.js';

export const SESSION_PACK_STEPS: readonly SchemaStep[] = [
  {
    version: NEXT_SESSION_PACKS,
    statements: sessionPackSchemaStatements(),
    reaches: reaching(['session_turn_entries', 'session_turn_totals', 'session_documents'],
      'Turn statistics writes and document generation changes invalidate the session pack in the same transaction.'),
    deploymentIndexes: [{ index: 'idx_session_packs_work', read: 'The pack job seeks stale or unfinished work without reading settled packs.' }],
  },
  {
    version: LAST_SESSION_PACKS,
    statements: ['CREATE INDEX IF NOT EXISTS idx_sessions_pack_due ON sessions(last_received_at,project_id,session_id)'],
    reaches: reaching(['sessions'], 'Pack discovery pages idle sessions in member receipt order.'),
    deploymentIndexes: [{ index: 'idx_sessions_pack_due', read: 'The pack job seeks sessions idle past the raw window in receipt order.' }],
  },
  {
    version: NEXT_SESSION_PACK_INELIGIBILITY,
    statements: ['ALTER TABLE session_packs ADD COLUMN ineligible_since INTEGER'],
    reaches: changing(['session_packs'], 'A held pack records when the job first committed its ineligibility.'),
  },
];
