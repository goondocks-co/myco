import { instructionOriginSql } from '../document-tables.js';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read, readSet } from '../index.js';
import { titleTurnRevisionSql } from '../sessions/title-coverage.js';
import { turnOrderColumns, turnOriginSql } from './turn-origin.js';
import { binaryOrder } from '../../read/scope.js';

import { TITLE_HEAD_TURNS, TITLE_TAIL_TURNS, TITLE_TAIL_ANY_TURNS, TITLE_MIDDLE_TURNS } from '../../core/titling-params.js';

export interface TitleSnapshot { generation: number; instructionPrompts: number; materialAt: number; throughTurnKey: string; throughTurnRevision: number; turnCount: number; agent: string | null; personTurns: number }
const snapshot = read<[project: string, session: string], TitleSnapshot>({ name: 'titleMaterial.snapshot', sql: `
  SELECT d.generation,d.user_prompts AS instructionPrompts,s.last_received_at AS materialAt,d.open_turn_key AS throughTurnKey,${titleTurnRevisionSql('d')} AS throughTurnRevision,s.agent,
    (SELECT COUNT(*) FROM session_prompts p WHERE p.project_id=d.project_id AND p.session_id=d.session_id AND p.generation=d.generation AND p.turn_key=p.prompt_id) AS turnCount,
    (SELECT COUNT(*) FROM session_prompts p WHERE p.project_id=d.project_id AND p.session_id=d.session_id AND p.generation=d.generation AND p.turn_key=p.prompt_id AND ${turnOriginSql('p')}='user') AS personTurns
  FROM session_documents d JOIN sessions s ON s.project_id=d.project_id AND s.session_id=d.session_id
  WHERE d.project_id=?1 AND d.session_id=?2 AND d.state='live'` });
const origin = turnOriginSql('session_prompts');
const columns = turnOrderColumns('session_prompts');
const turnKeySql = `(${columns.join(',')})`;
interface TitleTurn { promptId: string; createdAt: number; ord: number; preview: string; origin: string }
type Generation = [project: string, session: string, generation: number];
const turnSelection = `SELECT prompt_id AS promptId,created_at AS createdAt,ord,preview,${origin} AS origin FROM session_prompts INDEXED BY idx_session_prompts_turns
  WHERE project_id=?1 AND session_id=?2 AND generation=?3 AND turn_key=prompt_id`;
const selection = (direction: 'ASC' | 'DESC', origins: 'instruction' | 'all') => read<[...Generation, limit: number], TitleTurn>({
  name: `titleMaterial.${direction}.${origins}`, sql: `${turnSelection}
    ${origins === 'instruction' ? `AND ${instructionOriginSql(`(${origin})`)}` : ''}
    ORDER BY ${columns.map(column => `${column} ${direction}`).join(',')} LIMIT ?4`,
});
const ascending = selection('ASC', 'instruction'), descending = selection('DESC', 'instruction'), latest = selection('DESC', 'all');
const middle = read<[...Generation, afterAt: number, afterOrd: number, afterId: string, beforeAt: number, beforeOrd: number, beforeId: string], TitleTurn>({
  name: 'titleMaterial.middle', sql: `${turnSelection}
    AND ${turnKeySql}>(?4,?5,?6) AND ${turnKeySql}<(?7,?8,?9)
    ORDER BY ${columns.join(',')} LIMIT 1`,
});
const turnOrder = (a: TitleTurn, b: TitleTurn) => a.createdAt - b.createdAt || a.ord - b.ord || binaryOrder(a.promptId, b.promptId);
export const titleMaterialSnapshot = (db: RelationalStore, project: string, session: string) => first(db, snapshot.bind(project, session));

/** Head, tail and evenly spaced middle seeks are bounded independently of session length. The tail holds the session's last turns whoever opened them, then its last instruction turns, then more of its last turns when instruction turns run short. */
export async function titleMaterialTurns(db: RelationalStore, project: string, session: string, held: TitleSnapshot) {
  const generation: Generation = [project, session, held.generation];
  const [head, recent, instructions] = await readSet(db, ascending.bind(...generation, TITLE_HEAD_TURNS),
    latest.bind(...generation, TITLE_TAIL_TURNS), descending.bind(...generation, TITLE_TAIL_TURNS));
  const closing = [
    ...recent.slice(0, TITLE_TAIL_ANY_TURNS),
    ...instructions,
    ...recent,
  ];
  const tail = [...new Map(closing.map(r => [r.promptId, r])).values()].slice(0, TITLE_TAIL_TURNS).sort((a, b) => turnOrder(b, a));
  const full = new Set([...head, ...tail].map(r => r.promptId));
  const selected = new Map([...head, ...tail].map(r => [r.promptId, r]));
  const from = head.at(-1), to = tail.at(-1);
  if (from !== undefined && to !== undefined && turnOrder(from, to) < 0) {
    for (let i = 1; i <= TITLE_MIDDLE_TURNS; i++) {
      const at = Math.ceil(from.createdAt + (to.createdAt - from.createdAt) * i / (TITLE_MIDDLE_TURNS + 1));
      const [ord, id] = at === from.createdAt ? [from.ord, from.promptId] as const : [0, ''] as const;
      const row = await first(db, middle.bind(...generation, at, ord, id, to.createdAt, to.ord, to.promptId));
      if (row !== null) selected.set(row.promptId, row);
    }
  }
  return [...selected.values()].sort(turnOrder).map(r => ({ ...r, full: full.has(r.promptId) }));
}
