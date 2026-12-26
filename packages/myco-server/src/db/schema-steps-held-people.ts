import { trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';
import type { SchemaStep } from './schema-step.js';
import { NEXT_HELD_PEOPLE } from './schema-vNEXT-held-people.js';

/** A person whose machine holds work for a repository of a Project they are not in: when it was first and last refused, and who dismissed it. */
export const HELD_PEOPLE_STEP: SchemaStep = {
  version: NEXT_HELD_PEOPLE,
  statements: [
    `CREATE TABLE IF NOT EXISTS project_held_people (
      member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id) ON DELETE CASCADE,
      first_refused_at INTEGER NOT NULL,
      last_refused_at INTEGER NOT NULL CHECK(last_refused_at>=first_refused_at),
      dismissed_at INTEGER, dismissed_by TEXT,
      PRIMARY KEY(member_id,project_id)) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_project_held_people_project ON project_held_people(project_id)',
    'CREATE INDEX IF NOT EXISTS idx_project_held_people_last ON project_held_people(last_refused_at)',
    ...['INSERT', 'UPDATE', 'DELETE'].map(event => trigger(`change_mark_attention_held_${event.toLowerCase()}`, 'project_held_people', event,
      "UPDATE change_marks SET revision=revision+1 WHERE kind='attention'").sql),
  ],
  deploymentIndexes: [{ index: 'idx_project_held_people_last', read: 'The people refused in the last days, for Needs you, and the rows no longer shown, for the prune.' }],
};
