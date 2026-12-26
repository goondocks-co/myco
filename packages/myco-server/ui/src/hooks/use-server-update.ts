import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RELEASE_CHANNELS, vocabulary } from '@goondocks/myco-shared/member-protocol';
import type { UpdateTarget } from '@goondocks/myco-shared/server-update';
import { SERVER_UPDATE_RESULTS, SERVER_UPDATE_STATES, SERVER_UPDATE_STEP_WORDS, SERVER_UPDATE_STEPS, serverTarget, type UpdateReason } from '@goondocks/myco-shared/server-update-words';
import { fetchJson, postJson } from '../lib/api';
import { live, MOVING_MS } from '../lib/live';
import { thenRead } from '../lib/query-client';
import type { ServerUpdateRequest, ServerUpdateState } from '../features/admin/health/wire';

export const SERVER_UPDATE_KEY = ['server-update'] as const;
const PATH = '/api/server/update';

const channels = vocabulary(...RELEASE_CHANNELS);
const states = vocabulary(...SERVER_UPDATE_STATES);
const results = vocabulary(...SERVER_UPDATE_RESULTS);
const reasons = vocabulary(...Object.keys(SERVER_UPDATE_STEPS) as UpdateReason[]);
const steps = vocabulary(...SERVER_UPDATE_STEP_WORDS);
const known = <T,>(decode: (text: string) => T, text: string | null): T | null => (text === null ? null : decode(text));

type SentLook = Omit<NonNullable<ServerUpdateState['lastLook']>, 'channel'> & { channel: string };
type SentRequest = Omit<ServerUpdateRequest, 'channel' | 'state' | 'result' | 'reason' | 'nextStep'>
  & { channel: string; state: string; result: string | null; reason: string | null; nextStep: string | null };
export type SentServerUpdate = Omit<ServerUpdateState, 'channel' | 'lastLook' | 'lastRequest' | 'target'> & { channel: string; target?: string | null; lastLook?: SentLook | null; lastRequest: SentRequest | null };

/** The answer with each word this page does not know kept as unknown, as the shared contract's receiver keeps it. */
export function receiveServerUpdate(sent: SentServerUpdate): ServerUpdateState {
  const last = sent.lastRequest, { lastLook: _look, ...rest } = sent;
  return { ...rest, target: serverTarget(sent.target), channel: channels.decode(sent.channel),
    ...(sent.lastLook === undefined ? {} : { lastLook: sent.lastLook && { ...sent.lastLook, channel: channels.decode(sent.lastLook.channel) } }), lastRequest: last && {
    ...last, channel: channels.decode(last.channel), state: states.decode(last.state), result: known(results.decode, last.result),
    reason: known(reasons.decode, last.reason), nextStep: known(steps.decode, last.nextStep),
  } };
}

/** Whether the last request is still waiting, being installed or held for recovery, so its answer can move by itself. */
export const updateOpen = (state: ServerUpdateState | undefined): boolean =>
  state?.lastRequest?.state === 'pending' || state?.lastRequest?.state === 'accepted';

/** `GET /api/server/update`: the release this server runs, what keeps it up to date and its last update; an administrator's alone. */
export function useServerUpdate(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: SERVER_UPDATE_KEY,
    enabled: options.enabled ?? true,
    queryFn: async ({ signal }): Promise<ServerUpdateState> => receiveServerUpdate(await fetchJson<SentServerUpdate>(PATH, signal)),
    ...live<ServerUpdateState>({ follows: ['updates', 'runs'], until: (state) => (updateOpen(state) || state?.lookAskedAt != null ? Date.now() + MOVING_MS : null) }),
  });
}

/** Asking for a release, asking the server's machine to look for one, and taking a waiting request back. Each way the state is read again. */
export function useServerUpdateActions() {
  const client = useQueryClient();
  const settled = thenRead(() => client.invalidateQueries({ queryKey: SERVER_UPDATE_KEY }));
  return {
    request: useMutation({ mutationFn: (target: UpdateTarget) => postJson<{ id: string }>(PATH, target), ...settled }),
    look: useMutation({ mutationFn: () => postJson<{ askedAt: number }>(`${PATH}/look`, {}), ...settled }),
    cancel: useMutation({ mutationFn: (id: string) => postJson<{ id: string }>(`${PATH}/cancel`, { id }), ...settled }),
  };
}
