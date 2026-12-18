import { changed, trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';
import { builtOn, reaching, type SchemaStep } from './schema-step.js';
import { NEXT_PROJECT_CHANGE_MARKS } from './schema-vNEXT-project-change-marks.js';

const RUN = ['status', 'held_by', 'completed_at'];
const QUEUE = ['queued_count', 'oldest_run_id', 'oldest_queued_at', 'hold_reason', 'hold_since'];
const PLAN = ['project_id', 'plan_key', 'session_id', 'event_id', 'machine_id', 'title', 'content', 'blob_key', 'content_hash', 'status', 'origin_path', 'created_at', 'updated_at',
  'token_id', 'received_at', 'prompt_id', 'updated_by', 'source'];

type Kind = 'runs' | 'plans' | 'sessions';
const move = (kind: Kind, row: 'OLD' | 'NEW') => `INSERT INTO project_change_marks(project_id,${kind}) VALUES(${row}.project_id,1)
  ON CONFLICT(project_id) DO UPDATE SET ${kind}=${kind}+1`;
const written = (name: string, table: string, kind: Kind, columns: readonly string[], of = '') => [
  trigger(`${name}_insert`, table, 'INSERT', move(kind, 'NEW')).sql,
  trigger(`${name}_update`, table, `UPDATE${of}`, move(kind, 'NEW'), changed(columns)).sql,
  trigger(`${name}_delete`, table, 'DELETE', move(kind, 'OLD')).sql,
];

const TRIGGERS = [
  ...written('project_mark_runs', 'agent_runs', 'runs', RUN, ` OF ${RUN.join(',')}`),
  ...written('project_mark_queue', 'task_runtime', 'runs', QUEUE),
  ...written('project_mark_plans', 'plans', 'plans', PLAN),
  trigger('project_mark_publication', 'session_documents', 'UPDATE OF published_revision', move('sessions', 'NEW'), changed(['published_revision'])).sql,
];

/** A finished run of each Project by the runner that held it, written once, as the run ends. */
const RUNNER_FINISHED = `CREATE INDEX IF NOT EXISTS idx_agent_runs_runner_finished ON agent_runs(project_id,leased_runner_id,status,completed_at,id)
  WHERE leased_runner_id IS NOT NULL AND (status='completed' OR status='failed')`;

/**
 * One row per Project counting the changes to its runs and queue, its plans and its published documents, moved in the
 * commit that makes the change. Each trigger fires exactly where the one that moves the server's own revision does, so
 * a person's page refreshes for what moved in the Projects they may see and for nothing else. The index finds a runner's
 * newest completed and failed run in each of those Projects.
 */
export const PROJECT_CHANGE_MARKS_STEP: SchemaStep = {
  version: NEXT_PROJECT_CHANGE_MARKS,
  statements: [
    `CREATE TABLE IF NOT EXISTS project_change_marks(project_id TEXT NOT NULL PRIMARY KEY CHECK (${PROJECT_ID_GRAMMAR}),
      runs INTEGER NOT NULL DEFAULT 0,plans INTEGER NOT NULL DEFAULT 0,sessions INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
    ...TRIGGERS,
    RUNNER_FINISHED,
  ],
  reaches: reaching([...new Set(TRIGGERS.map(builtOn))], 'A change to a Project’s runs, queue, plans or published documents moves that Project’s own counter, and a runner’s last run is found inside one Project.'),
};
