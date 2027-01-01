import { useQuery } from '@tanstack/react-query';
import { fetchJson } from '../lib/api';
import type { StatusResponse, WorkerStatus } from '../lib/wire';
import { live } from '../lib/live';

/** `/api/status`, read again whenever runs, capture, the runners or what the viewer's own machines report move. */
export function useStatus(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['status'],
    enabled: options.enabled,
    queryFn: ({ signal }) => fetchJson<StatusResponse>('/api/status', signal),
    ...live<StatusResponse>({ follows: ['runs', 'sessions', 'fleet', 'mine'] }),
  });
}

/** The worker record, or nothing. A refresh that failed answers nothing: the last answer it gave is not current. */
export function useWorkerFleet(): WorkerStatus | undefined {
  const status = useStatus();
  return status.error === null && status.data?.workers?.available === true ? status.data.workers : undefined;
}
