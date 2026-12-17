import type { StepPage } from '@goondocks/myco-shared/worker-steps';
import { STEP_ATTEMPT_UNHELD, storeStepPage } from '../db/runs/steps.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { endLeasedRun, renewLease } from './harness.js';
import { LEASE_UNHELD, type NamedLease, type WorkerPrincipal } from './worker-lease.js';
import { prepareWorkerRepository } from './worker-repository.js';

/** A runner at the one run its request names. What it was told of that run at admission is checked again by each write. */
export interface LeaseCaller {
  worker: WorkerPrincipal;
  lease: NamedLease;
  /** When the request opened. A renewed lease is counted from here, as the runner counts it. */
  now: number;
  clock: () => number;
}

type RunEnd = Omit<Parameters<typeof endLeasedRun>[2], 'projectId' | 'runId' | 'attemptId'>;

/** What a runner does with the run it holds, and with the log of an attempt it drove. */
export const leaseOperations = {
  /** Every way a run is not held reads the same to a renewal: the runner stops driving it. */
  async renew({ db, worker, lease, now, clock }: LeaseCaller & { db: RelationalStore }) {
    const renewed = lease.standing === 'held' ? await renewLease({ db }, { principal: worker, now, clock }, lease) : null;
    return renewed?.held ? { held: true, expiresAt: renewed.expiresAt, leaseMs: renewed.expiresAt - now } : { held: false, reason: LEASE_UNHELD.stale };
  },
  /** End the run the lease holds. A second end, or one for a run that passed on, changes nothing. */
  async end({ db, worker, lease, now, clock }: LeaseCaller & { db: RelationalStore }, report: RunEnd): ReturnType<typeof endLeasedRun> {
    const { standing, ...run } = lease;
    return standing === 'held' ? endLeasedRun({ db }, { principal: worker, now, clock }, { ...report, ...run }) : { ended: false, reason: LEASE_UNHELD[standing] };
  },
  /** The attempt admits a page, not a live lease: a log delivered after its run ended or changed hands is still that attempt's. */
  async storeSteps({ db, worker, lease, now }: LeaseCaller & { db: RelationalStore }, page: StepPage): ReturnType<typeof storeStepPage> {
    return lease.standing === 'held' ? storeStepPage(db, { projectId: lease.projectId }, lease.runId, page, worker, now) : { stored: false, reason: STEP_ATTEMPT_UNHELD };
  },
};

/** Open or pin the repository of the run the lease holds. */
export async function openLeasedRepository(env: ServerEnv, { worker, lease, clock }: LeaseCaller, request: Record<string, unknown>) {
  const { standing, ...run } = lease;
  return standing === 'held' ? prepareWorkerRepository(env, { worker, clock }, { ...run, body: request }) : { held: false, reason: LEASE_UNHELD[standing] };
}
