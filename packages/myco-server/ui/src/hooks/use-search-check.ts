import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SearchAnswerKind } from '@goondocks/myco-shared/search-check';
import type { SearchCheckAnswer } from '@goondocks/myco-shared/search-check-contract';
import { deleteJson, fetchJson, postJson } from '../lib/api';
import { live, MOVING_MS, QUICK_MS } from '../lib/live';

const base = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/search-check`;
const key = (projectId: string) => ['search-check', projectId] as const;

/** When the answer goes stale by time: at once while a check runs, else when the next one is due. */
function staleAt({ state, next }: SearchCheckAnswer['check']): number | null {
  if (state === 'asked' || state === 'running') return Date.now() + QUICK_MS;
  return next === null ? null : Math.max(next, Date.now()) + MOVING_MS;
}

/** A project's kept questions with where search finds each answer. */
export function useSearchCheck(projectId: string) {
  return useQuery({
    queryKey: key(projectId),
    queryFn: ({ signal }) => fetchJson<SearchCheckAnswer>(base(projectId), signal),
    ...live<SearchCheckAnswer>({ follows: ['knowledge'], until: (answer) => answer === undefined ? null : staleAt(answer.check) }),
  });
}

/** The headings of a plan that search finds on their own; none for a plan it finds whole. */
export function usePlanSections(projectId: string, planKey: string, enabled: boolean) {
  return useQuery({
    queryKey: ['plan-sections', projectId, planKey],
    queryFn: async ({ signal }) => (await fetchJson<{ sections: string[] }>(`${base(projectId)}/plans/${encodeURIComponent(planKey)}`, signal)).sections,
    enabled,
    ...live({ follows: ['knowledge'] }),
  });
}

/** What should answer a question: a note, or a plan with the heading of the section. */
export interface NamedAnswer { kind: SearchAnswerKind; id: string; section: string | null }

function useChange<Input, Answer>(projectId: string, change: (input: Input) => Promise<Answer>) {
  const client = useQueryClient();
  return useMutation({ mutationFn: change, onSettled: () => client.invalidateQueries({ queryKey: key(projectId) }) });
}
export const useAddSearchQuestion = (projectId: string) =>
  useChange(projectId, ({ question, answer }: { question: string; answer: NamedAnswer }) => postJson<{ id: string }>(`${base(projectId)}/questions`, { question, answer }));
export const useRemoveSearchQuestion = (projectId: string) => useChange(projectId, (id: string) => deleteJson<{ id: string }>(`${base(projectId)}/questions/${encodeURIComponent(id)}`));
export const useCheckSearchNow = (projectId: string) => useChange(projectId, () => postJson<{ requested: true; joined: boolean }>(base(projectId), {}));
