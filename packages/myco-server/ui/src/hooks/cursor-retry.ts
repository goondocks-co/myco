import { useEffect } from 'react';
import { hashKey, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { SearchRefusal } from '@goondocks/myco-shared/search-types';
import { ApiError } from '../lib/api';
import { SESSION_READS } from './session-reads';

/** A named cursor expiry discards the whole versioned page set and refreshes its metadata. */
export async function retryCursorRead(client: QueryClient, key: QueryKey, error: unknown, retry: () => unknown) {
  if (!(error instanceof ApiError) || error.code !== 'stale_cursor') { retry(); return; }
  await client.cancelQueries({ queryKey: key, exact: true });
  if (SESSION_READS.some(read => read === key[0])) {
    const parents: QueryKey[] = [['session', key[1], key[2]]];
    if (key[0] === 'turn' && key[4] === 'collection') parents.push(key.slice(0, 4));
    await Promise.all(parents.map(queryKey => client.invalidateQueries({ queryKey, exact: true, refetchType: 'all' })));
  }
  await client.resetQueries({ queryKey: key, exact: true });
}

/** A search's refusals of a page past the first: its pages expired, or its cursor is not one this search returns. */
const REFUSED_CONTINUATIONS: readonly unknown[] = ['cursor_expired', 'cursor_foreign'] satisfies SearchRefusal['code'][];

/**
 * Starts a search again from page one, by itself, when the server refuses the page that continued it. `firstPage` is the
 * key page one is read under, and `leave` drops the refused cursor where the view holds one. Answers whether the read's
 * error is such a refusal: the restart settles it, so no view shows it.
 */
export function useSearchRestart(continued: boolean, error: unknown, firstPage: QueryKey, leave?: () => void): boolean {
  const client = useQueryClient();
  const refused = continued && error instanceof ApiError && REFUSED_CONTINUATIONS.includes(error.reasonCode);
  useEffect(() => {
    if (!refused) return;
    leave?.();
    void client.resetQueries({ queryKey: firstPage, exact: true });
  }, [refused, client, hashKey(firstPage)]);
  return refused;
}
