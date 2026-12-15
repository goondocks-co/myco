import { uuidv5 } from '../hash.js';
import type { CaptureMask } from '../core/adapters.js';
import { binaryOrder } from './scope.js';

/** What a sub-agent's context record is stored under, before the name that tells it from the session's others. */
const SUBAGENT_CONTEXT = 'cortex:';
const isSubagentContext = (kind: string): boolean => kind.startsWith(SUBAGENT_CONTEXT);

/**
 * How readers see the stored kinds: a sub-agent's name is masked, or withheld while the mask cannot be opened. The
 * mask is opened only when one of them carries a name.
 */
export async function readableKinds(kinds: readonly string[], openMask: () => Promise<CaptureMask | null>): Promise<(kind: string) => string> {
  if (!kinds.some(isSubagentContext)) return kind => kind;
  const mask = await openMask();
  return kind => isSubagentContext(kind) ? SUBAGENT_CONTEXT + (mask === null ? '' : mask(kind.slice(SUBAGENT_CONTEXT.length))) : kind;
}

/**
 * Keys for a session's sub-agent context records that carry no name: a page's cursor names a record by when it was
 * recorded and its place among those of the same millisecond. `kindOf` is null for a key no record has.
 */
export function subagentContextKeys(rows: readonly { kind: string; created_at: number }[]): { keyOf(kind: string): string; kindOf(key: string): string | null } {
  const keys = new Map<string, string>(), kinds = new Map<string, string>(), places = new Map<number, number>();
  for (const { kind, created_at } of [...rows].sort((a, b) => binaryOrder(a.kind, b.kind))) {
    const place = places.get(created_at) ?? 0;
    const key = `${SUBAGENT_CONTEXT}${created_at}.${place}`;
    places.set(created_at, place + 1);
    keys.set(kind, key);
    kinds.set(key, kind);
  }
  return { keyOf: kind => keys.get(kind) ?? kind, kindOf: key => isSubagentContext(key) ? kinds.get(key) ?? null : key };
}

/** Canonical sub-agent identities carried by session-context records. */
export async function subagentContextIdentities<T extends { session_id: string; kind: string }>(rows: readonly T[]) {
  return Promise.all(rows.map(async row => ({ ...row, subagent_id: await uuidv5('subagent', row.session_id, row.kind.slice('cortex:'.length)) })));
}
