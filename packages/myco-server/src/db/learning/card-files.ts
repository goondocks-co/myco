import type { RelationalStore } from '../../core/adapters.js';
import { read, rows } from '../index.js';

/** The most of a session's turn cards one read inspects for the files their summaries name. */
export const CARD_FILES_TURNS = 500;

// Bounded on the primary key before any filter, so a session of unsummarized turns costs no more than one of summaries.
const cardFields = read<[project: string, session: string, limit: number], { fields: string | null }>({
  name: 'learningCards.sessionFields', sql: `SELECT fields FROM turn_cards
    WHERE project_id=?1 AND session_id=?2 ORDER BY turn_key LIMIT ?3`,
});

/** The stored summary fields of at most `CARD_FILES_TURNS` of a session's turns, and whether it has more turns than that. */
export async function sessionCardFields(db: RelationalStore, project: string, session: string): Promise<{ fields: string[]; more: boolean }> {
  const found = await rows(db, cardFields.bind(project, session, CARD_FILES_TURNS + 1));
  const fields = found.slice(0, CARD_FILES_TURNS).flatMap((row) => row.fields === null ? [] : [row.fields]);
  return { fields, more: found.length > CARD_FILES_TURNS };
}
