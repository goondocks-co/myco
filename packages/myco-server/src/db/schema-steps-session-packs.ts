import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { LAST_SESSION_PACKS, NEXT_SESSION_PACK_INELIGIBILITY, NEXT_SESSION_PACK_RECHECKS, NEXT_SESSION_PACK_OFF, NEXT_SESSION_PACK_RESTORE, NEXT_SESSION_PACKS } from './schema-vNEXT-session-packs.js';
import { PACK_RECEIPT_RECHECK_INDEX, PACK_RECHECK_INDEX, PACK_VERIFIED_FORMAT_INDEX, sessionPackRecheckSchemaStatements } from './sessions/session-pack-recheck-schema.js';
import { sessionPackSchemaStatements } from './sessions/session-pack-schema.js';

const packReceiptTriggers = [
  'session_pack_receipt_insert', 'session_pack_receipt_insert_ahead',
  'session_pack_receipt_update', 'session_pack_receipt_update_ahead',
];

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
  {
    version: NEXT_SESSION_PACK_RECHECKS,
    statements: sessionPackRecheckSchemaStatements(),
    reaches: reaching(['sessions', 'session_tombstones', 'session_packs'],
      'Receipts behind the pack cursor and tombstones maintain rechecks. The format lookup finds old verified packs.'),
    deploymentIndexes: [
      { index: PACK_RECHECK_INDEX, read: 'The pack job takes the oldest due session rechecks across the Deployment.' },
      { index: PACK_RECEIPT_RECHECK_INDEX, read: 'The pack job drains due backdated receipts across the Deployment.' },
      { index: PACK_VERIFIED_FORMAT_INDEX, read: 'The pack job finds old formats without walking current packs.' },
    ],
  },
  {
    version: NEXT_SESSION_PACK_RESTORE,
    statements: ['ALTER TABLE session_packs ADD COLUMN content_revision INTEGER'],
    reaches: changing(['session_packs'], 'Restored pack bytes retain the revision in their headers independently of the live transition.'),
  },
  {
    version: NEXT_SESSION_PACK_OFF,
    statements: packReceiptTriggers.map(name => `DROP TRIGGER IF EXISTS ${name}`),
    retires: retiring('trigger', packReceiptTriggers, 'Session receipts no longer schedule pack rechecks.'),
  },
];
