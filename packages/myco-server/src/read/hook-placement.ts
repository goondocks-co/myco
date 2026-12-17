import { canonicalSubagentId } from '@goondocks/myco-shared/record-identity';
import { DELEGATION_PREFIX } from '@goondocks/myco-shared/recall';
import { uuidv5 } from '../hash.js';
import { subagentKindsAt } from '../db/sessions/hook-placement.js';
import type { CaptureMask, RelationalStore } from '../core/adapters.js';
import { keysetPage, page, type Page } from './scope.js';

/** What a sub-agent's context record is stored under, before the name that tells it from the session's others. */
const SUBAGENT_CONTEXT = 'cortex:';
const isSubagentContext = (kind: string): boolean => kind.startsWith(SUBAGENT_CONTEXT) || kind.startsWith(DELEGATION_PREFIX);

/**
 * How readers see the stored kinds: a sub-agent's name is masked, or withheld while the mask cannot be opened. The
 * mask is opened only when one of them carries a name.
 */
export async function readableKinds(kinds: readonly string[], openMask: () => Promise<CaptureMask | null>): Promise<(kind: string, label: string | null) => string> {
  if (!kinds.some(isSubagentContext)) return kind => kind;
  const mask = await openMask();
  return (kind, label) => {
    if (!isSubagentContext(kind)) return kind;
    const name = kind.startsWith(DELEGATION_PREFIX) ? label ?? '' : kind.slice(SUBAGENT_CONTEXT.length);
    return SUBAGENT_CONTEXT + (mask === null ? '' : mask(name));
  };
}

const SESSION_CONTEXT = 'session_context:';

/** Both stored delegation formats use the full kind as the immutable input to the public row key. */
async function delegationKey(session: string, kind: string) {
  return DELEGATION_PREFIX + await canonicalSubagentId(uuidv5, session, kind);
}

/** Resolve delegation keys only within the anchor millisecond. The inclusive seek checks membership in this collection. */
export async function hookPage<T extends { created_at: number; record_key: string }>(
  collection: 'context' | 'unplaced',
  scope: { db: RelationalStore; project: string; session: string },
  opts: { cursor?: string; limit?: number },
  load: (window: { after: { createdAt: number; id: string } | null; limit: number }) => Promise<T[]>,
): Promise<Page<T> & { stale?: true }> {
  const prefix = collection + '.2:';
  const source = collection === 'unplaced' ? SESSION_CONTEXT : '';
  const delegation = (id: string) => id.startsWith(source) && isSubagentContext(id.slice(source.length));
  const stale = { stale: true, rows: [], cursor: null } as const;
  const paging = keysetPage(opts);
  if (!paging || (paging.after && !paging.after.id.startsWith(prefix))) return stale;
  const after = paging.after && { createdAt: paging.after.createdAt, id: paging.after.id.slice(prefix.length) };
  if (after && delegation(after.id)) {
    const kinds = await subagentKindsAt(scope.db, scope.project, scope.session, after.createdAt);
    const keys = await Promise.all(kinds.map(({ kind }) => delegationKey(scope.session, kind)));
    const anchor = kinds[keys.indexOf(after.id.slice(source.length))];
    if (!anchor) return stale;
    after.id = source + anchor.kind;
  }
  const rows = await load({ after, limit: paging.limit + (after ? 2 : 1) });
  if (after) {
    const anchor = rows.shift();
    if (anchor?.created_at !== after.createdAt || anchor.record_key !== after.id) return stale;
  }
  const visible = await Promise.all(rows.slice(0, paging.limit + 1).map(async row => {
    if (!delegation(row.record_key)) return row;
    const key = await delegationKey(scope.session, row.record_key.slice(source.length));
    return { ...row, record_key: source + key };
  }));
  return page(visible, paging.limit, row => ({ createdAt: row.created_at, id: prefix + row.record_key }));
}

/** Masked historical labels have no recoverable delegation identity. */
export async function legacyContextIdentities(sessionId: string, rows: readonly { kind: string }[]) {
  return Promise.all(rows.map(async ({ kind }) => {
    const original = kind.slice(SUBAGENT_CONTEXT.length);
    return { kind, subagent_id: original.includes('*') ? null : await canonicalSubagentId(uuidv5, sessionId, original) };
  }));
}
