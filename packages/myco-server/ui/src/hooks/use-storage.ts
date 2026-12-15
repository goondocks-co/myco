import { useQuery } from '@tanstack/react-query';
import type { StorageAnswer } from '@goondocks/myco-shared/storage-contract';
import { fetchJson } from '../lib/api';
import { live } from '../lib/live';

/** How full the database is, what holds it and when it would reach its limit. */
export function useStorage() {
  return useQuery({
    queryKey: ['storage'],
    queryFn: ({ signal }) => fetchJson<StorageAnswer>('/api/storage', signal),
    ...live<StorageAnswer>({ follows: ['runs', 'sessions', 'attention'] }),
  });
}
