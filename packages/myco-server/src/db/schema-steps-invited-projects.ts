import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_INVITED_PROJECTS } from './schema-vNEXT-invited-projects.js';

/** The projects an invitation puts a new person in, a JSON list of their ids; and what a person accepted when they joined, and when. */
export const INVITED_PROJECTS_STEP: SchemaStep = {
  version: NEXT_INVITED_PROJECTS,
  statements: [
    'ALTER TABLE enrollment_authorities ADD COLUMN invited_projects TEXT',
    'ALTER TABLE members ADD COLUMN accepted_at INTEGER',
    'ALTER TABLE members ADD COLUMN accepted TEXT',
  ],
  reaches: changing(['enrollment_authorities', 'members'], 'An invitation can name projects, and a person can hold what they accepted when they joined.'),
};
