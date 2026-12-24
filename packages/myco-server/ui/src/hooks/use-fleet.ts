import { useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { FleetQueue } from '@goondocks/myco-shared/runner-fleet';
import { fetchJson, type RunnerRow } from '../lib/api';
import { live } from '../lib/live';

/** `GET /api/runners`: active runners, and to an administrator the server's queue. */
export interface FleetAnswer {
  observedAt: number;
  runners: RunnerRow[];
  queue?: FleetQueue;
  cursor?: string | null;
  totals?: { active: number };
}

export const RUNNERS_KEY = ['runners'] as const;

/** The runners as the server reads them, read again as the fleet and runs move. */
export function useFleet() {
  return useQuery({ queryKey: RUNNERS_KEY, queryFn: ({ signal }) => fetchJson<FleetAnswer>('/api/runners', signal), ...live<FleetAnswer>({ follows: ['fleet', 'runs'] }) });
}

/**
 * The active runners page by page, each further page read on request, or every page in turn with `all`. The first
 * page carries how many runners there are.
 */
export function useRunnerPages(options: { all?: boolean } = {}) {
  const query = useInfiniteQuery({
    queryKey: [...RUNNERS_KEY, 'pages'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchJson<FleetAnswer>(`/api/runners${pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.cursor ?? undefined,
    ...live({ follows: ['fleet', 'runs'] }),
  });
  useFollowEveryPage(options.all === true, query);
  const runners = useMemo(() => query.data?.pages.flatMap((page) => page.runners) ?? [], [query.data]);
  return { query, runners, total: query.data?.pages[0]?.totals?.active };
}

/** `GET /api/runners/removed`: one page of removed runners, newest removal first. */
interface RemovedRunnersAnswer { runners: RunnerRow[]; cursor: string | null }

/** The removed runners, read only while `enabled`: each further page on request, or every page in turn with `all`. */
export function useRemovedRunnerPages(enabled: boolean, options: { all?: boolean } = {}) {
  const query = useInfiniteQuery({
    queryKey: [...RUNNERS_KEY, 'removed', 'pages'],
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchJson<RemovedRunnersAnswer>(`/api/runners/removed${pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.cursor ?? undefined,
    ...live({ follows: ['fleet'] }),
  });
  useFollowEveryPage(enabled && options.all === true, query);
  const runners = useMemo(() => query.data?.pages.flatMap((page) => page.runners) ?? [], [query.data]);
  return { query, runners };
}

/** Reads the next page whenever one is left and none is being read, until a page fails or none is left. */
function useFollowEveryPage(on: boolean, query: { hasNextPage: boolean; isFetchingNextPage: boolean; isFetchNextPageError: boolean; fetchNextPage: () => Promise<unknown> }) {
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (on && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [on, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
}
