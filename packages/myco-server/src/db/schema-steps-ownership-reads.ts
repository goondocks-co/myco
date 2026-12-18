import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_PROJECT_LIVE_RECEIPTS, NEXT_PROJECT_RECEIPTS } from './schema-vNEXT-ownership-reads.js';

/**
 * Inside one Project: when each machine and agent last captured, imported sessions included, and when live capture last
 * arrived. A read seeks these in the Projects its reader is admitted to, so a newer capture in another Project neither
 * hides the one they may see nor adds work.
 */
export const OWNERSHIP_READS_STEPS: readonly SchemaStep[] = [
  {
    version: NEXT_PROJECT_RECEIPTS,
    statements: ['CREATE INDEX IF NOT EXISTS idx_sessions_project_receipt ON sessions(project_id,machine_id,agent,last_received_at,session_id)'],
    reaches: reaching(['sessions'], 'Machine pages and Health show when each machine last captured in the Projects their reader may see.'),
  },
  {
    version: NEXT_PROJECT_LIVE_RECEIPTS,
    statements: ['CREATE INDEX IF NOT EXISTS idx_sessions_project_live ON sessions(project_id,last_live_received_at) WHERE last_live_received_at IS NOT NULL'],
    reaches: reaching(['sessions'], 'Today notices new live capture in the Projects its reader may see.'),
  },
];
