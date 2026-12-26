import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SetupAnswer } from '../features/today/wire';
import { fetchJson } from '../lib/api';
import { ME_KEY } from '../lib/query-client';
import { readHiddenUntil, rememberHidden } from '../lib/setup-progress';
import { permissionOf, useMe } from './use-me';
import { live } from '../lib/live';
import { useNow } from './use-today';

export function useSetupProgress() {
  const client = useQueryClient();
  const me = useMe();
  const member = me.data?.member;
  const admin = permissionOf(me.data, 'settings').allowed;
  // An administrator's Get started is the server's, shared by every administrator; a member's is their own.
  const shared = member?.role === 'admin';
  const [hiddenUntil, setHiddenUntil] = useState(readHiddenUntil);
  const hidden = hiddenUntil > useNow();
  const progress = useQuery({
    queryKey: ['setup-progress', shared ? null : member?.id],
    queryFn: async ({ signal }) => {
      const answer = await fetchJson<SetupAnswer>('/api/setup', signal);
      if ((answer.scope === 'deployment') === shared) return answer;
      // The server read the viewer under another role than this tab knows: learn the role before keeping any answer.
      void client.invalidateQueries({ queryKey: ME_KEY });
      throw new Error('The viewer’s role changed');
    },
    // One read even while hidden, so a finished setup offers nothing; a complete answer is never asked for again.
    enabled: (query) => member != null && query.state.data?.complete !== true && (!hidden || query.state.data === undefined),
    // Kept for the life of the open dashboard: coming back to a page does not ask again.
    gcTime: Infinity,
    ...live<SetupAnswer>({ follows: ['sessions', 'runs', 'fleet'] }),
  });
  return {
    ...progress, admin, hidden,
    dismiss: () => setHiddenUntil(rememberHidden(true)),
    show: () => setHiddenUntil(rememberHidden(false)),
  };
}
