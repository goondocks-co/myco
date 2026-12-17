import type { RelationalStore as hook_placement_import_RelationalStore } from "../../core/adapters.js";
import { readableKinds, subagentContextIdentities, subagentContextKeys } from '../hook-placement.js';
import type { MaskedSource } from '../scope.js';
import { subagentContextKinds, unplacedHookRows } from '../../db/sessions/hook-placement.js';
import { binaryOrder as hook_placement_import_binaryOrder } from "../scope.js";
import { clampLimit as hook_placement_import_clampLimit, decodeCursor as hook_placement_import_decodeCursor } from "../scope.js";
import { page as hook_placement_import_page } from "../scope.js";
import type { ProjectKey as hook_placement_import_ReadScope } from "../scope.js";

/** The session's sub-agent context records with their canonical sub-agent ids, as the JSON array the placement reads bind. */
async function hook_placement_sessionContextIdentities(db: hook_placement_import_RelationalStore, scope: hook_placement_import_ReadScope, sessionId: string): Promise<string> {
  const kinds = await subagentContextKinds(db, scope.projectId, sessionId);
  return JSON.stringify(await subagentContextIdentities(kinds));
}

/** Why a record is on no turn: it names no prompt, or it names one this session's live document does not hold. */
type hook_placement_Placement = 'unnamed' | 'unavailable';

interface hook_placement_UnplacedHookRecord {
  key: string; kind: string; id: string; promptHint: string | null; label: string; createdAt: number; placement: hook_placement_Placement;
}

const SESSION_CONTEXT_KEY = 'session_context:';

/** Unplaced records stay visible at session level, in immutable capture order. A sub-agent's record is keyed without its name, which is shown masked. */
async function hook_placement_listUnplacedHookRecords({ db, mask }: MaskedSource, scope: hook_placement_import_ReadScope, sessionId: string, opts: { limit?: number; cursor?: string } = {}) {
  const limit = hook_placement_import_clampLimit(opts.limit);
  const named = opts.cursor === undefined ? null : hook_placement_import_decodeCursor(opts.cursor);
  const kinds = await subagentContextKinds(db, scope.projectId, sessionId);
  const keys = subagentContextKeys(kinds);
  const inContext = named?.id.startsWith(SESSION_CONTEXT_KEY) === true;
  const afterKind = inContext ? keys.kindOf(named!.id.slice(SESSION_CONTEXT_KEY.length)) : null;
  if ((opts.cursor !== undefined && named === null) || (inContext && afterKind === null)) return { rows: [], cursor: null };
  const after = inContext ? { createdAt: named!.createdAt, id: SESSION_CONTEXT_KEY + afterKind } : named;
  const identities = JSON.stringify(await subagentContextIdentities(kinds));
  const sources = await unplacedHookRows(db, { project: scope.projectId, session: sessionId, identities, after, limit: limit + 1 });
  const results = sources.flat().sort((a, b) => a.created_at - b.created_at
    || hook_placement_import_binaryOrder(a.record_key, b.record_key));
  const isContext = (row: { record_kind: string }) => row.record_kind === 'session_context';
  const readable = await readableKinds(results.filter(isContext).map(row => row.record_id), mask);
  const rows: hook_placement_UnplacedHookRecord[] = results.map(row => ({
    key: isContext(row) ? SESSION_CONTEXT_KEY + keys.keyOf(row.record_id) : row.record_key, kind: row.record_kind,
    id: isContext(row) ? readable(row.record_id, row.agent_label) : row.record_id, promptHint: row.prompt_hint, label: row.label, createdAt: row.created_at,
    placement: row.prompt_hint === null ? 'unnamed' as const : 'unavailable' as const }));
  return hook_placement_import_page(rows, limit, row => ({ createdAt: row.createdAt, id: row.key }));
}

export {
  hook_placement_listUnplacedHookRecords,
  hook_placement_sessionContextIdentities,
};
