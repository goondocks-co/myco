import { turnOriginSql } from './turn-origin.js';
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';
import { liveGenerationSql } from './live-generation.js';
import { ROLLUP_TOOLS, SESSION_OWNER } from '../document-tables.js';

export interface DocumentCountersRow {
  turns: number; user_turns: number; person_entries: number; nested_tools: number; tool_evidence_ready: number;
  prompts: number; instruction_prompts: number; replies: number; tool_calls: number; failed_tools: number; files_edited: number; myco_calls: number; plans: number;
  last_record_at: number | null; first_prompt: string | null; attachments: number;
  script_calls: number; unplaced_tool_calls: number; tools_by_name: string; tools_used: string; tools_with_turns: string;
}

const counters = read<[project: string, session: string], DocumentCountersRow>({ name: 'documentCatalog.counters', sql:
  `WITH totals AS (SELECT COUNT(*) AS turns,COALESCE(SUM(${turnOriginSql('p')}='user'),0) AS user_turns, COALESCE(SUM(tools),0) AS placed_tools,
      COALESCE(SUM(json_extract(tool_state,'$.nested')),0) AS nested_tools,
      COALESCE(MIN(json_extract(tool_state,'$.evidenceReady') IS 1),1) AS tool_evidence_ready FROM session_prompts p
      WHERE project_id=?1 AND session_id=?2 AND generation=${liveGenerationSql('?1', '?2')} AND turn_key=prompt_id)
    SELECT prompts, user_prompts AS instruction_prompts, replies, tool_calls, failed_tools, files_edited, myco_calls, plans, last_record_at, first_prompt,totals.turns,totals.user_turns,totals.nested_tools,totals.tool_evidence_ready,
      tool_calls-totals.placed_tools AS unplaced_tool_calls, COALESCE(script.n,0) AS script_calls,
      CASE WHEN script.n>0 THEN (SELECT json_group_array(json_object('toolName',name,'count',n)) FROM (
        SELECT name,n FROM session_turn_entries e INDEXED BY idx_session_turn_entries_count
        WHERE e.project_id=d.project_id AND e.session_id=d.session_id AND e.generation=d.generation AND e.owner='${SESSION_OWNER}'
          AND e.kind IN ('tool','myco') AND e.kind='tool' ORDER BY e.n DESC,e.name LIMIT ${ROLLUP_TOOLS})) ELSE '[]' END AS tools_by_name,
      (SELECT json_group_object(u.name,u.n) FROM session_turn_entries u
        WHERE u.project_id=d.project_id AND u.session_id=d.session_id AND u.generation=d.generation AND u.owner='${SESSION_OWNER}' AND u.kind='used') AS tools_used,
      (WITH RECURSIVE tools(tool) AS (SELECT MIN(t.tool) FROM session_tool_turns t WHERE t.project_id=d.project_id AND t.session_id=d.session_id AND t.generation=d.generation
          UNION ALL SELECT (SELECT MIN(t.tool) FROM session_tool_turns t WHERE t.project_id=d.project_id AND t.session_id=d.session_id AND t.generation=d.generation AND t.tool>tools.tool)
          FROM tools WHERE tools.tool IS NOT NULL) SELECT json_group_array(tool) FROM tools WHERE tool IS NOT NULL) AS tools_with_turns,
      (SELECT COUNT(*) FROM session_prompts p WHERE p.project_id=d.project_id AND p.session_id=d.session_id AND p.generation=d.generation AND p.origin='user' AND COALESCE(p.claim,'')<>'context') AS person_entries,
      (SELECT COUNT(*) FROM attachments a WHERE a.project_id = d.project_id AND a.session_id = d.session_id) AS attachments
    FROM session_documents d CROSS JOIN totals LEFT JOIN session_turn_entries script
      ON script.project_id=d.project_id AND script.session_id=d.session_id AND script.generation=d.generation
        AND script.owner='${SESSION_OWNER}' AND script.kind='script' AND script.name=''
    WHERE d.project_id = ?1 AND d.session_id = ?2 AND d.state = 'live'` });
const instruction = read<[project: string, session: string], { held: number }>({ name: 'documentCatalog.hasInstruction', sql:
  `SELECT 1 AS held FROM session_documents WHERE project_id = ?1 AND session_id = ?2 AND state = 'live' AND user_prompts > 0` });
interface TurnAnchor { created_at: number; ord: number; card_created_at: number | null; prompt_id: string }
const anchor = read<[project: string, session: string, prompt: string], TurnAnchor>({ name: 'documentCatalog.turnAnchor', sql:
  `SELECT p.created_at,p.ord,c.created_at AS card_created_at,p.prompt_id FROM session_prompts p
      LEFT JOIN turn_cards c ON c.project_id=p.project_id AND c.session_id=p.session_id AND c.turn_key=p.turn_key
      WHERE p.project_id=?1 AND p.session_id=?2 AND p.generation=${liveGenerationSql('?1', '?2')}
        AND p.prompt_id=?3` });

/** A session's live document counters and its attachment count, or null while it has no live document. */
export async function documentCountersRow(db: RelationalStore, project: string, session: string): Promise<DocumentCountersRow | null> {
  const [[row]] = await readSet(db, counters.bind(project, session));
  return row ?? null;
}

/** True when the session's live document holds an instruction. */
export async function liveDocumentHasInstruction(db: RelationalStore, project: string, session: string): Promise<boolean> {
  const [rows] = await readSet(db, instruction.bind(project, session));
  return rows.length > 0;
}

/** Where a prompt of the live document sits in order and in card time, or null when the document holds no such prompt. */
export async function turnAnchor(db: RelationalStore, project: string, session: string, prompt: string): Promise<TurnAnchor | null> {
  const [[row]] = await readSet(db, anchor.bind(project, session, prompt));
  return row ?? null;
}
