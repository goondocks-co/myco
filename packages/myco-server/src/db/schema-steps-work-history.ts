import { legacyWorkSourceTriggers, WORK_HISTORY_EMPTY_SEED_SQL, WORK_HISTORY_READY_TRIGGER, workSourceTriggers } from './runs/history-schema.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_WORK_HISTORY } from './schema-vNEXT-work-history.js';

const replaced = legacyWorkSourceTriggers().map(({ name }) => name);

export const WORK_HISTORY_STEP: SchemaStep = {
  version: NEXT_WORK_HISTORY,
  statements: [
    ...replaced.map(name => `DROP TRIGGER IF EXISTS ${name}`),
    ...workSourceTriggers().map(({ sql }) => sql),
    WORK_HISTORY_READY_TRIGGER.sql,
    ...WORK_HISTORY_EMPTY_SEED_SQL,
  ],
  retires: retiring('trigger', replaced, 'Work history includes the retained agent tasks and their recorded output.'),
  reaches: [
    ...reaching(['agent_runs', 'agent_run_events', 'resolution_events', 'spores'], 'Work history follows run and output writes.'),
    ...changing(['projection_catchup'], 'An empty store already has complete run history. Readiness moves the runs mark.'),
  ],
};
