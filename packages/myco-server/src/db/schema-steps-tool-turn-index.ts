import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_TOOL_TURN_INDEX } from './schema-vNEXT-tool-turn-index.js';

const indexes = retiring('index', ['idx_session_prompts_myco'], 'The turns that used Myco are read from session_tool_turns, as those of every other tool.');

export const TOOL_TURN_INDEX_STEP: SchemaStep = {
  version: NEXT_TOOL_TURN_INDEX,
  statements: indexes.map(({ name }) => `DROP INDEX IF EXISTS ${name}`),
  retires: indexes,
};
