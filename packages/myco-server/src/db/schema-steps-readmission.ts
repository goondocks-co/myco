import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_READMISSION } from './schema-vNEXT-readmission.js';

/** When the owner last brought a person back; null for one who never lost access. A dashboard session made before it is over. */
export const READMISSION_STEP: SchemaStep = {
  version: NEXT_READMISSION,
  statements: ['ALTER TABLE members ADD COLUMN readmitted_at INTEGER'],
  reaches: changing(['members'], 'A member row keeps when the person was last re-admitted, so a dashboard session from before that is refused.'),
};
