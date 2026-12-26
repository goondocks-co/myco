/** Attempt cost settlement. */
import type { LeaseHolder } from '../../core/worker-lease.js';
import { write, type BindValue, type Bound, type Statement } from '../index.js';
import { workerLeaseAuthority } from '../runners/lease-authority.js';
import { leaseShape, shapedStatements } from './statement-shapes.js';

const settlements = shapedStatements<Statement<BindValue[], never, 'write'>>();

/** Cost can settle only while this exact attempt remains under the authenticated live lease. */
export function settleAttemptCost(
  attempt: { projectId: string; runId: string; attemptId: string; worker: LeaseHolder }, now: number, settled: { cost: number | null; source: string | null },
): Bound<never, 'write'> {
  const { projectId, runId, attemptId, worker } = attempt;
  const authority = workerLeaseAuthority(worker, now, attemptId, true);
  const definition = settlements(leaseShape(attemptId), shape => write<BindValue[]>({ name: `runs.settleAttemptCost${shape}`, sql:
    `UPDATE agent_run_attempts SET cost_usd=?,cost_source=? WHERE project_id=? AND run_id=? AND attempt_id=?
    AND EXISTS(SELECT 1 FROM agent_runs WHERE project_id=? AND id=? AND ${authority.sql})` }));
  return definition.bind(settled.cost, settled.source, projectId, runId, attemptId, projectId, runId, ...(authority.params as BindValue[]));
}
