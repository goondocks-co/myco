import { runStatus, terminalRun } from '@goondocks/myco-shared/vocabulary';
/** Shared admission for the live run principal and the retained runtime protocol. */
import { attemptOf, runDeadline } from '../core/run-deadline.js';
export { runDeadline } from '../core/run-deadline.js';
import type { HeldRun, RunRow, RunCaller } from '../db/runs/lifecycle.js';
import type { RunControlName } from '../core/run-controls.js';
import { endedAnswer } from '../core/run-postconditions.js';
import { strictName } from '@goondocks/myco-shared/run-text';
import { decodeRunUpdate, RUN_UPDATE_FIELDS } from './run-fields.js';

export const IN_PROCESS_SCOPE = 'this run credential is not for in-process embedding work';
type RunControlAdmission = { held: true; run: HeldRun; settled?: Response } | { held: false };

/** Whether a run may make one of its own controls now, as its row reads at admission. A run that has ended is admitted to nothing but its own ending's answer. */
export function decideRunControl(run: HeldRun, control: RunControlName, offer: Record<string, unknown>, now: number, work: boolean, enabled: boolean): RunControlAdmission {
  const claiming = control === 'claim';
  if ((claiming ? offer.id : offer.runId) !== run.id) return { held: false };
  if (terminalRun(run.status)) {
    const settled = closeRetry(run, control, offer);
    return settled === null ? { held: false } : { held: true, run, settled };
  }
  if (claiming && !work) return { held: false };
  if (control === 'embedding-step' && !enabled) return { held: false };
  const pending = run.status === runStatus.key.pending || (run.status === runStatus.key.queued && claiming);
  if (pending && !claiming && control !== 'update') return { held: false };
  if (!isLiveRun(pending ? { ...run, status: runStatus.key.running } : run, now)) return { held: false };
  if (claiming && strictName(offer.task) !== null && offer.task !== run.task) return { held: false };
  return { held: true, run };
}

/** A closed run acknowledges its ending without admitting another write. */
function closeRetry(run: RunRow, control: RunControlName, offer: Record<string, unknown>): Response | null {
  if (control !== 'update') return null;
  const update = offer.update;
  if (typeof update !== 'object' || update === null || Array.isArray(update) || !('status' in update)) return null;
  if (!terminalRun(update.status) || Object.keys(update).some(key => !Object.hasOwn(RUN_UPDATE_FIELDS, key))) return null;
  const decoded = decodeRunUpdate(update as Record<string, unknown>, run.harness);
  const ended = decoded === null ? null : endedAnswer(run.status, decoded.status);
  return ended === null ? null : Response.json({ persisted: true, ...ended });
}

/** The run's own write authority: the attempt its admission read, under the credential that proved it. */
export function attemptCaller(run: HeldRun, tokenId: string, now: number, clock: () => number): RunCaller & { attempt: number } {
  return { tokenId, now, clock, deadline: runDeadline(run), attempt: attemptOf(run) };
}

/**
 * True while a run's runtime is taken to be alive: the row is `running`, this
 * instant is inside the run's own bound, and any lease on it is still held. One
 * predicate serves the run routes and the run principal on MCP.
 *
 * The two clocks answer different questions and both must hold. The bound is
 * the task's budget, which a run outruns when its harness hangs. The lease is
 * the worker's liveness, which lapses when the worker goes away — and once it
 * has, another worker may take the run, so the credential of the worker that
 * lost it must stop resolving before that happens rather than after.
 */
export function isLiveRun(run: RunRow, now: number): boolean {
  if (run.status !== runStatus.key.running) return false;
  if (run.leaseExpiresAt !== null && run.leaseExpiresAt <= now) return false;
  return runDeadline(run) > now;
}
