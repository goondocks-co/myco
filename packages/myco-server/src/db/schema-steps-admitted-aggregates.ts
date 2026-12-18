import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_ADMITTED_RUN_HOURS, NEXT_ADMITTED_WAIT_HOURS, NEXT_SERVER_AGENTS } from './schema-vNEXT-admitted-aggregates.js';

const WHY = 'The Runs page sums each admitted Project\'s own hours, so hours counted in other Projects add no work.';

/**
 * The hourly run and wait counters are keyed by the hour first, so a window over them reads every Project's rows. Each
 * gains an index that leads with the Project and then the hour; it holds key columns alone, so counting another run in an
 * hour already counted writes no index row. The server's own agents gain an index that holds none of the agents access keys
 * write as, so creating a key writes nothing to it.
 */
export const ADMITTED_AGGREGATES_STEPS: readonly SchemaStep[] = [
  {
    version: NEXT_ADMITTED_RUN_HOURS,
    statements: ['CREATE INDEX IF NOT EXISTS idx_run_hour_project ON run_hour(project_id,hour)'],
    reaches: reaching(['run_hour'], WHY),
  },
  {
    version: NEXT_ADMITTED_WAIT_HOURS,
    statements: ['CREATE INDEX IF NOT EXISTS idx_run_wait_hour_project ON run_wait_hour(project_id,left_hour)'],
    reaches: reaching(['run_wait_hour'], WHY),
  },
  {
    version: NEXT_SERVER_AGENTS,
    statements: ["CREATE INDEX IF NOT EXISTS idx_agents_server ON agents(id) WHERE source <> 'grant'"],
    reaches: reaching(['agents'], 'The agents list reads the server\'s own agents without passing each access key\'s, so keys of other Projects add no work.'),
    deploymentIndexes: [{ index: 'idx_agents_server', read: 'the agents list reads the agents that belong to the server, which no Project owns' }],
  },
];
