import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DecisionEntry, DecisionsAnswer, Signal, SignalChoice, SignalsAnswer } from '@goondocks/myco-shared/signals';
import { ApiError, fetchJson, postJson } from '../lib/api';
import { live } from '../lib/live';
import { thenRead } from '../lib/query-client';
import { SERVER_UPDATE_KEY } from './use-server-update';
import { refusalText } from './use-access';

/** Whose signals: the server's, one project's repository's, or those of the viewer's own machines. */
export type SignalsOf = 'server' | 'mine' | { projectId: string };

const address = (of: SignalsOf): string => of === 'server' ? '/api/signals' : of === 'mine' ? '/api/signals/mine' : `/api/signals?project=${encodeURIComponent(of.projectId)}`;

/** The open signals. Only an admin may read those of the server or a project, so that read waits, unasked, until `enabled` says the viewer is one. */
export function useSignals({ enabled, of = 'server' }: { enabled: boolean; of?: SignalsOf }) {
  return useQuery({
    queryKey: typeof of === 'string' ? ['signals', of] : ['signals', 'project', of.projectId],
    queryFn: ({ signal }) => fetchJson<SignalsAnswer>(address(of), signal),
    enabled,
    ...live<SignalsAnswer>({ follows: ['runs', 'sessions', 'fleet', 'attention', 'recovery', 'updates', 'mine'], until: (answer) => answer?.readAgainAt ?? null }),
  });
}

/** Where a decision is taken and listed: with the machine it is about, whose person alone decides, or else with the server's. */
const decisionsOf = (machineId: string | undefined): string => machineId === undefined ? '/api/signals/decisions' : `/api/machines/${encodeURIComponent(machineId)}/signals/decisions`;

/** What people decided of the server's signals, or the viewer of those of their machine, and what came of it. */
export const useSignalDecisions = (machineId?: string) => useQuery({
  queryKey: ['signals', 'decisions', ...(machineId === undefined ? [] : [machineId])], queryFn: ({ signal }) => fetchJson<DecisionsAnswer>(decisionsOf(machineId), signal),
  ...live<DecisionsAnswer>({ follows: ['runs', 'attention', 'updates'], until: (answer) => answer?.readAgainAt ?? null }),
});

/** What a decision can move: the signals, and whatever the repair or the switch it stands for changed. */
const useRefresh = () => {
  const client = useQueryClient();
  return () => Promise.all(['signals', 'capabilities', 'work', 'members', 'memberships', 'maintenance', SERVER_UPDATE_KEY[0]].map((key) => client.invalidateQueries({ queryKey: [key] })));
};

const ofProject = (projectId: string | null): string => projectId === null ? '' : `?project=${encodeURIComponent(projectId)}`;

/** Decides about one open signal. One of a single project names it, since the server admits that project for it. */
export function useDecideSignal() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ item, choice }: { item: Signal; choice: SignalChoice }) =>
      postJson<{ id: string }>(`${decisionsOf('machineId' in item ? item.machineId : undefined)}${ofProject('projectId' in item ? item.projectId : null)}`, { kind: item.kind, key: item.key, seen: item.seen, choice }),
    ...thenRead(refresh),
  });
}

export function useUndoDecision() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, projectId, facts: { machineId } }: DecisionEntry) => postJson<{ id: string }>(`${decisionsOf(typeof machineId === 'string' ? machineId : undefined)}/${encodeURIComponent(id)}/undo${ofProject(projectId)}`),
    ...thenRead(refresh),
  });
}

/** Why a decision was not taken: the server says it in words where the signal itself is the reason. */
export function decisionRefusalText(error: unknown): string {
  const message: unknown = error instanceof ApiError ? Reflect.get(Object(error.body), 'message') : undefined;
  return typeof message === 'string' ? message : refusalText(error);
}
