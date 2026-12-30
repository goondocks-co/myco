import { useQuery } from '@tanstack/react-query';
import type { SignalsAnswer } from '@goondocks/myco-shared/signals';
import { fetchJson } from '../lib/api';
import { live } from '../lib/live';

/**
 * The open signals of the server, or of one project's repository. The route is an admin's, so the read waits, unasked,
 * until `enabled` says the viewer is one.
 */
export function useSignals({ enabled, projectId }: { enabled: boolean; projectId?: string }) {
  return useQuery({
    queryKey: projectId === undefined ? ['signals'] : ['signals', projectId],
    queryFn: ({ signal }) => fetchJson<SignalsAnswer>(projectId === undefined ? '/api/signals' : `/api/signals?project=${encodeURIComponent(projectId)}`, signal),
    enabled,
    ...live<SignalsAnswer>({ follows: ['runs', 'sessions', 'fleet', 'attention', 'recovery', 'updates'], until: (answer) => answer?.readAgainAt ?? null }),
  });
}
