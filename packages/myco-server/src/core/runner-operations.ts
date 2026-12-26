import { updateHint } from '../db/server-updates/requests.js';
import type { ModelCatalog } from '@goondocks/myco-shared/execution-profile';
import type { RunnerAvailability } from '@goondocks/myco-shared/runner-fleet';
import { readRunner, rotateRunnerCredential, runnerAcceptsWork, runnerWindowOpensAt } from '../auth/runners.js';
import { RunnerWriteRefused } from '../auth/write-authority-store.js';
import { SERVER_SCHEMA_VERSION } from '../constants.js';
import { SERVER_RELEASE } from './server-release.js';
import { operatorTarget } from './server-updates.js';
import { commit } from '../db/index.js';
import { schemaVersion } from '../read/meta.js';
import { emit } from '../telemetry.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { reportedSignOuts } from '../db/agents/health.js';
import { goneSignIns } from '../db/agents/logins.js';
import { queuedTries } from '../db/runs/queue.js';
import { runnerOwnSignInReady } from '@goondocks/myco-shared/runner-fleet';
import type { TestReport } from '@goondocks/myco-shared/agents-list';
import { askForRecheck, claimTest, reportAgentTest } from './agent-tests.js';
import { claimNextRun } from './harness.js';
import { recordModelCatalog } from './model-catalogs.js';
import { parseRunnerUpdateReport, readRunnerUpdateReceipt, readRunnerUpdateRequest, runnerUpdateReportStatements } from './runner-updates.js';
import { runnerContactWrite, runnerObservation } from './worker-contacts.js';
import type { WorkerPrincipal } from './worker-lease.js';
import type { OfferedHarness } from './worker-selection.js';

/** The runner a request speaks for, with a store that writes only while its credential holds. */
export interface RunnerCaller {
  db: RelationalStore;
  runnerId: string;
  credentialId: string;
  expiresAt: number;
  deploymentId: string;
  /** The platform this server runs on, which names the command that updates it. */
  platform: ServerEnv['platform'];
  now: number;
}

/** What a runner reports of its machine. It is kept as metadata and never proves who is asking. */
export interface RunnerReport {
  machineId: string | null;
  os: string | null;
  version: string | null;
  readiness: { arch: string | null; state: RunnerAvailability; reason: string } | null;
  /** The update report as sent, or undefined where the runner sent none. */
  update: unknown;
}

/** What a runner does for itself with its own credential. */
export const runnerOperations = {
  /**
   * The report is recorded, and the answer is the runner's registration as this Deployment holds it after that write, so
   * a client that lost its registration reply recovers its record here.
   */
  async contact({ db, runnerId, credentialId, expiresAt, deploymentId, platform, now }: RunnerCaller, { machineId, os, version, readiness, update: sent }: RunnerReport) {
    const update = sent === undefined ? null : parseRunnerUpdateReport(sent, ({ field, disposition }) =>
      emit({ kind: 'runner_update_metadata', reason: 'invalid_field', runnerId, field, disposition }));
    await commit(db, runnerContactWrite(db, { runnerId, machineId, os, version, now }),
      ...(readiness === null ? [] : [runnerObservation(runnerId, readiness, now)]),
      ...(update === null ? [] : await runnerUpdateReportStatements(runnerId, update)));
    const runner = await readRunner(db, runnerId);
    if (runner === null) throw new Error('an authenticated runner has no row');
    if (runner.state === 'removed') throw new RunnerWriteRefused();
    const receipt = update === null ? null : await readRunnerUpdateReceipt(db, runnerId, update);
    const storedSchema = await schemaVersion(db);
    const target = operatorTarget({ platform });
    // What the runner follows when it updates itself, and which command updates this server. A source build has no release to follow.
    const serving = { ...(SERVER_RELEASE === 'source' ? {} : { release: SERVER_RELEASE }), ...(target === null ? {} : { target }) };
    return {
      // Migrations may advance the store before the new Worker starts serving it.
      schemaVersion: storedSchema === null ? null : Math.min(storedSchema, SERVER_SCHEMA_VERSION),
      receipt,
      serving,
      runner: { id: runner.id, name: runner.name, state: runner.state, deploymentId },
      credential: { id: credentialId, expiresAt, refreshAfter: runnerWindowOpensAt(expiresAt) },
      ...await updateHint(db, { runnerId }, now),
      updateRequest: await readRunnerUpdateRequest(db, runnerId),
    };
  },
  /** Bind the successor the runner staged; see `rotateRunnerCredential` for idempotence and the refresh window. */
  rotate: ({ db, now, ...credential }: RunnerCaller, { candidate }: { candidate: unknown }) => rotateRunnerCredential(db, credential, candidate, now),
  /** The models the runner listed for one agent it offers. */
  recordModels: ({ db, runnerId, now }: RunnerCaller, catalog: ModelCatalog) => recordModelCatalog(db, { owner: { kind: 'runner', runnerId }, catalog, now }),
  /** How a test this runner claimed goes. Another runner's test, and one whose time ran out, is not its to report. */
  reportTest: ({ db, runnerId, now }: RunnerCaller, { testId, report }: { testId: string; report: TestReport }) => reportAgentTest({ db }, runnerId, testId, report, now),
};

/** What a runner can run now, as it reports it. */
export interface WorkOffer {
  harnesses: OfferedHarness[]; capabilities: string[];
  /** The logins this runner holds a sign-in of its own for. */
  signIns: string[];
}

/**
 * Take the next test asked of this runner, else the next run it can run, or say why there is none. The queue picks the run and its Project: the offer names
 * neither. Every claim is recorded as contact whatever it answers, so a runner told there is no work shows as attached.
 */
export async function claimWork(env: ServerEnv, { runnerId, credentialId, now }: Pick<RunnerCaller, 'runnerId' | 'credentialId' | 'now'>, { harnesses, capabilities, signIns }: WorkOffer) {
  const principal: WorkerPrincipal = { kind: 'runner', runnerId, credentialId, machineId: null };
  const signedOut = harnesses.filter(offer => !runnerOwnSignInReady(offer)).map(offer => offer.id);
  // Profile resolution consumes the offers admitted by this claim.
  await commit(env.db, runnerContactWrite(env.db, { runnerId, offers: harnesses, capabilities, now }), ...(signedOut.length === 0 ? [] : [reportedSignOuts(runnerId, signedOut)]));
  const removed = await goneSignIns(env.db, signIns);
  const answer = removed.length === 0 ? {} : { removedLogins: removed };
  const asking = { runnerId, harnesses, capabilities, now };
  const nextTest = async () => await runnerAcceptsWork(env.db, runnerId) ? claimTest(env, asking) : null;
  const test = await nextTest();
  if (test !== null) return { claimed: true as const, ...test, ...answer };
  const outcome = await claimNextRun(env, { principal, harnesses, capabilities, now });
  if (!outcome.claimed) {
    // Jobs that already failed on an entry never try it again themselves, so a test does.
    const recheck = outcome.reason === 'no_harness' && await askForRecheck(env, asking, await queuedTries(env.db)) ? await claimTest(env, asking) : null;
    if (recheck !== null) return { claimed: true as const, ...recheck, ...answer };
    await commit(env.db, runnerContactWrite(env.db, { runnerId, reason: outcome.reason, now }));
  }
  return { ...outcome, ...answer };
}
