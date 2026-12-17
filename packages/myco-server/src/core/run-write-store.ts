import type { RelationalStore } from './adapters.js';
import { refused } from '../db/index.js';
import { boundWriteGuardStore } from '../db/kernel/guarded-store.js';
import { attemptStands, liveRunWrite, RUN_WORK_OFF, RUN_WRITE_EXPIRED, runWorkOn, type RunTransition } from '../db/runs/live-run-write.js';
import { type RunCaller } from '../db/runs/lifecycle.js';

export class RunWriteExpired extends Error {
  constructor() { super('credential holds no live run'); }
}

/** The run still holds, but its Project stopped the work it does. */
export class RunWorkOff extends Error {
  constructor() { super('the Project turned off the work this run does'); }
}

function runWriteRefusal(error: unknown): never {
  if (refused(error, RUN_WRITE_EXPIRED)) throw new RunWriteExpired();
  if (refused(error, RUN_WORK_OFF)) throw new RunWorkOff();
  throw error;
}

/**
 * Run mutations and their authority assertions commit in one atomic store batch, checked before and after the writes.
 * `work` also holds them to the Project doing that run's work, under the capability its task runs behind, if it has one.
 */
export function runWriteStore(db: RelationalStore, projectId: string, runId: string, caller: RunCaller, work?: { capability: string | null }): RelationalStore {
  const assertion = () => liveRunWrite(projectId, runId, caller);
  return boundWriteGuardStore(db, assertion, runWriteRefusal, { before: () => work ? [runWorkOn(projectId, work.capability)] : [], after: () => [assertion()] });
}

/** The same for one change a run makes to itself, checked before it alone: the change may end the authority it is written under. */
export function runTransitionStore(db: RelationalStore, projectId: string, runId: string, caller: RunCaller, transition: RunTransition): RelationalStore {
  return boundWriteGuardStore(db, () => liveRunWrite(projectId, runId, caller, transition), runWriteRefusal);
}

/** Every write through this store is credited to one attempt of a run, whatever became of it, and commits only while the run still names that attempt. */
export function attemptStore(db: RelationalStore, projectId: string, runId: string, tokenId: string, attempt: number): RelationalStore {
  return boundWriteGuardStore(db, () => attemptStands(projectId, runId, tokenId, attempt), runWriteRefusal);
}
