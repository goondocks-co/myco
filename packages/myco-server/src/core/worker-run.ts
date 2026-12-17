import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { ServerEnv } from './adapters.js';
import { getRun, type RunRow } from '../db/runs/lifecycle.js';
import { renewRunLease, workerRunLeaseExpiry } from '../db/runs/leases.js';
import { WORKER_LEASE_MS } from '../constants.js';
import { LEASE_UNHELD, type WorkerPrincipal } from './worker-lease.js';

export interface WorkerLeaseOwner { worker: WorkerPrincipal; clock: () => number }
export interface WorkerRunIdentity { projectId: string; runId: string; attemptId?: string }

/** Lease admission for an operation on the worker's currently dispatched attempt. */
function leasedRun<Env extends Pick<ServerEnv, 'db'>, Input extends WorkerRunIdentity, Result>(
  operation: (env: Env, worker: WorkerLeaseOwner, input: Input, row: RunRow & { dispatchedBy: string }) => Promise<Result>,
  finish: 'verify' | 'renew' | 'committed',
  undelivered: (env: Env, result: Result) => Promise<void> = async () => {},
): (env: Env, worker: WorkerLeaseOwner, input: Input) => Promise<Result | { held: false; reason: string }> {
  return async (env, worker, input) => {
    const scope = { projectId: input.projectId };
    const row = await getRun(env.db, scope, input.runId);
    if (row === null) return { held: false, reason: LEASE_UNHELD.unknown };
    if (row.dispatchedBy === null || row.status !== runStatus.key.running) return { held: false, reason: LEASE_UNHELD.ended };
    const dispatchedBy = row.dispatchedBy;
    if (input.attemptId !== dispatchedBy) return { held: false, reason: LEASE_UNHELD.stale };
    const verify = () => {
      const now = worker.clock();
      return workerRunLeaseExpiry(env.db, scope, input.runId, worker.worker, now, dispatchedBy);
    };
    if ((await verify()) === null) {
      return { held: false, reason: LEASE_UNHELD.stale };
    }
    const result = await operation(env, worker, input, { ...row, dispatchedBy });
    if (finish === 'committed') return result;
    if (finish === 'renew') {
      const now = worker.clock();
      let renewed: boolean;
      try { renewed = await renewRunLease(env.db, scope, input.runId, worker.worker, now + WORKER_LEASE_MS, now, dispatchedBy); }
      catch (error) { await undelivered(env, result); throw error; }
      if (!renewed) {
        await undelivered(env, result);
        return { held: false, reason: LEASE_UNHELD.stale };
      }
    } else if ((await verify()) === null) return { held: false, reason: LEASE_UNHELD.stale };
    return result;
  };
}

/** Preparation that hands out no credential and writes no state. */
export function withLeasedRun<Input extends WorkerRunIdentity, Result>(
  operation: (env: Pick<ServerEnv, 'db'>, worker: WorkerLeaseOwner, input: Input, row: RunRow & { dispatchedBy: string }) => Promise<Result>,
) { return leasedRun(operation, 'verify'); }

/** Preparation that hands out a repository credential after a final live lease renewal; a credential it cannot deliver is ended by `undelivered`. */
export function withLeasedRunSecret<Input extends WorkerRunIdentity, Result>(
  operation: (env: ServerEnv, worker: WorkerLeaseOwner, input: Input, row: RunRow & { dispatchedBy: string }) => Promise<Result>,
  undelivered: (env: ServerEnv, result: Result) => Promise<void>,
) { return leasedRun(operation, 'renew', undelivered); }

/** A commit operation guards its own write and has no later mutation. */
export function withLeasedRunCommit<Input extends WorkerRunIdentity, Result>(
  operation: (env: ServerEnv, worker: WorkerLeaseOwner, input: Input, row: RunRow & { dispatchedBy: string }) => Promise<Result>,
) { return leasedRun(operation, 'committed'); }
