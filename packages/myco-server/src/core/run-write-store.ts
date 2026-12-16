import type { RelationalStore } from './adapters.js';
import { refused } from '../db/index.js';
import { boundWriteGuardStore } from '../db/kernel/guarded-store.js';
import { liveRunWrite, RUN_WORK_OFF, RUN_WRITE_EXPIRED, runWorkOn } from '../db/runs/live-run-write.js';
import { type RunCaller } from '../db/runs/lifecycle.js';

export class RunWriteExpired extends Error {
  constructor() { super('credential holds no live run'); }
}

/** The run still holds, but its Project stopped the work it does. */
export class RunWorkOff extends Error {
  constructor() { super('the Project turned off the work this run does'); }
}

/**
 * Run mutations and their authority assertions commit in one atomic store batch, checked before and after the writes.
 * `work` also holds them to the Project doing that run's work, under the capability its task runs behind, if it has one.
 */
export function runWriteStore(db: RelationalStore, projectId: string, runId: string, caller: RunCaller, work?: { capability: string | null }): RelationalStore {
  const assertion = () => liveRunWrite(projectId, runId, caller);
  return boundWriteGuardStore(db, assertion, error => {
    if (refused(error, RUN_WRITE_EXPIRED)) throw new RunWriteExpired();
    if (refused(error, RUN_WORK_OFF)) throw new RunWorkOff();
    throw error;
  }, { before: () => work ? [runWorkOn(projectId, work.capability)] : [], after: () => [assertion()] });
}
