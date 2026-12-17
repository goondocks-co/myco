import { runStatus } from '@goondocks/myco-shared/vocabulary';
/** The authority a run's own writes hold: the run still stands where the write may be made, under the caller that dispatched it. */
import { ATTEMPT_SQL } from '../../core/run-deadline.js';
import { CAPABILITY_ON_SQL, PROJECT_WORK_SQL } from '../settings/admission.js';
import { textDigest } from '../composed-statements.js';
import { LIVE_RUN_STATUSES, UNCLAIMED_RUN_STATUSES } from '../run-statuses.js';
import { assertion, refusalCode, type BindValue, type Bound, type Statement } from '../index.js';
import { runCallerGuard } from './claim.js';
import type { RunCaller } from './lifecycle.js';

/** A run write's batch carried no live run for its caller. */
export const RUN_WRITE_EXPIRED = refusalCode('run_write_expired');

const held = new Map<string, Statement<BindValue[], unknown, 'assertion'>>();

const RUNNING = `status = '${runStatus.key.running}'`;
/** Where a run must stand for each change it makes to itself: waiting for its claim, open to be updated or ended, running to report. */
const TRANSITIONS = { claim: UNCLAIMED_RUN_STATUSES, update: LIVE_RUN_STATUSES, report: RUNNING } as const;
export type RunTransition = keyof typeof TRANSITIONS;

/**
 * Stops the batch with `RUN_WRITE_EXPIRED` unless `caller` still holds the run, its attempt is still the run's where the
 * caller names one, and the run stands where `transition` starts, or is running where none is named.
 */
export function liveRunWrite(projectId: string, runId: string, caller: RunCaller, transition?: RunTransition): Bound<unknown, 'assertion'> {
  const guard = runCallerGuard(caller, transition === undefined ? RUNNING : TRANSITIONS[transition]);
  const attempt = caller.attempt === undefined ? [] : [caller.attempt];
  const when = `EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ? AND id = ?${guard.sql}${attempt.length === 0 ? '' : ` AND ${ATTEMPT_SQL} = ?`})`;
  let statement = held.get(when);
  if (statement === undefined) {
    statement = assertion<BindValue[]>({ name: `runs.liveRunWriteK${textDigest(when)}`, refusal: RUN_WRITE_EXPIRED, when });
    held.set(when, statement);
  }
  return statement.bind(projectId, runId, ...guard.params, ...attempt);
}

const attemptNamed = assertion<[project: string, run: string, token: string, attempt: number]>({ name: 'runs.attemptNamed', refusal: RUN_WRITE_EXPIRED,
  when: `EXISTS (SELECT 1 FROM agent_runs WHERE project_id = ?1 AND id = ?2 AND dispatched_by = ?3 AND ${ATTEMPT_SQL} = ?4)` });

/** Stops the batch with `RUN_WRITE_EXPIRED` once the run names another attempt. It holds after the attempt ended and its credential with it. */
export const attemptStands = (projectId: string, runId: string, tokenId: string, attempt: number): Bound<unknown, 'assertion'> =>
  attemptNamed.bind(projectId, runId, tokenId, attempt);

/** A run write's batch came after its Project stopped the work the run does. */
export const RUN_WORK_OFF = refusalCode('run_work_off');
const projectWork = assertion<[project: string]>({ name: 'runs.projectWork', refusal: RUN_WORK_OFF, when: PROJECT_WORK_SQL });
const capabilityWork = assertion<[project: string, capability: string]>({ name: 'runs.capabilityWork', refusal: RUN_WORK_OFF, when: CAPABILITY_ON_SQL });

/** Stops the batch with `RUN_WORK_OFF` unless the Project is live and, where the run's task runs behind a capability, keeps it on. */
export const runWorkOn = (projectId: string, capability: string | null): Bound<unknown, 'assertion'> =>
  capability === null ? projectWork.bind(projectId) : capabilityWork.bind(projectId, capability);
