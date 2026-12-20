import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchJson, postJson } from '../lib/api';
import type { ConnectAnswer, ConnectRequest, DismissAnswer, DismissRequest, UncapturedAnswer, UncapturedRootItem } from '../features/today/wire';
import { live } from '../lib/live';

export type { UncapturedAnswer, UncapturedRootItem } from '../features/today/wire';

/**
 * The repositories the viewer's own machines are not capturing yet. Only a machine's member can connect or dismiss one,
 * so every viewer asks and an admin reads no one else's.
 */
export function useUncaptured({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: ['uncaptured'],
    queryFn: ({ signal }) => fetchJson<UncapturedAnswer>('/api/uncaptured', signal),
    enabled,
    ...live<UncapturedAnswer>({ follows: ['sessions'] }),
  });
}

const connectPath = (item: Pick<UncapturedRootItem, 'machineId' | 'rootKey'>): string =>
  `/api/uncaptured/${encodeURIComponent(item.machineId)}/${encodeURIComponent(item.rootKey)}/connect`;

/** Connect one of them, to a named project or to the one its remote names (or a new one); the list is read again after. */
export function useConnectUncaptured() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ item, projectId }: { item: Pick<UncapturedRootItem, 'machineId' | 'rootKey'>; projectId: string | null }) =>
      postJson<ConnectAnswer>(connectPath(item), (projectId === null ? {} : { projectId }) satisfies ConnectRequest),
    onSuccess: () => client.invalidateQueries({ queryKey: ['uncaptured'] }),
  });
}

/** Stop asking about one of them, or about every repository in a folder: one named by its path on that machine, or by the key of a folder around this one. The list and that machine's settings are read again after. */
export function useDismissUncaptured() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ item, ...folder }: { item: Pick<UncapturedRootItem, 'machineId' | 'rootKey'> } & DismissRequest) =>
      postJson<DismissAnswer>(`/api/uncaptured/${encodeURIComponent(item.machineId)}/${encodeURIComponent(item.rootKey)}/dismiss`, folder),
    onSuccess: (_answer, { item }) => Promise.all([['uncaptured'], ['machine-settings', item.machineId]].map((queryKey) => client.invalidateQueries({ queryKey }))),
  });
}
