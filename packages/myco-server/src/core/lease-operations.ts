import type { StepPage } from '@goondocks/myco-shared/worker-steps';
import { STEP_ATTEMPT_UNHELD, storeStepPage } from '../db/runs/steps.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { captureMask, maskFields } from './capture-mask.js';
import { endLeasedRun, renewLease } from './harness.js';
import { updateHint } from '../db/server-updates/requests.js';
import { emit, failureTelemetry } from '../telemetry.js';
import { readRunnerUpdateRequest } from './runner-updates.js';
import { LEASE_UNHELD, type NamedLease, type WorkerPrincipal } from './worker-lease.js';
import { prepareWorkerRepository } from './worker-repository.js';

/** A runner at the one run its request names. What it was told of that run at admission is checked again by each write. */
export interface LeaseCaller {
  worker: WorkerPrincipal;
  lease: NamedLease;
  /** When the request opened. A renewed lease is counted from here, as the runner counts it. */
  now: number;
  clock: () => number;
}

/** The fields of a step whose words come from the agent. */
const STEP_TEXT = ['callId', 'tool', 'target'] as const;

type RunEnd = Omit<Parameters<typeof endLeasedRun>[2], 'projectId' | 'runId' | 'attemptId'>;

/** What a runner does with the run it holds, and with the log of an attempt it drove. */
export const leaseOperations = {
  /**
   * Every way a run is not held reads the same to a renewal: the runner stops driving it. A held one also hears of a
   * waiting server update, and of an update asked of the machine itself, so a machine at work starts either. What
   * couldn't be read is recorded and comes with the next renewal.
   */
  async renew({ db, worker, lease, now, clock }: LeaseCaller & { db: RelationalStore }) {
    const renewed = lease.standing === 'held' ? await renewLease({ db }, { principal: worker, now, clock }, lease) : null;
    if (!renewed?.held) return { held: false, reason: LEASE_UNHELD.stale };
    const unread = (error: unknown): void => emit({ kind: 'update_hint_failed', runnerId: worker.runnerId, ...failureTelemetry(error) });
    const [hint, updateRequest] = await Promise.all([
      updateHint(db, { runnerId: worker.runnerId }, now).catch((error: unknown) => { unread(error); return {}; }),
      readRunnerUpdateRequest(db, worker.runnerId).catch((error: unknown) => { unread(error); return null; }),
    ]);
    return { held: true, expiresAt: renewed.expiresAt, leaseMs: renewed.expiresAt - now, ...hint, ...(updateRequest === null ? {} : { updateRequest }) };
  },
  /** End the run the lease holds. A second end, or one for a run that passed on, changes nothing. */
  async end({ db, worker, lease, now, clock }: LeaseCaller & { db: RelationalStore }, report: RunEnd): ReturnType<typeof endLeasedRun> {
    const { standing, ...run } = lease;
    return standing === 'held' ? endLeasedRun({ db }, { principal: worker, now, clock }, { ...report, ...run }) : { ended: false, reason: LEASE_UNHELD[standing] };
  },
  /** The attempt admits a page, not a live lease: a log delivered after its run ended or changed hands is still that attempt's. Its text is
   * masked with every stored and held key: a runner of an earlier release masks none, and one that can't be read is sent again. */
  async storeSteps({ db, wrappingKey, worker, lease, now }: LeaseCaller & Pick<ServerEnv, 'db' | 'wrappingKey'>, page: StepPage): ReturnType<typeof storeStepPage> {
    if (lease.standing !== 'held') return { stored: false, reason: STEP_ATTEMPT_UNHELD };
    const mask = await captureMask({ db, wrappingKey });
    const steps = page.steps.map((step) => ({ ...step, ...maskFields(mask, { ...step }, STEP_TEXT) }));
    const shapes: Record<string, number> = {};
    for (const [shape, count] of Object.entries(page.unrecognized.shapes)) { const masked = mask(shape); shapes[masked] = (shapes[masked] ?? 0) + count; }
    return storeStepPage(db, { projectId: lease.projectId }, lease.runId, { ...page, steps, unrecognized: { ...page.unrecognized, shapes } }, worker, now);
  },
};

/** Open or pin the repository of the run the lease holds. */
export async function openLeasedRepository(env: ServerEnv, { worker, lease, clock }: LeaseCaller, request: Record<string, unknown>) {
  const { standing, ...run } = lease;
  return standing === 'held' ? prepareWorkerRepository(env, { worker, clock }, { ...run, body: request }) : { held: false, reason: LEASE_UNHELD[standing] };
}
