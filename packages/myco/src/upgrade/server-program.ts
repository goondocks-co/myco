import { randomUUID } from 'node:crypto';
import { confirm } from '../setup/prompt.js';
import { advanceServerUpdateSql, reconcileServingSql, SERVER_UPDATE_PROTOCOL, serverChannel, updateEligibility, acceptServerUpdateSql, refuseServerUpdateSql, reportServerUpdateSql, type UpdateResult, type UpdateAttempt } from '@goondocks/myco-shared/server-update';
import { getPluginVersion } from '../version.js';
import { CLOUDFLARE_ROLLBACK_COMMAND } from '../server/cloudflare-update-receipt.js';
import { afterRelease, OperatorRefusal, ReleaseNotAnswering } from '../server/cloudflare-operator.js';
import { awaitOperatorLock, withOperatorLock } from '../runtime/operator-lock.js';
import type { ServerHold } from '../member/server-hold.js';
import { operatorState, requireTarget, sameTarget, type Binding, type Journal } from '../runtime/operator-state.js';
import { afterRunnerUpdate, outsideRunnerUpdate } from '../runner/update.js';
import { ReleaseSourceUnavailable } from './release-resolver.js';
import { SERVER_PROGRAM_TIMEOUT_MS } from './operator-kick.js';
import type { GitHubRelease } from './release-assets.js';
import { readServerReleases, resolve, resumeProgram, stage, verifiedProgram } from './server-release.js';
import { operatorFor, stateFor, type Database, type HostedOptions, type Launch, type Operator, type OperatorOptions, type Mode, type Snapshot } from './operator-target.js';

/** The server takes no settings request now; `hold` says so where the server itself answered, and not a page in front of it. */
export class OperatorMaintenance extends Error {
  constructor(message: string, readonly hold?: ServerHold) { super(message); }
}
/** This machine's login to the server is missing or over: only signing in again replaces it. */
export class OperatorSignedOut extends Error {}

/** One action under the operation lock. A person's (`waits`, or how long at most) takes its turn after another; one that starts by itself is tried again later. */
export async function operatorAction<T>(options: OperatorOptions, run: (operator: Operator) => Promise<T>, waits: boolean | number = false) {
  const home = options.mycoHome;
  const { kind, operatorNotice } = stateFor(options);
  const action = async () => {
    try { return await run(operatorFor(options)); }
    catch (error) {
      if (error instanceof OperatorRefusal) operatorNotice.write(home, { message: error.message });
      throw error;
    }
  };
  return waits ? awaitOperatorLock(home, kind, action, waits === true ? {} : { limitMs: waits }) : withOperatorLock(home, kind, action);
}

export async function preflight(operator: Operator, options: OperatorOptions) {
  const db = await operator.connect();
  stateFor(options).operatorNotice.clear(options.mycoHome);
  return db;
}

async function admittedService(db: Database, pending: UpdateAttempt | null, clear?: () => void) {
  try { return await db.live(); }
  catch (error) {
    const reason = db.refusal?.(error);
    if (pending && reason) {
      if (!await db.write(refuseServerUpdateSql(pending, reason, Date.now()))) throw new Error('The pending update changed.', { cause: error });
      clear?.();
    }
    throw error;
  }
}

export function acceptedUpdate(db: Database, row: Snapshot) {
  return new Error(`Machine ${row.machineId} holds the accepted server update. Run myco server update --target ${db.target.target} there. Is that machine gone? ${db.recovery}`);
}

export async function observation(db: Database, binding: Binding, prior?: Snapshot) {
  const row = checkBinding(db, binding, prior ?? await db.read());
  if (row.state === 'accepted') throw acceptedUpdate(db, row);
  const live = await admittedService(db, row.id ? { ...row, id: row.id, attempt: randomUUID() } : null);
  if (live.servingVersion === row.servingVersion && live.servingRelease === row.servingRelease) return row;
  if (!await db.write(reconcileServingSql(row, live))) throw new Error('The operator changed. Run myco server update again.');
  return { ...row, ...live, newestRelease: null };
}

function checkBinding(db: Database, binding: Binding, row: Snapshot) {
  requireTarget(binding, db.target);
  if (!row.servingVersion || !row.servingRelease || !row.fingerprint || !row.generation || !matchesBinding(row, binding)) {
    throw new Error('Another machine holds this server. Check the operator on the server page.');
  }
  return { ...row, generation: row.generation, fingerprint: row.fingerprint, servingVersion: row.servingVersion, servingRelease: row.servingRelease };
}

export function matchesBinding(row: Snapshot, binding: Binding) {
  return row.fingerprint === binding.fingerprint && row.generation === binding.generation &&
    row.machineId === binding.machineId && row.memberId === binding.memberId;
}

type Settlement =
  | { stop: false; binding: Binding | null; db?: Database; releases?: GitHubRelease[] }
  | { stop: true; job?: Launch; versionId?: string };

async function admit(options: OperatorOptions, db: Database, job: Journal, configuredChannel: Snapshot['configuredChannel']) {
  const home = options.mycoHome;
  const { attemptFile } = operatorState(job.target);
  const live = await admittedService(db, job, () => attemptFile.clear(home));
  if (live.servingVersion !== job.servingVersion || live.servingRelease !== job.servingRelease) throw new Error('The serving release changed before admission.');
  if (serverChannel(job.servingRelease, configuredChannel) !== job.channel) {
    if (await db.write(refuseServerUpdateSql(job, 'wrong_channel', Date.now()))) attemptFile.clear(home);
    throw new Error('The server channel changed before admission.');
  }
  try { await options.settings(job.origin); }
  catch (error) {
    // Any other failure can be a server that this update repairs, so only an ended login refuses it.
    if (!(error instanceof OperatorSignedOut)) options.report?.(`Could not check this machine's login (${String(error)}). It is checked again after the update.`);
    else {
      if (await db.write(refuseServerUpdateSql(job, 'login_required', Date.now()))) attemptFile.clear(home);
      throw new Error(`This machine's login to the server has ended, so the update did not start. Run myco login ${job.origin}, then myco server update --target ${job.target}.`, { cause: error });
    }
  }
  if (!await db.write(acceptServerUpdateSql({ ...job, configuredChannel }, Date.now()))) {
    throw new Error('Server update admission refused. Check the pending request and serving version.');
  }
}

/** The operation lock covers the snapshot, local evidence and the conditional result. */
export async function settleAttempt(operator: Operator, options: OperatorOptions,
  mode: Mode, ready?: Database): Promise<Settlement> {
  const home = options.mycoHome;
  const { readAttempt, operatorRecovery, bindingFile, attemptFile, operatorNotice } = stateFor(options);
  let job = readAttempt(home);
  let binding = bindingFile.read(home);
  const evidence = operator.evidence ?? [];
  const open = operator.open;
  if (job) requireTarget(job, operator.target);
  if (job && mode === 'manual' && !job.byHand) attemptFile.write(home, job = { ...job, byHand: true });
  if (binding && !sameTarget(binding, operator.target)) {
    if (job || open || evidence.length || (mode !== 'setup' && mode !== 'manual')) requireTarget(binding, operator.target);
    binding = null;
  }
  const hasEvidence = !!job || evidence.length > 0;
  const special = mode === 'rollback' || mode === 'source';
  if (!hasEvidence && !special && !binding && !open && !operator.allowScript) return { stop: false, binding };
  if (!hasEvidence && !open && mode === 'contact') {
    if (!binding?.automaticPickup) return { stop: true };
    try {
      const { serverUpdatePending, serverLookAsked } = await options.settings(binding.origin);
      if (serverUpdatePending !== true && serverLookAsked !== true) return { stop: true };
    } catch (error) {
      if (!(error instanceof OperatorMaintenance)) throw error;
    }
  }
  const db = ready ?? await preflight(operator, options);
  if (special && !db.resume) throw new Error('This server does not support source deployment or rollback.');
  const legacy = !await db.tracked();
  const row = legacy ? null : await db.read();
  const accepted = row?.state === 'accepted';
  const retire = async () => {
    if (accepted) {
      const { id, attempt, generation, release } = row;
      if (!id || !attempt || !generation || !release || !await db.write(reportServerUpdateSql({ id, attempt, generation, release },
        { result: 'abandoned', reason: 'abandoned' }, Date.now()))) throw new Error('Update abandonment unconfirmed. Run myco server status.');
      operator.retire?.([attempt]);
      options.report?.(`Server update ${row.release}: abandoned`);
    }
    operatorRecovery.clear(home);
    attemptFile.clear(home);
  };
  const replaced = mode === 'manual' && await db.manual?.(row, binding);
  if (typeof replaced === 'object') return { stop: true, job: replaced };
  if (replaced) {
    await retire();
    return { stop: true };
  }
  if (accepted) operator.reopen?.(row);
  const stale = evidence.filter(r => !accepted || (r.generation && r.generation !== row.generation));
  const retained = evidence.filter(r => !stale.includes(r));
  const [receipt] = retained;
  const admitting = !!job && row?.state === 'pending' && job.id === row.id && matchesBinding(row, job);
  const discard = !!job && !admitting && (!accepted || job.generation !== row.generation);
  if (stale.length) operator.retire?.(stale.map(r => r.owner));
  if (discard) {
    attemptFile.clear(home);
    operatorRecovery.clear(home);
    job = null;
    if (mode === 'apply') return { stop: true };
  }
  if (accepted && ((job && job.attempt !== row.attempt) || retained.some(r => r.owner !== row.attempt))) throw acceptedUpdate(db, row);
  if (accepted && !receipt && !job) {
    if (mode !== 'manual' || !binding || !matchesBinding(row, binding) || !options.ask || !row.id || !row.attempt ||
        !await confirm(options.ask, `This home has no record of the update on machine ${row.machineId}. If it is no longer running, abandon it and start again?`, 'an interactive terminal')) {
      throw acceptedUpdate(db, row);
    }
    await retire();
    return { stop: false, db, binding };
  }
  if (!accepted && !admitting) {
    if (special && row && (binding ? !matchesBinding(row, binding) : row.fingerprint)) throw new Error('Another machine holds this server.');
    if (binding && row && matchesBinding(row, binding) && (mode === 'source' || mode === 'recover' || mode === 'setup')) {
      await observation(db, binding, row);
    }
    const resumed = await db.resume?.(mode, row);
    if (mode === 'rollback' && binding && row?.fingerprint) await observation(db, binding);
    return resumed ? { stop: true, ...resumed } : { stop: false, db, binding: legacy ? null : binding };
  }
  if (!row || !binding || (job && !matchesBinding(row, job))) {
    throw new Error('Another machine holds this server. Check the operator on the server page.');
  }
  const current = checkBinding(db, binding, row);
  const attempt = admitting ? job?.attempt : row.attempt;
  if (!attempt || !row.id || !row.channel || !row.release || row.protocol !== SERVER_UPDATE_PROTOCOL ||
      (accepted && row.predecessor !== current.servingVersion) ||
      (receipt && (receipt.requestId !== row.id || operator.owns?.(receipt) === false ||
        receipt.generation !== row.generation || receipt.predecessor !== current.servingVersion)) ||
      (job && (row.id !== job.id || row.protocol !== job.protocol || (!accepted && job.release !== row.release) || row.channel !== job.channel ||
        current.servingVersion !== job.servingVersion || current.servingRelease !== job.servingRelease))) {
    throw new Error('The request no longer matches the local update. Check myco server status.');
  }
  const rollback = mode === 'rollback';
  if (accepted && !rollback && db.target.target === 'cloudflare') {
    if (receipt?.stage === 'rollback-serving') throw new Error(`Finish rollback with ${CLOUDFLARE_ROLLBACK_COMMAND}.`);
    for (const release of [receipt?.release, job?.release]) {
      if (release && release !== row.release && updateEligibility(row.release, release, row.channel) !== 'newer') {
        throw new Error(`The restored request names ${row.release}, but this attempt reached ${release}. Run ${CLOUDFLARE_ROLLBACK_COMMAND}.`);
      }
    }
  }
  if (job && job.release !== row.release) {
    if (mode === 'apply') throw new Error('The accepted release changed. Run myco server update --target ' + db.target.target + '.');
    job = null;
  }
  const held = { ...binding, attempt, id: row.id, release: row.release, channel: row.channel, protocol: row.protocol,
    servingVersion: current.servingVersion, servingRelease: current.servingRelease, cpuLimit: receipt?.cpuLimit ?? job?.cpuLimit,
    byHand: mode === 'manual' || job?.byHand };
  const eligibility = updateEligibility(held.release, held.servingRelease, held.channel);
  if (eligibility !== 'equal' && eligibility !== 'newer') throw new Error('Ineligible update release.');
  const equal = eligibility === 'equal' && !held.cpuLimit && !receipt?.candidate;
  if (accepted && !rollback) {
    const serving = await db.serving?.();
    if (serving && updateEligibility(serving, held.release, serverChannel(serving, null)) === 'newer') {
      await retire();
      return { stop: true };
    }
    if (mode === 'manual' && !equal && (db.forward || serving === held.release) && receipt?.stage !== 'failed' && receipt?.stage !== 'abandoned') {
      let releases;
      try { releases = await readServerReleases(options, held.channel); }
      catch (error) {
        if (!db.forward && !(error instanceof ReleaseSourceUnavailable)) throw error;
        job = await resumeProgram(options, held, job);
        if (!job) {
          throw new Error(`Cannot read the release list (${String(error)}) or verify the staged ${held.release}. Run myco server update --target ${held.target} when the list is available.`, { cause: error });
        }
        (options.report ?? console.warn)(`Cannot read the release list (${String(error)}). Resuming accepted release ${held.release}.`);
        return { stop: true, job };
      }
      const latest = resolve(releases, held.channel);
      if (latest && updateEligibility(latest.targetVersion, held.release, held.channel) === 'newer') {
        if (!db.forward || await db.forward(receipt) === 'restart') {
          await retire();
          return { stop: false, db, binding, releases };
        }
        const advance = async () => {
          if (!await db.write(advanceServerUpdateSql({ ...held, configuredChannel: row.configuredChannel }, latest.targetVersion))) {
            throw new Error('The accepted request or maintenance claim changed. Run myco server status --target cloudflare.');
          }
        };
        return { stop: true, job: await stage(options, { ...held, release: latest.targetVersion }, releases, { advance }) };
      }
      options.report?.(`Resuming ${held.release}. When a newer release is published, run myco server update --target ${held.target} to replace it.`);
    }
  }
  if (admitting && job?.program && mode !== 'apply') {
    if (mode === 'rollback') throw new Error('A server update is pending. Finish it before rollback.');
    return { stop: true, job: await verifiedProgram(options, job) ? job : await stage(options, job) };
  }
  if (admitting && job) await admit(options, db, job, row.configuredChannel);
  const finish = async (outcome: UpdateResult): Promise<Settlement> => {
    if (!await db.write(reportServerUpdateSql(held, outcome, Date.now()))) throw new Error('Update result unconfirmed. Run myco server status.');
    operatorRecovery.clear(home);
    operator.retire?.([attempt]);
    attemptFile.clear(home);
    options.report?.(`Server update ${held.release}: ${outcome.result}`);
    return { stop: true, versionId: outcome.result === 'abandoned' ? held.servingVersion : undefined };
  };
  const failed = () => finish({ result: 'failed', reason: 'update_failed' });
  const abandon = () => finish({ result: 'abandoned', reason: 'abandoned' });
  if (receipt?.stage === 'abandoned') return abandon();
  try {
    if (receipt?.stage === 'failed' || job?.failed) {
      if (!await db.unchanged(attempt)) throw new Error('Cannot confirm the failed update. Check myco server status.');
      return await failed();
    }
    if (!equal && mode !== 'apply' && !rollback) {
      return { stop: true, job: await resumeProgram(options, held, job) ?? await stage(options, { ...job, ...held }) };
    }
    const candidate = await db.activate({ held, automatic: !held.byHand && row.requestedBy === null, receipt, job, equal, rollback });
    if (rollback) return await abandon();
    if (equal) return await finish({ result: 'no_update' });
    if (!candidate) throw new Error('The requested release is not serving.');
    await db.confirm(held.release);
    try {
      const answers = () => options.settings(held.origin);
      await (options.local ? answers()
        : afterRelease(held.release, answers, error => error instanceof OperatorMaintenance && error.hold === 'unavailable', options.readRetry));
    } catch (error) {
      if (error instanceof ReleaseNotAnswering) throw error;
      throw new Error(`${String(error)}. Check access with myco login ${held.origin}, then run myco server update --target ${held.target}.`, { cause: error });
    }
    return await finish({ result: 'updated', successor: candidate });
  } catch (error) {
    let settled = false;
    try {
      if (receipt?.stage !== 'failed' && await db.unchanged(attempt, error)) {
        await failed();
        settled = true;
      }
    } catch (settlementError) {
      console.error('Could not confirm an unchanged update:', settlementError);
    }
    if (settled) throw error;
    operatorRecovery.delay(home, attempt);
    if (db.beforeChange?.(error)) throw error;
    const message = db.notice?.(error);
    if (message) operatorNotice.write(home, { message });
    try {
      await db.write(reportServerUpdateSql(held, { result: 'recovery_needed', reason: 'recovery_required' }, Date.now()));
    } catch (reportError) {
      console.error('Could not report the server update result:', reportError);
    }
    if (held.target === 'cloudflare' && mode !== 'rollback' && !(error instanceof ReleaseNotAnswering)) {
      throw new Error(`${String(error)} When a fixed release is published, run myco server update --target cloudflare.`, { cause: error });
    }
    throw error;
  }
}

export async function rollbackServer(options: HostedOptions) {
  const home = options.mycoHome;
  await afterRunnerUpdate(home, options.runnerWait);
  return operatorAction(options, async operator => {
    const result = await outsideRunnerUpdate(home, () => settleAttempt(operator, options, 'rollback'), options.runnerWait);
    if (!result.stop || !result.versionId) throw new Error('Rollback result unconfirmed. Run myco server status.');
    operator.prune();
    return { versionId: result.versionId };
  }, true);
}

/**
 * Only the selected release may deploy. The lock is free while this program starts, so another run on this machine, such as
 * its runner's, can take the same update first: this one waits its turn, and what the other one finished stands.
 */
export async function runServerProgram(options: OperatorOptions, attempt: string) {
  const home = options.mycoHome;
  await afterRunnerUpdate(home, options.runnerWait);
  await operatorAction(options, async operator => {
    const { kind, readAttempt } = stateFor(options);
    const job = readAttempt(home);
    if (!job) {
      const result = await (await operator.connect()).ended(attempt);
      if (result !== 'updated' && result !== 'no_update') {
        throw new Error(`The server update to ${getPluginVersion()} has already ended: ${result ?? 'no result recorded'}. Run myco server update --target ${kind}.`);
      }
      options.report?.(`Server update ${getPluginVersion()}: ${result}`);
      return;
    }
    if (attempt !== job.attempt || job.protocol !== SERVER_UPDATE_PROTOCOL ||
        job.release !== getPluginVersion() || !await verifiedProgram(options, job)) {
      throw new Error('Wrong server update program or protocol.');
    }
    await outsideRunnerUpdate(home, () => settleAttempt(operator, options, 'apply'), options.runnerWait);
  }, SERVER_PROGRAM_TIMEOUT_MS);
}
