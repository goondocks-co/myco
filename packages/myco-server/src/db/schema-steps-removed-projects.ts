import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_REMOVED_PROJECTS } from './schema-vNEXT-removed-projects.js';

/** When an administrator removed a Project, and who. Its row stays, so its id is never another Project's. */
export const REMOVED_PROJECTS_STEP: SchemaStep = {
  version: NEXT_REMOVED_PROJECTS,
  statements: [
    'ALTER TABLE projects ADD COLUMN removed_at INTEGER CHECK (removed_at IS NULL OR archived_at IS NOT NULL)',
    'ALTER TABLE projects ADD COLUMN removed_by TEXT',
  ],
  reaches: changing(['projects'], 'A Project keeps when it was removed and by whom; a removed one stays archived for good.'),
};
