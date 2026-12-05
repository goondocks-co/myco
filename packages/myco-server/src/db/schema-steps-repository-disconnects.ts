import type { SchemaStep } from './schema-step.js';
import { NEXT_REPOSITORY_DISCONNECTS } from './schema-vNEXT-repository-disconnects.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';

/** Projects a person disconnected from their repository: Myco does not reconnect them by their remotes. */
export const REPOSITORY_DISCONNECT_STEPS: readonly SchemaStep[] = [{
  version: NEXT_REPOSITORY_DISCONNECTS,
  // A new table the previous release never reads.
  statements: [`CREATE TABLE IF NOT EXISTS project_repository_disconnects (
    project_id TEXT PRIMARY KEY CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
    disconnected_at INTEGER NOT NULL,
    disconnected_by TEXT NOT NULL)`],
}];
