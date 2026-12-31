import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet, rows } from '../index.js';
import { contextValue } from '../run-context.js';
import { RUN_ADMISSION_READY_SQL } from './live.js';

/** More than the logins any list of them holds. */
const NEXT_LOGINS_FOLLOWED = 50;

const liveness = read<[number], { workersBusy: number; runsQueued: number; ready: number }>({
  name: 'runs.workerLiveness', sql: `SELECT ${RUN_ADMISSION_READY_SQL} AS ready,
    (SELECT COUNT(DISTINCT CASE WHEN r.leased_runner_id IS NOT NULL THEN 'runner:' || r.leased_runner_id ELSE 'member:' || r.leased_by END)
      FROM agent_runs r INDEXED BY idx_agent_runs_claimable JOIN run_live l ON l.project_id=r.project_id AND l.run_id=r.id
      WHERE r.status='${runStatus.key.running}' AND r.lease_expires_at>?1 AND (r.leased_by IS NOT NULL OR r.leased_runner_id IS NOT NULL)) AS workersBusy,
    COALESCE((SELECT queued FROM admission_contribution WHERE scope='fleet' AND scope_key=''),0) AS runsQueued`,
});
export type WorkerLiveness = { state?: 'ready'; workersBusy: number; runsQueued: number }
  | { state: 'building'; workersBusy: null; runsQueued: null };

/** Busy identities come from current leases; the queued total comes from the fleet contribution. */
export async function workerLiveness(db: RelationalStore, now: number): Promise<WorkerLiveness> {
  const [[row]] = await readSet(db, liveness.bind(now));
  if (row === undefined) throw new Error('Worker liveness is unavailable');
  if (row.ready !== 1) return { state: 'building', workersBusy: null, runsQueued: null };
  return { workersBusy: row.workersBusy, runsQueued: row.runsQueued };
}

const statuses = read<[runs: string], { ref: string; status: string }>({ name: 'runs.statuses', sql: `WITH RECURSIVE went(ref,project_id,status,next,step) AS (
    SELECT j.value,r.project_id,r.status,${contextValue('fallbackRunId')},0 FROM json_each(?1) j
      JOIN agent_runs r ON r.project_id=substr(j.value,1,instr(j.value,'/')-1) AND r.id=substr(j.value,instr(j.value,'/')+1)
    UNION ALL SELECT w.ref,r.project_id,r.status,${contextValue('fallbackRunId')},w.step+1 FROM went w
      JOIN agent_runs r ON r.project_id=w.project_id AND r.id=w.next WHERE w.step<${NEXT_LOGINS_FOLLOWED}
  ) SELECT ref,status,MAX(step) FROM went GROUP BY ref` });
/**
 * The status of each of these runs, named `<project>/<run>`; one that is no longer kept is left out. Work a login refused
 * goes on as another run on the next one, so the status is that of the last run it went on as.
 */
export const runStatuses = (db: RelationalStore, runs: readonly string[]) => rows(db, statuses.bind(JSON.stringify(runs)));
