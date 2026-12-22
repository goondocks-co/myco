import { useCallback, useSyncExternalStore } from 'react';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { isServerUpdating } from '../lib/api';

/** Whether a read under way was last told the server is updating; false once the server answers it. */
export function useServerUpdating(): boolean {
  const cache = useQueryClient().getQueryCache();
  return useSyncExternalStore(
    useCallback((changed) => cache.subscribe(notifyManager.batchCalls(changed)), [cache]),
    () => cache.getAll().some(({ state }) => state.fetchStatus !== 'idle' && isServerUpdating(state.fetchFailureReason)),
  );
}
