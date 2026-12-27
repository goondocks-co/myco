import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { OWN_DELETIONS_MAX, type OwnDeletionPreview, type OwnDeletions, type SessionContents } from '@goondocks/myco-shared/session-deletion';
import { fetchJson, postJson } from '../lib/api';
import { live } from '../lib/live';

const seg = (value: string) => encodeURIComponent(value);
const project = (projectId: string) => `/api/projects/${seg(projectId)}`;

export interface ChosenSession { projectId: string; sessionId: string }

/** Every read a deleted session was in: its Project's, and the lists across Projects. */
async function forget(client: QueryClient, projectIds: readonly string[]): Promise<void> {
  await client.invalidateQueries({ predicate: (query) => projectIds.includes(query.queryKey[1] as string), refetchType: 'none' });
  await Promise.all(['sessions', 'today', 'projects', 'status', 'plans', 'spore-stream', 'search'].map((key) => client.invalidateQueries({ queryKey: [key] })));
}

export function useDeleteSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, sessionId }: ChosenSession) =>
      postJson<{ persisted: boolean; deletion: { state: string; phase: string; pausedBy: string | null } }>(`${project(projectId)}/sessions/${seg(sessionId)}/tombstone`, {}),
    onSuccess: (_, { projectId }) => forget(client, [projectId]),
  });
}

/** The chosen sessions as requests: each names one Project's, and no more than one request may. */
function requests(chosen: readonly ChosenSession[]): { projectId: string; sessionIds: string[] }[] {
  const asked: { projectId: string; sessionIds: string[] }[] = [];
  for (const { projectId, sessionId } of chosen) {
    const open = asked.find((request) => request.projectId === projectId && request.sessionIds.length < OWN_DELETIONS_MAX);
    if (open === undefined) asked.push({ projectId, sessionIds: [sessionId] });
    else open.sessionIds.push(sessionId);
  }
  return asked;
}

/** Those of the chosen sessions that would be deleted, with what they hold, and how many of the rest stay for which reason. */
export interface ChosenPreview { own: ChosenSession[]; shared: number; absent: number; contents: SessionContents }

/** What deleting the chosen sessions would take and leave, read as the dialog opens. */
export function useDeletionPreview(chosen: readonly ChosenSession[], enabled: boolean) {
  return useQuery({
    queryKey: ['session-deletion', chosen.map(({ projectId, sessionId }) => `${projectId}/${sessionId}`)],
    enabled,
    ...live('still'),
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const sum: ChosenPreview = { own: [], shared: 0, absent: 0, contents: { subagents: 0, plans: 0, attachments: 0, spores: 0 } };
      for (const { projectId, sessionIds } of requests(chosen)) {
        const { own, contents, ...answer } = await fetchJson<OwnDeletionPreview>(`${project(projectId)}/own-sessions/deletion?${new URLSearchParams(sessionIds.map((id) => ['session', id]))}`, signal);
        sum.own.push(...own.map((sessionId) => ({ projectId, sessionId })));
        for (const key of ['shared', 'absent'] as const) sum[key] += answer[key];
        for (const key of ['subagents', 'plans', 'attachments', 'spores'] as const) sum.contents[key] += contents[key];
      }
      return sum;
    },
  });
}

/** Deletes the chosen sessions one request after another. Asking again after a failure finishes what is left and counts the whole choice. */
export function useDeleteOwnSessions() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (chosen: readonly ChosenSession[]) => {
      const sum: OwnDeletions = { deleted: 0, shared: 0, absent: 0 };
      for (const { projectId, sessionIds } of requests(chosen)) {
        const answer = await postJson<OwnDeletions>(`${project(projectId)}/own-sessions/deletion`, { sessionIds });
        for (const key of ['deleted', 'shared', 'absent'] as const) sum[key] += answer[key];
      }
      return sum;
    },
    onSettled: (_answer, _error, chosen) => forget(client, [...new Set(chosen.map(({ projectId }) => projectId))]),
  });
}
