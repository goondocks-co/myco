import { binaryOrder } from '../../read/scope.js';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';
import { openedByAnotherSql } from '../lineage/columns.js';

export const turnOrderColumns = (alias: string) => [`${alias}.created_at`, `${alias}.ord`, `${alias}.prompt_id`] as const;

export interface TurnOrderKey { createdAt: number; ord: number; promptId: string }
export const compareTurnOrder = (a: TurnOrderKey, b: TurnOrderKey): number =>
  a.createdAt - b.createdAt || a.ord - b.ord || binaryOrder(a.promptId, b.promptId);

/** A session's opening turn, read as `alias`: the first prompt of the given generation that opens a turn. */
export const openingTurnSql = (alias: string, project: string, session: string, generation: string): string =>
  `FROM session_prompts ${alias} INDEXED BY idx_session_prompts_turns
 WHERE ${alias}.project_id=${project} AND ${alias}.session_id=${session} AND ${alias}.generation=${generation}
 AND ${alias}.turn_key=${alias}.prompt_id ORDER BY ${turnOrderColumns(alias).join(',')} LIMIT 1`;

/** The opening turn of a session that another one opened is from another agent; only that turn, and never from a report. */
export const turnOriginSql = (prompt: string): string => `CASE WHEN
 ${prompt}.prompt_id=(SELECT opening.prompt_id ${openingTurnSql('opening', `${prompt}.project_id`, `${prompt}.session_id`, `${prompt}.generation`)})
 AND EXISTS(SELECT 1 FROM sessions launch WHERE launch.project_id=${prompt}.project_id AND launch.session_id=${prompt}.session_id AND ${openedByAnotherSql('launch')})
 THEN 'agent_dispatch' ELSE ${prompt}.origin END`;

const openedTurn = read<[project: string, session: string, generation: number], { prompt_id: string | null }>({ name: 'turnOrigin.openedByAnother', sql:
  `SELECT (SELECT opening.prompt_id ${openingTurnSql('opening', '?1', '?2', '?3')}) AS prompt_id
    FROM sessions s WHERE s.project_id=?1 AND s.session_id=?2 AND ${openedByAnotherSql('s')}` });
/** The opening turn of a generation when another session opened this one, else null. */
export const turnOpenedByAnother = async (db: RelationalStore, of: { project: string; session: string; generation: number }): Promise<string | null> =>
  (await first(db, openedTurn.bind(of.project, of.session, of.generation)))?.prompt_id ?? null;
