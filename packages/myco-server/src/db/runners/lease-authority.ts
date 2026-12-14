import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { SQL_NOW_MS, runDeadlineSql } from '../../core/run-deadline.js';
import type { LeaseHolder } from '../../core/worker-lease.js';
import { runnerCredentialAuthority } from './credentials.js';

/** A lease binds the runner and a credential of its current epoch. */
export function workerLeaseAuthority(worker: LeaseHolder, now: number, attemptId?: string | null, executionTime = false): { sql: string; params: unknown[] } {
  const instant = executionTime ? `MAX(?, ${SQL_NOW_MS})` : '?';
  const attempt = attemptId === undefined ? '' : ' AND dispatched_by = ?';
  const attemptParams = attemptId === undefined ? [] : [attemptId];
  return {
    sql: `status = '${runStatus.key.running}' AND lease_expires_at > ${instant} AND leased_by IS NULL
      AND EXISTS (SELECT 1 FROM runner_credentials caller
        WHERE caller.id = ? AND caller.runner_id = agent_runs.leased_runner_id AND ${runnerCredentialAuthority('caller', instant)})${attempt}`,
    params: [now, worker.credentialId, now, ...attemptParams],
  };
}

/** A renewal requires the current attempt to remain inside its deadline. */
export function renewingLeaseAuthority(worker: LeaseHolder, now: number, dispatchedBy?: string | null, executionTime = false): { sql: string; params: unknown[] } {
  const authority = workerLeaseAuthority(worker, now, dispatchedBy, executionTime);
  const instant = executionTime ? `MAX(?, ${SQL_NOW_MS})` : '?';
  return { sql: `${authority.sql} AND ${runDeadlineSql()} > ${instant}`, params: [...authority.params, now] };
}
