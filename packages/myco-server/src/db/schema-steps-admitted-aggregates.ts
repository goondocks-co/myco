import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_ADMITTED_RUN_HOURS, NEXT_ADMITTED_WAIT_HOURS } from './schema-vNEXT-admitted-aggregates.js';

const WHY = 'The Runs page sums each admitted Project\'s own hours, so hours counted in other Projects add no work.';

/**
 * The hourly run and wait counters are keyed by the hour first, so a window over them reads every Project's rows. Each
 * gains an index that leads with the Project and then the hour; it holds key columns alone, so counting another run in an
 * hour already counted writes no index row.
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
];
