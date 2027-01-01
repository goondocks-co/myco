import { useMemo } from 'react';
import { infiniteQueryOptions, queryOptions, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SearchAcrossAnswer, SearchAcrossResult, SearchAnswer, SearchInput, SearchResult } from '@goondocks/myco-shared/search-types';
import { SEARCH_API_LIMIT } from '@goondocks/myco-shared/search-types';
import { fetchJson } from '../lib/api';
import { useSearchRestart } from './cursor-retry';
import { planPagePath } from './use-knowledge';
import { live } from '../lib/live';
import { retryPages } from './retry-pages';

export type { SearchResult, SearchAcrossResult };
export const SEARCH_DEBOUNCE_MS = 300;
export const SEARCH_MIN_CHARS = 2;
/** How many results one search lists at most: the server's own cap, asked for explicitly. */
export const SEARCH_RESULT_CAP = SEARCH_API_LIMIT;

/** What a search covers: the one project picked, or every project. */
export type SearchScope = { projectId: string } | 'all';

export interface SearchFilters extends Pick<SearchInput, 'query' | 'status' | 'agent' | 'branch' | 'order' | 'cursor'> {
  /** A kind of record, or `all`. */
  type: string;
  /** Epoch seconds, or '' for any time. */
  since: string;
  /** A spore type, or ''. */
  observationType: string;
  /** Limits a project's search to the records of one session. */
  sessionId?: string;
  /** How a project's search matches: by meaning where it can (`auto`, the default) or by words alone (`fts`). */
  mode?: Exclude<SearchInput['mode'], 'semantic'>;
}

/** The request a search sends: a project's own search (which may answer by meaning), or the one across every project (words only). */
function searchPath(scope: SearchScope, { query, type, since, observationType, status, agent, branch, sessionId, mode = 'auto', order, cursor }: SearchFilters): string {
  const params = new URLSearchParams({ q: query, type, limit: String(SEARCH_RESULT_CAP) });
  if (since) params.set('since', since);
  if (observationType) params.set('observation_type', observationType);
  if (status) params.set('status', status);
  if (agent) params.set('agent', agent);
  if (branch) params.set('branch', branch);
  if (sessionId && scope !== 'all') params.set('session_id', sessionId);
  if (order && scope !== 'all') params.set('order', order);
  if (cursor) params.set('cursor', cursor);
  if (scope === 'all') return `/api/search?${params}`;
  params.set('mode', mode);
  return `/api/projects/${encodeURIComponent(scope.projectId)}/search?${params}`;
}

async function readSearch(scope: SearchScope, path: string, signal: AbortSignal) {
  if (scope === 'all') return fetchJson<SearchAcrossAnswer>(path, signal);
  const answer = await fetchJson<SearchAnswer>(path, signal);
  return { ...answer, hits: answer.hits.map(hit => ({ ...hit, projectId: scope.projectId })) };
}

const searchKey = (scope: SearchScope) => ['search', scope === 'all' ? '*' : scope.projectId] as const;
const freshness = 'still';

export function searchQuery(scope: SearchScope, filters: SearchFilters, enabled = true) {
  const path = searchPath(scope, filters);
  return queryOptions({
    queryKey: [...searchKey(scope), path],
    queryFn: ({ signal }) => readSearch(scope, path, signal),
    enabled: enabled && filters.query.length >= SEARCH_MIN_CHARS,
    ...live(freshness),
  });
}

/** One page of a search: the first, or the one `filters.cursor` continues to. `leave` drops that cursor when the server refuses it. */
export function useSearch(scope: SearchScope, filters: SearchFilters, enabled: boolean, leave: () => void) {
  const query = useQuery(searchQuery(scope, filters, enabled));
  const restarting = useSearchRestart(filters.cursor !== undefined, query.error, searchQuery(scope, { ...filters, cursor: undefined }).queryKey, leave);
  return { data: query.data, isFetching: query.isFetching, isError: query.isError && !restarting, refetch: query.refetch };
}

type PageFilters = Omit<SearchFilters, 'cursor' | 'mode'>;
export function searchPages(...[scope, filters, family, enabled = true]:
  | [SearchScope, PageFilters, 'search', boolean?]
  | [{ projectId: string }, PageFilters & { sessionId: string }, 'conversation-search', boolean?]
) {
  const page = (cursor?: string) => searchPath(scope, { ...filters, mode: 'fts', cursor });
  const key = family === 'conversation-search'
    ? [family, scope.projectId, filters.sessionId, filters.query]
    : [...searchKey(scope), 'pages', page()];
  return infiniteQueryOptions({
    queryKey: key,
    initialPageParam: null as string | null,
    enabled: enabled && filters.query.length >= SEARCH_MIN_CHARS,
    queryFn: ({ pageParam, signal }) => readSearch(scope, page(pageParam ?? undefined), signal),
    getNextPageParam: last => last.nextCursor ?? undefined,
    ...live(freshness),
  });
}

/**
 * Every match of a search, a page at a time by word: the best of the newest first, `more()` continuing by the cursor the
 * page answered, into older matches, until none follow. A search never counts its matches. A search's later pages
 * expire after a while; reading one then starts the walk again from the first page (`useSearchRestart`). The list does not follow capture:
 * `refresh()` reads it again.
 */
export function useSearchPages(scope: SearchScope, filters: Omit<SearchFilters, 'cursor' | 'order' | 'mode'>, enabled: boolean) {
  const client = useQueryClient();
  const options = searchPages(scope, filters, 'search', enabled);
  const query = useInfiniteQuery(options);
  const restarting = useSearchRestart(query.data !== undefined, query.error, options.queryKey);
  const hits = useMemo(() => [...new Map((query.data?.pages.flatMap((page) => page.hits) ?? []).map((hit) => [`${hit.projectId}/${hit.type}/${hit.section?.id ?? hit.id}`, hit])).values()], [query.data]);
  return {
    hits,
    isPending: query.isPending,
    error: restarting ? null : query.error,
    hasMore: query.hasNextPage,
    isFetchingMore: query.isFetchingNextPage,
    // A page already on its way is joined, never asked for again.
    more: () => { void query.fetchNextPage({ cancelRefetch: false }); },
    retry: () => retryPages(query),
    refresh: () => { void client.resetQueries({ queryKey: options.queryKey, exact: true }); },
  };
}

/** Where a hit opens, or null when this dashboard has no page for it. */
export function searchResultPath(projectId: string, hit: SearchResult): string | null {
  const base = `/p/${encodeURIComponent(projectId)}`;
  const id = encodeURIComponent(hit.id);
  if (hit.type === 'spore') return `${base}/spores/${id}`;
  if (hit.type === 'plan') return planPagePath(projectId, { planKey: hit.id });
  if (hit.type !== 'session' && hit.type !== 'card') return null;
  const session = `${base}/sessions/${encodeURIComponent(hit.session_id ?? hit.id)}`;
  if (hit.prompt_id) return `${session}?${new URLSearchParams({ turn: hit.prompt_id })}`;
  return session;
}
