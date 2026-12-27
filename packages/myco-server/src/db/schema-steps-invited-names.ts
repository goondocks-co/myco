import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_INVITED_NAMES } from './schema-vNEXT-invited-names.js';

/** What the administrator who made an invitation calls the person it is for, who joins under that name. */
export const INVITED_NAMES_STEP: SchemaStep = {
  version: NEXT_INVITED_NAMES,
  statements: ['ALTER TABLE enrollment_authorities ADD COLUMN invitee_name TEXT'],
  reaches: changing(['enrollment_authorities'], 'An invitation can hold the name of the person it is for.'),
};
