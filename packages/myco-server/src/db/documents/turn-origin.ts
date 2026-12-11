import { launchParentSql } from '../sessions/launch-parent.js';
import { binaryOrder } from '../../read/scope.js';

export const turnOrderColumns = (alias: string) => [`${alias}.created_at`, `${alias}.ord`, `${alias}.prompt_id`] as const;

export interface TurnOrderKey { createdAt: number; ord: number; promptId: string }
export const compareTurnOrder = (a: TurnOrderKey, b: TurnOrderKey): number =>
  a.createdAt - b.createdAt || a.ord - b.ord || binaryOrder(a.promptId, b.promptId);

/** A session's opening turn, read as `alias`: the first prompt of the given generation that opens a turn. */
export const openingTurnSql = (alias: string, project: string, session: string, generation: string): string =>
  `FROM session_prompts ${alias} INDEXED BY idx_session_prompts_turns
 WHERE ${alias}.project_id=${project} AND ${alias}.session_id=${session} AND ${alias}.generation=${generation}
 AND ${alias}.turn_key=${alias}.prompt_id ORDER BY ${turnOrderColumns(alias).join(',')} LIMIT 1`;

/** Launch lineage assigns only the opening turn to another agent. */
export const turnOriginSql = (prompt: string): string => `CASE WHEN
 ${prompt}.prompt_id=(SELECT opening.prompt_id ${openingTurnSql('opening', `${prompt}.project_id`, `${prompt}.session_id`, `${prompt}.generation`)})
 AND EXISTS(SELECT 1 FROM sessions launch WHERE launch.project_id=${prompt}.project_id AND launch.session_id=${prompt}.session_id AND ${launchParentSql('launch', 'any')} IS NOT NULL)
 THEN 'agent_dispatch' ELSE ${prompt}.origin END`;
