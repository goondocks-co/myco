import { read } from '../index.js';
import { renewingLeaseAuthority } from '../runners/lease-authority.js';
import { runnerCredentialAuthority, type RunnerExpiry } from '../runners/credentials.js';
import type { LeaseHolder } from '../../core/worker-lease.js';

export interface RunnerEvidence { id: string; removedAt: number | null; live: number }
export type RunnerQuery = LeaseHolder & { now: number; expiry: RunnerExpiry };
const credential = (expiry: RunnerExpiry) => read<[runner: string, token: string, now: number], RunnerEvidence>({
  name: `authz.runner.${expiry}`,
  sql: `SELECT r.id,r.removed_at AS removedAt,${runnerCredentialAuthority('c', '?3', expiry)} AS live
    FROM runners r JOIN runner_credentials c ON c.runner_id=r.id WHERE r.id=?1 AND c.id=?2`,
});
const credentials = { live: credential('live'), lapsed: credential('lapsed') };
export const runnerEvidence = (runner: RunnerQuery) => credentials[runner.expiry].bind(runner.runnerId, runner.credentialId, runner.now);

export interface LeaseQuery { worker: RunnerQuery; projectId: string; runId: string; attempt?: string }
interface LeaseEvidence { current: number; observed: number; foreignAttempt: number }
const lease = (attempt: boolean) => {
  const authority = renewingLeaseAuthority({ kind: 'runner', runnerId: '', credentialId: '' }, 0, attempt ? '' : undefined);
  return read<unknown[], LeaseEvidence>({
    name: attempt ? 'authz.attempt' : 'authz.lease',
    sql: `SELECT EXISTS(SELECT 1 FROM agent_runs WHERE project_id=? AND id=? AND ${authority.sql}) AS current,
      EXISTS(SELECT 1 FROM agent_run_attempts WHERE project_id=? AND run_id=? AND attempt_id=? AND runner_id=?) AS observed,
      EXISTS(SELECT 1 FROM agent_runs WHERE dispatched_by=? AND id=? AND leased_runner_id=? AND project_id<>?) AS foreignAttempt
      FROM projects WHERE project_id=?`,
  });
};
const byAttempt = lease(true);
const byRun = lease(false);
export function leaseEvidence({ worker, projectId, runId, attempt }: LeaseQuery) {
  const { params } = renewingLeaseAuthority(worker, worker.now, attempt);
  return (attempt === undefined ? byRun : byAttempt).bind(projectId, runId, ...params,
    projectId, runId, attempt ?? null, worker.runnerId, attempt ?? null, runId, worker.runnerId, projectId, projectId);
}
