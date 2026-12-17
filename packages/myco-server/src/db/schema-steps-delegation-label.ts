import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_DELEGATION_LABEL } from './schema-vNEXT-delegation-label.js';

export const DELEGATION_LABEL_STEP: SchemaStep = {
  version: NEXT_DELEGATION_LABEL,
  statements: [
    'ALTER TABLE session_injections ADD COLUMN agent_label TEXT',
  ],
  reaches: changing(['session_injections'], 'The display label is independent of the delegation receipt key.'),
};
