import type { Bound } from '../db/index.js';
import { pricedAttemptInsert } from '../db/runs/claim-companions.js';
import { settleAttemptCost } from '../db/runs/attempt-accounting.js';
import type { ProjectKey } from '../read/scope.js';
import type { WorkerPrincipal } from './worker-lease.js';
import { seedForStage } from './budget-policy.js';

interface AttemptPrice { estimate: number; profileJson: string }
/** The claimed attempt's row; `agentVersion` is the version the claim reported for the harness the run is held on, null where it reported none. */
export function recordPricedAttemptWrite(
  scope: ProjectKey, attempt: { runId: string; attemptId: string; worker: WorkerPrincipal; now: number; price?: AttemptPrice; agentVersion: string | null },
): Bound {
  const { runId, attemptId, worker, now, price, agentVersion } = attempt;
  return pricedAttemptInsert.bind(worker.credentialId, worker.machineId, now, worker.runnerId, price?.estimate ?? seedForStage(''), price?.profileJson ?? null, agentVersion, scope.projectId, runId, attemptId, worker.runnerId, worker.credentialId);
}

/** Cost can settle only while this exact attempt remains under the authenticated live lease. */
export function settleAttemptCostStatement(
  scope: ProjectKey, runId: string, attemptId: string, worker: WorkerPrincipal,
  now: number, cost: number | null, source: string | null,
): Bound<never,'write'> {
  if (cost !== null && (!Number.isFinite(cost) || cost < 0)) throw new Error('Attempt cost must be finite and nonnegative');
  return settleAttemptCost({projectId:scope.projectId,runId,attemptId,worker},now,{cost,source});
}

