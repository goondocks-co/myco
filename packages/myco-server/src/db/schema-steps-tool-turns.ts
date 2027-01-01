import { trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';
import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_TOOL_TURNS } from './schema-vNEXT-tool-turns.js';

const columns = 'project_id,session_id,generation,tool,created_at,ord,prompt_id';
const row = (from: string) => `${from}.project_id,${from}.session_id,${from}.generation,'myco',${from}.created_at,${from}.ord,${from}.prompt_id`;

/**
 * Which turns used which tool, in the order of turns, so a page of one tool's turns reads only that page. A turn's count
 * of Myco's calls keeps Myco's rows, whichever version of the server writes it.
 */
export const TOOL_TURNS_STEP: SchemaStep = {
  version: NEXT_TOOL_TURNS,
  statements: [
    `CREATE TABLE IF NOT EXISTS session_tool_turns (
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}), session_id TEXT NOT NULL, generation INTEGER NOT NULL,
      tool TEXT NOT NULL, created_at INTEGER NOT NULL, ord INTEGER NOT NULL, prompt_id TEXT NOT NULL,
      PRIMARY KEY (${columns})) WITHOUT ROWID`,
    trigger('session_tool_turns_myco', 'session_prompts', 'UPDATE OF myco_calls', [
      `DELETE FROM session_tool_turns WHERE (${columns})=(${row('NEW')}) AND NEW.myco_calls<=0`,
      `INSERT OR IGNORE INTO session_tool_turns(${columns}) SELECT ${row('NEW')} WHERE NEW.myco_calls>0`,
    ], 'NEW.turn_key=NEW.prompt_id AND (OLD.myco_calls>0) IS NOT (NEW.myco_calls>0)').sql,
    `INSERT OR IGNORE INTO session_tool_turns(${columns}) SELECT ${row('p')} FROM session_prompts p INDEXED BY idx_session_prompts_myco
      WHERE p.turn_key=p.prompt_id AND p.myco_calls>0`,
  ],
  reaches: reaching(['session_prompts'], "A turn's count of Myco's calls lists it among the turns that used Myco."),
};
