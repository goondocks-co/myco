import type { RelationalStore as hook_placement_import_RelationalStore } from "../../core/adapters.js";
import { hookPage, readableKinds, legacyContextIdentities } from '../hook-placement.js';
import type { MaskedSource } from '../scope.js';
import { legacyContextKinds, unplacedHookRows } from '../../db/sessions/hook-placement.js';
import { binaryOrder as hook_placement_import_binaryOrder } from "../scope.js";
import type { ProjectKey as hook_placement_import_ReadScope } from "../scope.js";

/** The session's sub-agent context records with their canonical sub-agent ids, as the JSON array the placement reads bind. */
async function hook_placement_sessionContextIdentities(db: hook_placement_import_RelationalStore, scope: hook_placement_import_ReadScope, sessionId: string): Promise<string> {
  const kinds = await legacyContextKinds(db, scope.projectId, sessionId);
  return JSON.stringify(await legacyContextIdentities(sessionId, kinds));
}

/** Why a record is on no turn: it names no prompt, or it names one this session's live document does not hold. */
type hook_placement_Placement = 'unnamed' | 'unavailable';

interface hook_placement_UnplacedHookRecord {
  key: string; kind: string; id: string; promptHint: string | null; label: string; createdAt: number; placement: hook_placement_Placement;
}

/** Unplaced records stay visible at session level, in immutable capture order. A sub-agent's record is keyed without its name, which is shown masked. */
async function hook_placement_listUnplacedHookRecords({ db, mask }: MaskedSource, scope: hook_placement_import_ReadScope, sessionId: string, opts: { limit?: number; cursor?: string } = {}) {
  const result = await hookPage('unplaced', { db, project: scope.projectId, session: sessionId }, opts, async window => {
    const identities = await hook_placement_sessionContextIdentities(db, scope, sessionId);
    const sources = await unplacedHookRows(db, { project: scope.projectId, session: sessionId, identities, ...window });
    return sources.flat().sort((a, b) => a.created_at - b.created_at
      || hook_placement_import_binaryOrder(a.record_key, b.record_key));
  });
  const isContext = (row: { record_kind: string }) => row.record_kind === 'session_context';
  const readable = await readableKinds(result.rows.filter(isContext).map(row => row.record_id), mask);
  const rows: hook_placement_UnplacedHookRecord[] = result.rows.map(row => ({
    key: row.record_key, kind: row.record_kind,
    id: isContext(row) ? readable(row.record_id, row.agent_label) : row.record_id, promptHint: row.prompt_hint, label: row.label, createdAt: row.created_at,
    placement: row.prompt_hint === null ? 'unnamed' as const : 'unavailable' as const }));
  return { ...result, rows };
}

export {
  hook_placement_listUnplacedHookRecords,
  hook_placement_sessionContextIdentities,
};
