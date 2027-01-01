import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProjectRemovalStanding } from '@goondocks/myco-shared/project-removal';
import { deleteJson, fetchJson, patchJson, postJson } from '../lib/api';
import type { ProjectsResponse } from '../lib/wire';
import { live } from '../lib/live';

/** Every project, archived ones included: one read serves the landing page, the navigation and a project's home, each filtering as it needs. */
export function useProjects(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['projects'],
    queryFn: ({ signal }) => fetchJson<ProjectsResponse>('/api/projects?include=archived', signal),
    enabled: options.enabled ?? true,
    ...live({ follows: ['sessions'] }),
  });
}

/** What an archived project still holds that keeps it, read as its dialog opens, and again while a deletion or a run in it has yet to end. */
export function useProjectRemoval(projectId: string | null) {
  return useQuery({
    queryKey: ['project-removal', projectId],
    queryFn: ({ signal }) => fetchJson<ProjectRemovalStanding>(`/api/projects/${encodeURIComponent(projectId!)}/removal`, signal),
    enabled: projectId !== null,
    ...live<ProjectRemovalStanding>({ whileMoving: (held) => held !== undefined && held.deletions + held.runs > 0 }),
    staleTime: 0,
    gcTime: 0,
  });
}

/** Archive, unarchive, remove and rename, each refreshing the lists that show the change. */
export function useProjectActions() {
  const client = useQueryClient();
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['projects'] }), client.invalidateQueries({ queryKey: ['status'] }), client.invalidateQueries({ queryKey: ['project-repositories'] })]);
  return {
    archive: useMutation({ mutationFn: (projectId: string) => postJson<{ archived: true; archivedBy: string }>(`/api/projects/${encodeURIComponent(projectId)}/archive`), onSuccess: refresh }),
    unarchive: useMutation({ mutationFn: (projectId: string) => postJson<{ archived: false }>(`/api/projects/${encodeURIComponent(projectId)}/unarchive`), onSuccess: refresh }),
    remove: useMutation({ mutationFn: (projectId: string) => deleteJson<{ removed: true }>(`/api/projects/${encodeURIComponent(projectId)}`), onSuccess: refresh }),
    rename: useMutation({ mutationFn: ({ projectId, name }: { projectId: string; name: string }) => patchJson<{ projectId: string; name: string }>(`/api/projects/${encodeURIComponent(projectId)}`, { name }), onSuccess: refresh }),
  };
}
