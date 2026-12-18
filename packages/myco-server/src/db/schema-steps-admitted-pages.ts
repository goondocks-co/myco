import { reaching, type SchemaStep } from './schema-step.js';
import { activityAt } from './session-dates.js';
import { NEXT_ADMITTED_PAGES } from './schema-vNEXT-admitted-pages.js';

/** The finished-run fields a page may lead by, each beside the Project in its own index. */
const FINISHED_FILTERS = ['error_code', 'runner_id', 'harness', 'task', 'outcome'] as const;

/**
 * A paged list reads each admitted Project's next rows along an index that leads with the Project: the sessions active
 * from a window's start or working now, the finished runs under their first filter, and a runner's claims.
 */
export const ADMITTED_PAGES_STEP: SchemaStep = {
  version: NEXT_ADMITTED_PAGES,
  statements: [
    `CREATE INDEX IF NOT EXISTS idx_sessions_activity_project ON sessions(project_id,${activityAt()},session_id) WHERE holds_content=1`,
    'CREATE INDEX IF NOT EXISTS idx_sessions_working_project ON sessions(project_id,working_since) WHERE working_since IS NOT NULL',
    ...FINISHED_FILTERS.map(filter => `CREATE INDEX IF NOT EXISTS idx_run_finished_project_${filter} ON run_finished(project_id,${filter},at,run_id)`),
    'CREATE INDEX IF NOT EXISTS idx_runner_attempt_project ON agent_run_attempts(runner_id,project_id,claimed_at,attempt_id,run_id)',
  ],
  reaches: reaching(['sessions', 'run_finished', 'agent_run_attempts'], 'A paged list seeks each admitted Project along its own index, so history in other Projects adds no page work.'),
  deploymentIndexes: [
    { index: 'idx_runner_attempt_project', read: 'a runner\'s runs page seeks each admitted Project\'s claims by that runner' },
  ],
};
