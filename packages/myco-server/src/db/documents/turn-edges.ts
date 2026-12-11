import { instructionOriginSql } from '../document-tables.js';
import { turnOrderColumns } from './turn-origin.js';

export const INSTRUCTION_TURN_INDEX = 'idx_session_prompts_instruction_turns';
export const instructionTurnSql = (alias: string) =>
  `${alias}.turn_key=${alias}.prompt_id AND ${alias}.claim IS NOT 'context' AND ${instructionOriginSql(`${alias}.origin`)}`;

export interface DocumentTurnEdges {
  first_instruction_turn: string | null;
  latest_turn: string | null;
}

/** The first instruction and last turn of the document's current generation, each read by an ordered seek. */
export function documentTurnEdgesSql(document: string): string {
  const seek = (first: boolean) => {
    const order = turnOrderColumns('p').map(column => `${column} ${first ? 'ASC' : 'DESC'}`).join(',');
    const preview = first ? ",'preview',p.preview" : '';
    return `(SELECT json_object('createdAt',p.created_at,'ord',p.ord,'promptId',p.prompt_id${preview})
      FROM session_prompts p INDEXED BY ${first ? INSTRUCTION_TURN_INDEX : 'idx_session_prompts_turns'}
      WHERE p.project_id=${document}.project_id AND p.session_id=${document}.session_id AND p.generation=${document}.generation
        AND ${first ? instructionTurnSql('p') : 'p.turn_key=p.prompt_id'}
      ORDER BY ${order} LIMIT 1)`;
  };
  return `${seek(true)} AS first_instruction_turn,${seek(false)} AS latest_turn`;
}
