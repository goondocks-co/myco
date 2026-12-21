import { updateHint } from '../db/server-updates/requests.js';
import type { ModelCatalog } from '@goondocks/myco-shared/execution-profile';
import type { RunnerAvailability } from '@goondocks/myco-shared/runner-fleet';
import { readRunner, rotateRunnerCredential, runnerWindowOpensAt } from '../auth/runners.js';
import { RunnerWriteRefused } from '../auth/write-authority-store.js';
import { SERVER_SCHEMA_VERSION } from '../constants.js';
import { commit } from '../db/index.js';
import { schemaVersion } from '../read/meta.js';
import { emit } from '../telemetry.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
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
  async contact({ db, runnerId, credentialId, expiresAt, deploymentId, now }: RunnerCaller, { machineId, os, version, readiness, update: sent }: RunnerReport) {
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
    return {
      // Migrations may advance the store before the new Worker starts serving it.
      schemaVersion: storedSchema === null ? null : Math.min(storedSchema, SERVER_SCHEMA_VERSION),
      receipt,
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
};

/** What a runner can run now, as it reports it. */
export interface WorkOffer { harnesses: OfferedHarness[]; capabilities: string[] }

/**
 * Take the next run this runner can run, or say why there is none. The queue picks the run and its Project: the offer names
 * neither. Every claim is recorded as contact whatever it answers, so a runner told there is no work shows as attached.
 */
export async function claimWork(env: ServerEnv, { runnerId, credentialId, now }: Pick<RunnerCaller, 'runnerId' | 'credentialId' | 'now'>, { harnesses, capabilities }: WorkOffer) {
  const principal: WorkerPrincipal = { kind: 'runner', runnerId, credentialId, machineId: null };
  // Profile resolution consumes the offers admitted by this claim.
  await commit(env.db, runnerContactWrite(env.db, { runnerId, offers: harnesses, capabilities, now }));
  const outcome = await claimNextRun(env, { principal, harnesses, capabilities, now });
  if (!outcome.claimed) await commit(env.db, runnerContactWrite(env.db, { runnerId, reason: outcome.reason, now }));
  return outcome;
}
