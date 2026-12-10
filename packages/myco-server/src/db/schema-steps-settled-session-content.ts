import { listedSessionActivityTriggers, restartSessionActivity } from './activity/schema.js';
import { restartKpiSessions } from './insights/kpi-catchup.js';
import { changedKpiContentTriggers, kpiSessionContentTrigger } from './insights/kpi-reconcile.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_SETTLED_SESSION_CONTENT } from './schema-vNEXT-settled-session-content.js';
import { seedSettledContent, withdrawSettledContentTrigger } from './sessions/content.js';
import { listedSessionReceiptIndex } from './sessions/last-receipt.js';

const activityRetires = retiring('trigger', listedSessionActivityTriggers.map(({ name }) => name),
  'The activity feed follows session content and tombstones.');
const kpiRetires = retiring('trigger', changedKpiContentTriggers.map(({ name }) => name),
  'The two measures of session participation follow session content.');
const retires = [...activityRetires, ...kpiRetires];

export const SETTLED_SESSION_CONTENT_STEPS: readonly SchemaStep[] = [{
  version: NEXT_SETTLED_SESSION_CONTENT,
  statements: [
    `CREATE INDEX IF NOT EXISTS ${listedSessionReceiptIndex} ON sessions(project_id,last_received_at,session_id) WHERE holds_content=1`,
    ...retires.map(({ name }) => `DROP TRIGGER IF EXISTS ${name}`),
    ...listedSessionActivityTriggers.map(({ sql }) => sql),
    ...changedKpiContentTriggers.map(({ sql }) => sql),
    kpiSessionContentTrigger.sql,
    withdrawSettledContentTrigger,
    restartSessionActivity,
    restartKpiSessions,
    seedSettledContent,
  ],
  retires,
  reaches: [
    ...reaching(['sessions', 'session_tombstones'], 'Activity and Project receipts read sessions with content.'),
    ...reaching(['session_documents'], 'A settled empty document withdraws its session from the lists.'),
    ...reaching(['session_injections', 'myco_tool_calls'], 'The session and plan-read contributions require content.'),
    ...changing(['projection_catchup'], 'Session keys are reconciled in pages for content, activity and Measures.'),
  ],
}];
