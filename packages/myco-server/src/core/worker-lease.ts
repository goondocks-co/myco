/** The authenticated runner that executes work. */
export type WorkerPrincipal = LeaseHolder & { machineId: string | null };

/** A live lease is held by a runner and authorized by a credential of that runner. */
export type LeaseHolder = { kind: 'runner'; runnerId: string; credentialId: string };
