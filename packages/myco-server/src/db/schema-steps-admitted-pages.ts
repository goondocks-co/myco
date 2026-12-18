import { reaching, type SchemaStep } from './schema-step.js';
import { activityAt } from './session-dates.js';
import { LAST_ADMITTED_PAGES, NEXT_ADMITTED_FINISHED_RUNS, NEXT_ADMITTED_PAGES } from './schema-vNEXT-admitted-pages.js';
import { FACT_FILTERS, type FactFilter } from './runs/run-hours.js';
import { NEXT_FINISHED_RUN_INDEX } from './schema-vNEXT-finished-run-indexes.js';

const WHY = 'A paged list seeks each admitted Project along its own index, so history in other Projects adds no page work.';

const finishedIndex = (filter: FactFilter, version: number): SchemaStep => ({
  version,
  statements: [`CREATE INDEX IF NOT EXISTS idx_run_finished_project_${filter} ON run_finished(project_id,${filter},at,run_id)`],
  reaches: reaching(['run_finished'], WHY),
});

export const FINISHED_RUN_INDEX_STEPS = FACT_FILTERS.slice(1).map((filter, i) => finishedIndex(filter, NEXT_FINISHED_RUN_INDEX + i));

/**
 * A paged list reads each admitted Project's next rows along an index that leads with the Project: the sessions active
 * from a window's start or working now, the finished runs under their first filter, and a runner's claims. Each finished-run
 * index builds in a separate step.
 */
export const ADMITTED_PAGES_STEPS: readonly SchemaStep[] = [
  {
    version: NEXT_ADMITTED_PAGES,
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_sessions_activity_project ON sessions(project_id,${activityAt()},session_id) WHERE holds_content=1`,
      'CREATE INDEX IF NOT EXISTS idx_sessions_working_project ON sessions(project_id,working_since) WHERE working_since IS NOT NULL',
    ],
    reaches: reaching(['sessions'], WHY),
  },
  finishedIndex(FACT_FILTERS[0], NEXT_ADMITTED_FINISHED_RUNS),
  {
    version: LAST_ADMITTED_PAGES,
    statements: ['CREATE INDEX IF NOT EXISTS idx_runner_attempt_project ON agent_run_attempts(runner_id,project_id,claimed_at,attempt_id,run_id)'],
    reaches: reaching(['agent_run_attempts'], WHY),
    deploymentIndexes: [
      { index: 'idx_runner_attempt_project', read: 'a runner\'s runs page seeks each admitted Project\'s claims by that runner' },
    ],
  },
];
