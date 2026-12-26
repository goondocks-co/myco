import type { ServerUpdateState } from '@goondocks/myco-shared/server-update';

type LastRequest = NonNullable<ServerUpdateState['lastRequest']>;

/** `GET /api/server/update` as a hosted server on a published release answers it: up to date by a look three hours ago, kept by one machine, nothing asked for yet. */
export const serverUpdate = (now: number, over: Partial<ServerUpdateState> = {}): ServerUpdateState => ({
  release: '2.0.0-alpha.44', target: 'cloudflare', channel: 'alpha', automatic: false, policyRevision: 0, newestRelease: '2.0.0-alpha.44', lastRequest: null,
  lastLook: { at: now - 3 * 3_600_000, channel: 'alpha', release: '2.0.0-alpha.44' }, lookAskedAt: null,
  operator: { machineId: 'ada_5a2d54af', memberId: 'mem_q3Vb8xRk2LmT7wYz', boundAt: now - 86_400_000, lastSeenAt: now - 3 * 3_600_000, memberRelease: '2.0.0-alpha.44' },
  ...over,
});

/** The last request of such a server, waiting unless told otherwise. */
export const updateRequest = (now: number, over: Partial<LastRequest> = {}): LastRequest => ({
  id: 'up_1', protocol: 1, release: '2.0.0-alpha.45', channel: 'alpha', requestedAt: now - 60_000, requestedBy: 'mem_q3Vb8xRk2LmT7wYz', policyRevision: null,
  state: 'pending', acceptedAt: null, cancelledAt: null, cancelledBy: null, result: null, reason: null, nextStep: null, reportedAt: null, ...over,
});
