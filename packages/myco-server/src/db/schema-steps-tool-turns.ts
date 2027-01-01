import { trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';
import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_TOOL_TURNS } from './schema-vNEXT-tool-turns.js';

const columns = 'project_id,session_id,generation,tool,created_at,ord,prompt_id';
const row = (from: string, tool: string) => `${from}.project_id,${from}.session_id,${from}.generation,${tool},${from}.created_at,${from}.ord,${from}.prompt_id`;
/** The tools a version of a turn's row counts: those its state names, and Myco by the count of calls of its own tools. */
const toolsOf = (turn: 'OLD' | 'NEW') => `SELECT key AS tool FROM json_each(${turn}.tool_state,'$.used') UNION SELECT 'myco' WHERE ${turn}.myco_calls>0`;

/**
 * Which turns used which tool, in the order of turns, so a page of one tool's turns reads only that page. What a turn
 * counts keeps its rows, whichever version of the server writes it.
 */
export const TOOL_TURNS_STEP: SchemaStep = {
  version: NEXT_TOOL_TURNS,
  statements: [
    `CREATE TABLE IF NOT EXISTS session_tool_turns (
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}), session_id TEXT NOT NULL, generation INTEGER NOT NULL,
      tool TEXT NOT NULL, created_at INTEGER NOT NULL, ord INTEGER NOT NULL, prompt_id TEXT NOT NULL,
      PRIMARY KEY (${columns})) WITHOUT ROWID`,
    trigger('session_tool_turns_used', 'session_prompts', 'UPDATE OF myco_calls,tool_state', [
      `DELETE FROM session_tool_turns WHERE project_id=NEW.project_id AND session_id=NEW.session_id AND generation=NEW.generation
        AND tool IN (SELECT tool FROM (${toolsOf('OLD')}) EXCEPT SELECT tool FROM (${toolsOf('NEW')}))
        AND created_at=NEW.created_at AND ord=NEW.ord AND prompt_id=NEW.prompt_id`,
      `INSERT OR IGNORE INTO session_tool_turns(${columns}) SELECT ${row('NEW', 'u.tool')} FROM (${toolsOf('NEW')}) u`,
    ], `NEW.turn_key=NEW.prompt_id AND ((OLD.myco_calls>0) IS NOT (NEW.myco_calls>0)
        OR json_extract(OLD.tool_state,'$.used') IS NOT json_extract(NEW.tool_state,'$.used'))`).sql,
    `INSERT OR IGNORE INTO session_tool_turns(${columns}) SELECT ${row('p', "'myco'")} FROM session_prompts p INDEXED BY idx_session_prompts_myco
      WHERE p.turn_key=p.prompt_id AND p.myco_calls>0`,
  ],
  reaches: reaching(['session_prompts'], 'What a turn counts lists it among the turns that used each tool.'),
};
