import type { QueueReason } from '@goondocks/myco-shared/runner-fleet';
import type { ServerEnv } from '../core/adapters.js';
import { RUNTIME_SERVED_TASKS } from '../core/worker-selection.js';
import { unclaimedDue } from '../db/runs/unclaimed.js';
import { readPulledWaiting } from './pulled-waiting.js';
import type { HoldReader } from './work-holds.js';

/** How long due work may wait with no machine taking it before it is told of. */
const UNTAKEN_WAIT_MS = 30 * 60_000;

/** Due work of one Project that no machine has taken for `UNTAKEN_WAIT_MS`, and what keeps the machines from it now. */
export interface UntakenWork {
  projectId: string; task: string; since: number; reason: QueueReason;
  /** The queued runs behind it, the oldest by id; null where a machine makes the run when it takes the work. */
  queued: { runs: number; oldestRunId: string } | null;
}

export async function untakenWork(env: ServerEnv, projects: readonly string[], reader: HoldReader): Promise<UntakenWork[]> {
  const cutoff = reader.now - UNTAKEN_WAIT_MS;
  const queued = (await unclaimedDue(env.db, projects, cutoff)).filter(({ task }) => !RUNTIME_SERVED_TASKS.includes(task));
  const pulled = await readPulledWaiting(env, { projects, now: reader.now, cutoff }, reader);
  const waits = await reader.waits([...queued, ...pulled].map(({ task }) => task));
  const reasonOf = (task: string): QueueReason => waits.get(task)?.reason ?? 'unavailable';
  return [
    ...queued.map((due): UntakenWork => ({ projectId: due.project_id, task: due.task, since: due.since, reason: reasonOf(due.task), queued: { runs: due.runs, oldestRunId: due.run_id } })),
    ...pulled.map((due): UntakenWork => ({ projectId: due.projectId, task: due.task, since: due.since, reason: reasonOf(due.task), queued: null })),
  ];
}
