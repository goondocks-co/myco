import { useCallback, useState } from 'react';
import { SAVE_REFUSALS, type AgentsList, type AgentTest, type SaveAgents, type SaveRefusal, type StartTest } from '@goondocks/myco-shared/agents-list';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, deleteJson, fetchJson, isServerUpdating, NOT_SAVED, postJson, putJson } from '../lib/api';
import { live } from '../lib/live';
import { thenRead } from '../lib/query-client';
import { RUNNERS_KEY } from './use-fleet';

const AGENTS_KEY = ['agents-list'] as const;
/** The reads that say who does the work, or what a login is used for, beside the list itself. */
const MOVED_BY_LIST = [AGENTS_KEY, RUNNERS_KEY, ['attention'], ['settings'], ['secrets'], ['tasks']] as const;

/** Who does Myco's work, in order, with every login and how each entry stands on each runner: `GET /api/agents`, administrators only. */
export function useAgentsList(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: AGENTS_KEY,
    enabled: options.enabled,
    queryFn: ({ signal }) => fetchJson<AgentsList>('/api/agents', signal),
    ...live<AgentsList>({ follows: ['fleet', 'runs', 'attention'] }),
  });
}

/** Whether a test has not ended yet. */
export const testRuns = (test: AgentTest | undefined): boolean => test?.state === 'waiting' || test?.state === 'running';

/** One test, read again until it ends; `stopped` leaves it as it was last read. */
export function useAgentTest(id: string | null, stopped = false) {
  return useQuery({
    queryKey: ['agent-test', id],
    enabled: id !== null,
    gcTime: 0,
    queryFn: ({ signal }) => fetchJson<AgentTest>(`/api/agents/tests/${encodeURIComponent(id!)}`, signal),
    ...live<AgentTest>({ whileMoving: (test) => !stopped && testRuns(test), quick: true }),
  });
}

/**
 * Starts a test. A pasted login is in this request alone: it goes through no mutation, whose variables a cache would
 * hold, and nothing here keeps it.
 */
export function useStartTest() {
  const [pending, setPending] = useState(false);
  const start = useCallback(async (body: StartTest): Promise<AgentTest> => {
    setPending(true);
    try {
      return await postJson<AgentTest>('/api/agents/tests', body);
    } finally {
      setPending(false);
    }
  }, []);
  return { start, pending };
}

/** Cancels a test the person left. Where that can't be said, the test ends by itself when its time is out. */
export const cancelTest = (id: string): void => { void deleteJson(`/api/agents/tests/${encodeURIComponent(id)}`).catch(() => {}); };

/** Saves a whole list, the server's or one runner's own, against the revision it was read at. */
export function useSaveAgents() {
  const client = useQueryClient();
  return useMutation({
    gcTime: 0,
    mutationFn: (body: SaveAgents) => putJson<{ applied: true; revision: number }>('/api/agents', body),
    ...thenRead(() => Promise.all(MOVED_BY_LIST.map((queryKey) => client.invalidateQueries({ queryKey: [...queryKey] })))),
  });
}

/** The list as it was last read, for a change that follows a save. */
export function useAgentsListNow(): () => AgentsList | undefined {
  const client = useQueryClient();
  return useCallback(() => client.getQueryData<AgentsList>(AGENTS_KEY), [client]);
}

/** The code a refused save or test carries, where it is one this page knows. */
export function saveRefusal(error: unknown): SaveRefusal | null {
  if (!(error instanceof ApiError)) return null;
  const body = Object(error.body) as { reason?: unknown };
  return SAVE_REFUSALS.find((code) => code === error.code || code === body.reason || code === error.reasonCode) ?? null;
}

/** The logins billed for use that a refused save would let work reach, each with the runners it would reach it on, as the server names them. */
export function billedLogins(error: unknown): Array<{ id: string; name: string; runners: string[] }> {
  const { logins } = Object(error instanceof ApiError ? error.body : null) as { logins?: Array<{ id: string; name: string; runners: string[] }> };
  return logins ?? [];
}

/** Refusals this page answers with something to do here; every other one is said in the server's own words. */
const REFUSAL_WORDS: Readonly<Partial<Record<SaveRefusal, string>>> = {
  conflict: 'Someone else changed the list while you were here, so nothing was saved. It now shows their change, and what you entered is kept. Press the button again to save yours on top.',
  revision_required: 'Nothing was saved. Reload the page and try again.',
  billed_login_not_accepted: 'Nothing was saved. This would let work reach a login billed for use, and that needs your yes.',
};

/** Why a change was not made, in the person's words. */
export function saveRefusalWords(error: unknown): string {
  if (isServerUpdating(error)) return NOT_SAVED;
  const code = saveRefusal(error);
  const own = code === null ? undefined : REFUSAL_WORDS[code];
  if (own !== undefined) return own;
  if (!(error instanceof ApiError)) return 'Could not reach the server. Nothing was changed.';
  const { detail } = Object(error.body) as { detail?: unknown };
  return typeof detail === 'string' && detail.trim() !== '' ? `${detail.replace(/\.$/, '')}. Nothing was changed.` : `The server refused (${error.status}). Nothing was changed.`;
}
