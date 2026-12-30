import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DecisionEntry, DecisionsAnswer, SignalChoice, SignalKind, SignalsAnswer } from '@goondocks/myco-shared/signals';
import { ApiError, fetchJson, postJson } from '../lib/api';
import { live } from '../lib/live';
import { thenRead } from '../lib/query-client';
import { SERVER_UPDATE_KEY } from './use-server-update';
import { refusalText } from './use-access';

/**
 * The open signals of the server, or of one project's repository. The route is an admin's, so the read waits, unasked,
 * until `enabled` says the viewer is one.
 */
export function useSignals({ enabled, projectId }: { enabled: boolean; projectId?: string }) {
  return useQuery({
    queryKey: projectId === undefined ? ['signals'] : ['signals', 'project', projectId],
    queryFn: ({ signal }) => fetchJson<SignalsAnswer>(projectId === undefined ? '/api/signals' : `/api/signals?project=${encodeURIComponent(projectId)}`, signal),
    enabled,
    ...live<SignalsAnswer>({ follows: ['runs', 'sessions', 'fleet', 'attention', 'recovery', 'updates'], until: (answer) => answer?.readAgainAt ?? null }),
  });
}

const DECISIONS = ['signals', 'decisions'];

/** What people decided of signals, and what came of it. */
export const useSignalDecisions = () => useQuery({
  queryKey: DECISIONS, queryFn: ({ signal }) => fetchJson<DecisionsAnswer>('/api/signals/decisions', signal),
  ...live<DecisionsAnswer>({ follows: ['runs', 'attention', 'updates'], until: (answer) => answer?.readAgainAt ?? null }),
});

/** What a decision can move: the signals, and whatever the repair or the switch it stands for changed. */
const useRefresh = () => {
  const client = useQueryClient();
  return () => Promise.all(['signals', 'capabilities', 'work', 'members', 'memberships', 'maintenance', SERVER_UPDATE_KEY[0]].map((key) => client.invalidateQueries({ queryKey: [key] })));
};

/** Decides about one open signal. One of a single project names it, since the server admits that project for it. */
export function useDecideSignal() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ projectId, ...decision }: { kind: SignalKind; key: string; choice: SignalChoice; projectId: string | undefined }) =>
      postJson<{ id: string }>(`/api/signals/decisions${projectId === undefined ? '' : `?project=${encodeURIComponent(projectId)}`}`, decision),
    ...thenRead(refresh),
  });
}

export function useUndoDecision() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, projectId }: DecisionEntry) => postJson<{ id: string }>(`/api/signals/decisions/${encodeURIComponent(id)}/undo${projectId === null ? '' : `?project=${encodeURIComponent(projectId)}`}`),
    ...thenRead(refresh),
  });
}

/** Why a decision was not taken: the server says it in words where the signal itself is the reason. */
export function decisionRefusalText(error: unknown): string {
  const message: unknown = error instanceof ApiError ? Reflect.get(Object(error.body), 'message') : undefined;
  return typeof message === 'string' ? message : refusalText(error);
}
