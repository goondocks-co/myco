import { binaryOrder } from '../../read/scope.js';
import { startNamesStarterSql } from '../lineage/columns.js';

export const turnOrderColumns = (alias: string) => [`${alias}.created_at`, `${alias}.ord`, `${alias}.prompt_id`] as const;

export interface TurnOrderKey { createdAt: number; ord: number; promptId: string }
export const compareTurnOrder = (a: TurnOrderKey, b: TurnOrderKey): number =>
  a.createdAt - b.createdAt || a.ord - b.ord || binaryOrder(a.promptId, b.promptId);

/** A session's opening turn, read as `alias`: the first prompt of the given generation that opens a turn. */
export const openingTurnSql = (alias: string, project: string, session: string, generation: string): string =>
  `FROM session_prompts ${alias} INDEXED BY idx_session_prompts_turns
 WHERE ${alias}.project_id=${project} AND ${alias}.session_id=${session} AND ${alias}.generation=${generation}
 AND ${alias}.turn_key=${alias}.prompt_id ORDER BY ${turnOrderColumns(alias).join(',')} LIMIT 1`;

/** A session whose own start recorded the session that started it has its opening turn from another agent; only that turn, and never from a report. */
export const turnOriginSql = (prompt: string): string => `CASE WHEN
 ${prompt}.prompt_id=(SELECT opening.prompt_id ${openingTurnSql('opening', `${prompt}.project_id`, `${prompt}.session_id`, `${prompt}.generation`)})
 AND EXISTS(SELECT 1 FROM sessions launch WHERE launch.project_id=${prompt}.project_id AND launch.session_id=${prompt}.session_id AND ${startNamesStarterSql('launch')})
 THEN 'agent_dispatch' ELSE ${prompt}.origin END`;
