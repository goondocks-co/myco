import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { fetchJson, postJson } from '../lib/api';
import type { ConnectAnswer, ConnectRequest, DismissAnswer, DismissRequest, UncapturedAnswer, UncapturedList, UncapturedRootItem } from '../features/today/wire';
import { live } from '../lib/live';

export type { UncapturedAnswer, UncapturedRootItem } from '../features/today/wire';

/**
 * The pages read so far as one list, under the folders the newest page asks about: a repository whose folder is asked
 * about no more stands alone, and one that moved between two pages is listed once.
 */
function listOf({ pages }: InfiniteData<UncapturedAnswer, string | null>): UncapturedList {
  const { groups, remoteless, waiting } = pages.at(-1)!;
  const asked = new Set(groups.map(({ machineId, folder }) => `${machineId}:${folder.key}`));
  const items = new Map(pages.flatMap((page) => page.items).map((item) => [`${item.machineId}:${item.rootKey}`, { ...item, groups: item.groups.filter((key) => asked.has(`${item.machineId}:${key}`)) }]));
  return { items: [...items.values()], groups, remoteless, waiting };
}

/**
 * The repositories the viewer's own machines are not capturing yet, page by page. Only a machine's member can connect or
 * dismiss one, so every viewer asks and an admin reads no one else's. `needsPerson` asks for those Needs you lists; without
 * it, a machine's page reads every one.
 */
export function useUncaptured({ enabled, needsPerson = false }: { enabled: boolean; needsPerson?: boolean }) {
  return useInfiniteQuery({
    queryKey: needsPerson ? ['uncaptured', 'needs_person'] : ['uncaptured', 'all'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const asked = new URLSearchParams({ ...(needsPerson ? { standing: 'needs_person' } : {}), ...(pageParam === null ? {} : { cursor: pageParam }) });
      return fetchJson<UncapturedAnswer>(`/api/uncaptured${asked.size === 0 ? '' : `?${asked}`}`, signal);
    },
    getNextPageParam: (last) => last.cursor ?? undefined,
    select: listOf,
    enabled,
    ...live({ follows: ['sessions'] }),
  });
}

const connectPath = (item: Pick<UncapturedRootItem, 'machineId' | 'rootKey'>): string =>
  `/api/uncaptured/${encodeURIComponent(item.machineId)}/${encodeURIComponent(item.rootKey)}/connect`;

/** An answer about a repository also changes its machine's settings, so both are read again. */
const readAgain = (client: QueryClient, machineId: string) =>
  Promise.all([['uncaptured'], ['machine-settings', machineId]].map((queryKey) => client.invalidateQueries({ queryKey })));

/** Connect one of them, to a named project or to the one its remote names (or a new one). */
export function useConnectUncaptured() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ item, projectId }: { item: Pick<UncapturedRootItem, 'machineId' | 'rootKey'>; projectId: string | null }) =>
      postJson<ConnectAnswer>(connectPath(item), (projectId === null ? {} : { projectId }) satisfies ConnectRequest),
    onSuccess: (_answer, { item }) => readAgain(client, item.machineId),
  });
}

/** Stop asking about one of them, or about every repository in a folder: one named by its path on that machine, or by the key of a folder around this one; or about every folder there with no git remote. */
export function useDismissUncaptured() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ item, ...choice }: { item: Pick<UncapturedRootItem, 'machineId' | 'rootKey'> } & DismissRequest) =>
      postJson<DismissAnswer>(`/api/uncaptured/${encodeURIComponent(item.machineId)}/${encodeURIComponent(item.rootKey)}/dismiss`, choice),
    onSuccess: (_answer, { item }) => readAgain(client, item.machineId),
  });
}
