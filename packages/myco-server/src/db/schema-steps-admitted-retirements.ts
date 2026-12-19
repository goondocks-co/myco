import { retiring, type SchemaStep } from './schema-step.js';
import {
  NEXT_RETIRED_ATTEMPT_INDEXES, NEXT_RETIRED_FINISHED_INDEXES, NEXT_RETIRED_PLAN_INDEXES, NEXT_RETIRED_SESSION_INDEXES, NEXT_RETIRED_SPORE_INDEXES,
  NEXT_RETIRED_WORK_INDEXES,
} from './schema-vNEXT-admitted-retirements.js';
import { NEXT_RETIRED_TELEMETRY_INDEXES } from './schema-vNEXT-retire-telemetry-indexes.js';

const retire = (version: number, indexes: readonly string[], reason: string): SchemaStep =>
  ({ version, statements: indexes.map(index => `DROP INDEX IF EXISTS ${index}`), retires: retiring('index', indexes, reason) });

export const ADMITTED_RETIREMENT_STEPS: readonly SchemaStep[] = [
  retire(NEXT_RETIRED_SESSION_INDEXES, ['idx_sessions_listed_project', 'idx_sessions_listed_activity', 'idx_sessions_working'],
    'The session list and the sessions working now seek inside each admitted Project.'),
  retire(NEXT_RETIRED_SPORE_INDEXES, ['idx_spores_created_deployment', 'idx_spores_status_deployment', 'idx_spores_type_deployment'],
    'The spore list seeks inside each admitted Project, whole or narrowed to a status or a type.'),
  retire(NEXT_RETIRED_PLAN_INDEXES, ['idx_plans_across', 'idx_plans_across_status'], 'The plan list seeks inside each admitted Project, whole or narrowed to a status.'),
  retire(NEXT_RETIRED_WORK_INDEXES, ['idx_work_timeline'], 'The Work timeline seeks inside each admitted Project.'),
  retire(NEXT_RETIRED_FINISHED_INDEXES, ['error_code', 'runner_id', 'harness', 'task', 'outcome'].map(filter => `idx_run_finished_${filter}`),
    'The finished runs seek inside each admitted Project under each filter.'),
  retire(NEXT_RETIRED_ATTEMPT_INDEXES, ['idx_runner_attempt_history'], 'A runner\'s newest attempt is the newest of each Project\'s own, read through idx_runner_attempt_project.'),
];

export const RETIRE_TELEMETRY_INDEXES_STEP = retire(
  NEXT_RETIRED_TELEMETRY_INDEXES,
  ['idx_telemetry_resolutions_links', 'idx_telemetry_resolution_newest'],
  'Session lineage uses captured start facts and invocation pages use their own windows.',
);
