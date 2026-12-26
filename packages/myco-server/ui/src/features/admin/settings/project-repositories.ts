import { useEffect, useMemo } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useProjects } from '../../../hooks/use-projects';
import { fetchJson, isArchived } from '../../../lib/api';
import { live } from '../../../lib/live';

/** `GET /api/repositories`: one page of live projects' connected repositories, and where the next page starts. */
export interface ProjectRepositoriesPage {
  repositories: Array<{ projectId: string; url: string; branch: string }>;
  cursor: string | null;
}

/** Every live project's connected repository, by project id: each page read in turn until the last. */
function useProjectRepositories() {
  const query = useInfiniteQuery({
    queryKey: ['project-repositories'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchJson<ProjectRepositoriesPage>(`/api/repositories${pageParam === null ? '' : `?cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.cursor ?? undefined,
    ...live('still'),
  });
  const { hasNextPage, isFetchingNextPage, isError, fetchNextPage } = query;
  // The list is ordered by activity, not by page, so every page is needed to say whether any shown project is connected.
  useEffect(() => { if (hasNextPage && !isFetchingNextPage && !isError) void fetchNextPage(); }, [hasNextPage, isFetchingNextPage, isError, fetchNextPage]);
  const byProject = useMemo(() => new Map((query.data?.pages ?? []).flatMap((page) => page.repositories).map((row) => [row.projectId, row])), [query.data]);
  return { query, byProject, complete: query.isSuccess && !hasNextPage };
}

/** The live projects, most recently active first, with the repository each is connected to, and the names of those connected to none once both are read. */
export function useProjectConnections() {
  const projects = useProjects();
  const repositories = useProjectRepositories();
  const rows = (projects.data?.projects ?? []).filter((project) => !isArchived(project))
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  const ready = projects.isSuccess && repositories.complete;
  const unconnected = ready ? rows.filter((row) => !repositories.byProject.has(row.projectId)).map((row) => row.name) : [];
  return { projects, repositories, rows, ready, unconnected };
}
