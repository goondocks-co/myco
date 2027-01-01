import { leasedRepository, leaseOperation, runnerOperation, workClaim } from '../auth/operation-handler.js';
import { finishedRun } from '@goondocks/myco-shared/vocabulary';
import { isOfferUnavailableReason, parseHarnessSignInFailure } from '@goondocks/myco-shared/runner-fleet';
import { parseHarnessStop } from '@goondocks/myco-shared/run-text';

import { parseWorkerAccounting, WorkerUsageError } from '@goondocks/myco-shared/worker-usage';
/**
 * The worker control plane: claim, lease, end, and the step log a worker observed.
 *
 * A worker is not a member doing member work and not the run it drives. It
 * holds a Deployment-scoped credential, takes one run at a time from the claim
 * queue, and holds that run on a lease it renews. The model it launches never
 * reaches these routes: the harness child speaks the run-scoped MCP surface and
 * nothing else, and the run credential this route answers with is refused here.
 *
 * Every decision is `core/harness.ts`'s; these handlers decide only how a
 * worker asks and how it is answered. An outcome a worker can act on — no work,
 * no harness it can run, a lease it no longer holds — is answered in the
 * route's own shape rather than refused: none of them is a failure of
 * authority, and a worker's next poll is the right response to all three. A
 * body that does not parse is a different thing and is refused.
 */
import { readTestReport } from '../core/agents/tests.js';
import { reportedVersion, type OfferedHarness } from '../core/worker-selection.js';
import { WORKER_HEARTBEAT_MS, WORKER_LEASE_MS, WORKER_POLL_IDLE_MS } from '../constants.js';
import { objectBody, ok } from './scope.js';
import { RepositoryInputError } from '@goondocks/myco-shared/repository';
import { parseModelCatalog, parseProfileRefusal, type ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import { parseStepPage, WorkerStepsError } from '@goondocks/myco-shared/worker-steps';
import { MYCO_TOOL_OPS } from '../mcp/run-surface.js';

const LOGIN_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_SIGN_INS = 64;
const HARNESS_ID_SHAPE = /^[a-z0-9-]{1,64}$/;

/** The harnesses a worker offers, as it reports them. An id the Deployment does not know simply matches no preference. */
function offered(value: unknown): OfferedHarness[] {
  if (!Array.isArray(value)) return [];
  const out: OfferedHarness[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object') continue;
    const { id, installed, authenticated, profile, unavailableReason, signInFailure, version } = entry as Record<string, unknown>;
    const capability = offeredProfile(profile);
    const agentVersion = reportedVersion(version);
    if (typeof id === 'string' && HARNESS_ID_SHAPE.test(id)) out.push({ id, ...(installed === undefined ? {} : { installed: installed === true }), authenticated: authenticated === true, ...(isOfferUnavailableReason(unavailableReason) ? { unavailableReason, signInFailure: parseHarnessSignInFailure(signInFailure) } : {}), ...(capability === undefined ? {} : { profile: capability }), ...(agentVersion === undefined ? {} : { version: agentVersion }) });
  }
  return out;
}

function offeredProfile(value: unknown): ProfileCapability | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { model, efforts } = value as Record<string, unknown>;
  if (!(model === 'flag' || model === 'config' || model === 'none') || !Array.isArray(efforts)
    || efforts.length > 16 || !efforts.every((effort) => typeof effort === 'string' && effort.length <= 64)) return undefined;
  return { model, efforts };
}

/**
 * Take the next run this worker can run, or answer that there is none.
 *
 * The answer carries a run credential and, where the Deployment holds one, the
 * harness credential the run's child reads. Both are the Deployment's authority
 * and are issued only to the authenticated runner holding the attempt.
 */
export const handleWorkerClaim = workClaim(objectBody((asked) => ({
  harnesses: offered(asked.harnesses),
  capabilities: Array.isArray(asked.capabilities) ? asked.capabilities.filter((value): value is string => typeof value === 'string') : [],
  signIns: Array.isArray(asked.signIns) ? asked.signIns.slice(0, MAX_SIGN_INS).flatMap(({ loginId } = {}) => typeof loginId === 'string' && LOGIN_ID_SHAPE.test(loginId) ? [loginId] : []) : [],
})), (outcome) => {
  // The Deployment decides the cadence and says it on every answer: a worker
  // carries none of its own, so a lease changed here changes what every
  // attached worker does without shipping one.
  const removed = 'removedLogins' in outcome ? { removedLogins: outcome.removedLogins } : {};
  if (!outcome.claimed) return ok({ persisted: true, claimed: false, reason: outcome.reason, pollAfterMs: WORKER_POLL_IDLE_MS, ...removed });
  if ('test' in outcome) return ok({ persisted: true, claimed: true, heartbeatMs: WORKER_HEARTBEAT_MS, test: outcome.test, credentialEnv: outcome.credentialEnv, ...removed });
  // `leaseMs` is the lease granted from this request's admission. A worker
  // counts it down on its own clock from when it sent the claim, so the two
  // machines' clocks never have to agree.
  return ok({ persisted: true, claimed: true, heartbeatMs: WORKER_HEARTBEAT_MS, leaseMs: WORKER_LEASE_MS, run: outcome.run, ...removed });
});

/** Take one report of a test this runner claimed. `held: false` tells any other runner, and a late one, to stop. */
export const handleWorkerTest = runnerOperation('reportTest', (body, { testId }) => objectBody((asked) => {
  const report = readTestReport(asked);
  return report === null ? ok({ persisted: false, code: 'parse', reason: 'a test report carries the steps done in order, a state of running, worked or failed, and a page to approve only where one is open' })
    : { testId: testId ?? '', report };
})(body), (result) => ok({ persisted: true, ...result }));

/** Answers what a body's own fields get wrong in the route's shape. Any other error is the Deployment's. */
function misread(error: unknown): Response {
  if (error instanceof WorkerUsageError || error instanceof RepositoryInputError || error instanceof WorkerStepsError) return ok({ persisted: false, code: 'parse', reason: error.message });
  throw error;
}
/** What a request naming no run is told, and how the rest of one that names a run is read. */
const onRun = <Ask>(unnamed: Record<string, unknown>, read: (asked: Record<string, unknown>) => Ask | Response) => ({
  unnamed: () => ok(unnamed),
  decode: (asked: Record<string, unknown>) => { try { return read(asked); } catch (error) { return misread(error); } },
});
/** The attempt a worker drives is read as every accounting is, so one it cannot have been given is refused rather than unheld. */
const readableAttempt = ({ attemptId }: Record<string, unknown>) => void parseWorkerAccounting({ attemptId });

/** Extend the lease on a run this worker holds. `held: false` tells a worker another holds its run now, so it stops driving it. */
export const handleWorkerLease = leaseOperation('renew', onRun({ persisted: true, held: false, reason: 'lease names a projectId and a runId' }, readableAttempt),
  (outcome) => ok({ persisted: true, ...outcome }), misread);

/** End a run this worker leases. The lease authorizes the write; the run's own credential never ends its run. */
export const handleWorkerEnd = leaseOperation('end', onRun({ persisted: true, ended: false, reason: 'end names a projectId and a runId' }, (asked) => {
  if (!finishedRun(asked.status)) return ok({ persisted: true, ended: false, reason: `end names a status of ${finishedRun.values.join(' or ')}` });
  const { attemptId: _attempt, ...accounting } = parseWorkerAccounting(asked);
  return {
    status: asked.status, ...accounting, error: typeof asked.error === 'string' ? asked.error : null,
    refusal: parseProfileRefusal(asked.refusal), repositoryFailure: asked.repositoryFailure, harnessStop: parseHarnessStop(asked.harnessStop),
  };
}), (outcome) => ok({ persisted: true, ...outcome }), misread);

/** Repository access and commit pinning under the worker's lease. What a request asks of it is read against the run, once the lease is known to hold. */
export const handleWorkerRepository = leasedRepository(onRun({ persisted: false, code: 'parse', reason: 'repository names a projectId and a runId' }, (asked) => {
  readableAttempt(asked);
  return asked;
}), (result) => Response.json({ persisted: true, ...result }, { headers: { 'cache-control': 'no-store' } }), misread);

/**
 * Store the models a worker listed for one harness it offers. A catalog this Deployment cannot read — one naming no
 * harness whose models Settings configures — is answered `recorded: false` with why, in the route's own shape: the
 * worker drops it and lists again later.
 */
export const handleWorkerModels = runnerOperation('recordModels', objectBody((asked) => parseModelCatalog(asked.catalog)
  ?? ok({ persisted: true, recorded: false, reason: 'the list names no agent whose models Settings sets, or no source, sign-in, listing time or models' })),
(result, { models }) => ok(result.recorded ? { persisted: true, recorded: true, models: models.length }
  : { persisted: true, ...result, reason: 'List the models again; this list is no longer current.' }));

/** Take back the attempt this runner stopped so that its machine could update. One that ended first is not held. */
export const handleWorkerHandBack = runnerOperation('handBack', objectBody(({ attemptId }) => typeof attemptId === 'string' ? { attemptId }
  : ok({ persisted: true, handedBack: 0, reason: 'a job is given back by its attemptId' })), (outcome) => ok({ persisted: true, ...outcome }));

/**
 * Store one page of the step log a worker observed for an attempt it drove (`db/runs/steps.ts`). The attempt, not a
 * live lease, admits it: a log a worker delivers after its run ended or changed hands is filed under the attempt that
 * observed it, and changes nothing about how the run ended. A page that does not parse is refused whole.
 */
export const handleWorkerSteps = leaseOperation('storeSteps', onRun({ persisted: false, code: 'parse', reason: 'a step page names a projectId and a runId' },
  ({ projectId: _project, runId: _run, ...page }) => parseStepPage(page, MYCO_TOOL_OPS)), (outcome) => ok({ persisted: true, ...outcome }), misread);
