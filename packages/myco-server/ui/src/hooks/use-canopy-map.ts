import type { CanopyMapRow } from '../features/knowledge/wire';
import { useQuery } from '@tanstack/react-query';
import { fetchJson } from '../lib/api';
import { live } from '../lib/live';

/** The Project's current repository map, or null when no map run has written one. */
export function useCanopyMap(projectId: string) {
  return useQuery({
    queryKey: ['canopy-map', projectId],
    queryFn: ({ signal }) => fetchJson<{ map: CanopyMapRow | null }>(`/api/projects/${encodeURIComponent(projectId)}/canopy-map`, signal),
    ...live({ follows: ['runs'] }),
  });
}
