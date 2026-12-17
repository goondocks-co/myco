/** The authenticated runner that executes work. */
export type WorkerPrincipal = LeaseHolder & { machineId: string | null };

/** A live lease is held by a runner and authorized by a credential of that runner. */
export type LeaseHolder = { kind: 'runner'; runnerId: string; credentialId: string };

/** How a named run stands with the runner naming it: held under its lease, running under another, no longer running, or not in that Project. A step page asks only whose attempt it is: held or unknown. */
export type LeaseStanding = 'held' | 'stale' | 'ended' | 'unknown';

/** The run a runner's request names, its attempt where it names one, and how it stood when the request was admitted. */
export type NamedLease = Readonly<{ projectId: string; runId: string; attemptId?: string; standing: LeaseStanding }>;

/** Why a run is not held, as a worker route says it. */
export const LEASE_UNHELD = {
  stale: 'the lease is no longer held', ended: 'the run is not running', unknown: 'no run of that id',
} as const satisfies Record<Exclude<LeaseStanding, 'held'>, string>;
