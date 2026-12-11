import { INSTRUCTION_TURN_INDEX, instructionTurnSql } from './documents/turn-edges.js';
import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_INSTRUCTION_TURN_INDEX } from './schema-vNEXT-instruction-turn-index.js';

export const INSTRUCTION_TURN_INDEX_STEP: SchemaStep = {
  version: NEXT_INSTRUCTION_TURN_INDEX,
  statements: [
    `CREATE INDEX IF NOT EXISTS ${INSTRUCTION_TURN_INDEX}
      ON session_prompts (project_id,session_id,generation,created_at,ord,prompt_id)
      WHERE ${instructionTurnSql('session_prompts')}`,
  ],
  reaches: reaching(['session_prompts'], 'Publication seeks the first instruction turn without reading other turn origins.'),
};
