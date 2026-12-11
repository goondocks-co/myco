import { NEXT_SETUP_COMPLETION } from './schema-vNEXT-setup-completion.js';
import { changing, type SchemaStep } from './schema-step.js';

/** When Get started was first complete: the Deployment's steps on its own row, a member's on the member's row. */
export const SETUP_COMPLETION_STEP: SchemaStep = {
  version: NEXT_SETUP_COMPLETION,
  statements: [
    'ALTER TABLE deployment_ownership ADD COLUMN setup_completed_at INTEGER',
    'ALTER TABLE members ADD COLUMN setup_completed_at INTEGER',
  ],
  reaches: changing(['deployment_ownership', 'members'], 'Get started is recorded complete once, for the Deployment and for each member.'),
};
