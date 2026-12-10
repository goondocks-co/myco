import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_TURN_ORDER } from './schema-vNEXT-turn-order.js';

const indexes = [
  ['idx_session_prompts_turns', 'turn_key = prompt_id'],
  ['idx_session_prompts_user_turns', "turn_key = prompt_id AND origin='user'"],
  ['idx_session_prompts_failed', 'turn_key = prompt_id AND failed_tools > 0'],
  ['idx_session_prompts_myco', 'turn_key = prompt_id AND myco_calls > 0'],
] as const;

export const TURN_ORDER_STEPS: readonly SchemaStep[] = indexes.map(([name, predicate], index) => ({
  version: NEXT_TURN_ORDER + index,
  statements: [
    `DROP INDEX IF EXISTS ${name}`,
    `CREATE INDEX IF NOT EXISTS ${name} ON session_prompts (project_id,session_id,generation,created_at,ord,prompt_id) WHERE ${predicate}`,
  ],
  reaches: reaching(['session_prompts'], 'Top-level prompt reads seek by stored time, stored order at equal times, and prompt id.'),
}));
