import { reconcileServingSql, SERVER_UPDATE_PROTOCOL, serverChannel, updateEligibility, acceptServerUpdateSql, refuseServerUpdateSql, reportServerUpdateSql, type UpdateResult } from '@goondocks/myco-shared/server-update';
import { confirm, type Ask } from '../setup/prompt.js';
import { getPluginVersion } from '../version.js';
import { beginCloudflareUpdate } from '../server/cloudflare-claimed-update.js';
import { migrationRefused } from '../server/cloudflare-schema.js';
import { peopleUnplaced, readCloudflareMaintenance, releaseCloudflareClaim, requireCloudflareUpdateDatabase } from '../server/cloudflare-maintenance.js';
import { CLOUDFLARE_UPDATE_COMMAND, MANUAL_CLAIM_RECOVERY, openCloudflareUpdate, saveCloudflareUpdate, unsettledRequest, type CloudflareUpdateReceipt } from '../server/cloudflare-update-receipt.js';
import { stage, verifiedProgram, type ReleaseOptions } from './server-release.js';
import { readDeploymentRecord, writeDeploymentRecord, type DeploymentRecord } from '../server/cloudflare.js';
import { operatorDatabase, OperatorRefusal, operatorTarget, type OperatorDatabase } from '../server/cloudflare-operator.js';
import { withCloudflareOperation } from '../server/cloudflare-operation.js';
import { rollbackCloudflareDeployment, cloudflareUpdateLines, updateCloudflareDeployment, type LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import type { RunOptions } from '../server/runner.js';
import { WorkerUpdateStopped } from '../server/cloudflare-worker-update.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { attemptFile, bindingFile, operatorNotice, operatorRecovery, readAttempt, requireTarget, sameTarget, pruneOperatorPrograms, type Binding, type Journal } from '../runtime/operator-state.js';

export class OperatorMaintenance extends Error {}

export type Opportunity = 'setup' | 'manual' | 'daily' | 'contact' | 'hint' | 'recover';
export type OperatorOptions = LifecycleOptions & ReleaseOptions & {
  ask?: Ask;
  versionId?: string;
  message?: string;
  terminal?: RunOptions['output'];
  settings: (origin: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  setAutomatic?: (origin: string, body: { proof: string; revision: number; automatic?: false }) => Promise<void>;
};

export async function preflight(record: NonNullable<ReturnType<typeof readDeploymentRecord>>, options: OperatorOptions) {
  try {
    const db = await operatorDatabase(record, options);
    operatorNotice.clear(options.mycoHome);
    return db;
  } catch (error) {
    if (error instanceof OperatorRefusal) operatorNotice.write(options.mycoHome, { message: error.message });
    throw error;
  }
}

type Snapshot = Awaited<ReturnType<OperatorDatabase['read']>>;

export function acceptedUpdate(row: Snapshot) {
  return new Error(`Machine ${row.machineId} holds the accepted server update. Run ${CLOUDFLARE_UPDATE_COMMAND} there. Is that machine gone? ${MANUAL_CLAIM_RECOVERY}`);
}

export async function observation(db: OperatorDatabase, binding: Binding, prior?: Snapshot) {
  const row = checkBinding(db, binding, prior ?? await db.read());
  if (row.state === 'accepted') throw acceptedUpdate(row);
  const live = await db.live();
  if (live.servingVersion === row.servingVersion && live.servingRelease === row.servingRelease) return row;
  if (!await db.write(reconcileServingSql(row, live))) throw new Error('The operator changed. Run myco server update again.');
  return { ...row, ...live, newestRelease: null };
}

function checkBinding(db: OperatorDatabase, binding: Binding, row: Snapshot) {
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
  | { stop: false; binding: Binding | null; db?: OperatorDatabase }
  | { stop: true; job?: Journal; versionId?: string };

function retire(home: string, receipts: CloudflareUpdateReceipt[], clear: boolean) {
  if (receipts.length) {
    const record = readDeploymentRecord(home);
    if (!record) throw new Error('Missing Cloudflare deployment record.');
    const settled = receipts.reduce((next, receipt) => saveCloudflareUpdate(next, { ...receipt, settled: true }), record);
    writeDeploymentRecord(settled, home);
  }
  if (clear) attemptFile.clear(home);
}

async function admit(home: string, db: OperatorDatabase, job: Journal, configuredChannel: Snapshot['configuredChannel']) {
  const live = await db.live();
  if (live.servingVersion !== job.servingVersion || live.servingRelease !== job.servingRelease) throw new Error('The serving Worker changed before admission.');
  if (serverChannel(job.servingRelease, configuredChannel) !== job.channel) {
    if (await db.write(refuseServerUpdateSql(job, 'wrong_channel', Date.now()))) attemptFile.clear(home);
    throw new Error('The server channel changed before admission.');
  }
  if (!await db.write(acceptServerUpdateSql({ ...job, configuredChannel }, Date.now()))) {
    throw new Error('Server update admission refused. Check the pending request and serving version.');
  }
}

/** Only a confirmed, unchanged predecessor permits a terminal failure. */
async function unchangedFailure(home: string, db: OperatorDatabase, attempt: string, error?: unknown) {
  const record = readDeploymentRecord(home);
  const receipt = record?.updateReceipts?.find(r => r.owner === attempt && unsettledRequest(r));
  if (!record || !receipt || receipt.activationSent || (receipt.migrationSent && receipt.reached !== receipt.start)) return false;
  const preparation = error !== undefined && receipt.stage === 'prepared' && !receipt.migrationSent;
  if (!preparation && !migrationRefused(error, receipt) && receipt.stage !== 'failed') return false;
  const live = await readCloudflareMaintenance(db.database);
  requireCloudflareUpdateDatabase(live, record, receipt);
  if (live.schema !== receipt.start || (live.claim && live.claim.owner !== attempt) ||
      await db.traffic() !== receipt.predecessor) return false;
  // Persist the terminal decision before releasing the claim or reporting the result.
  if (receipt.stage !== 'failed') writeDeploymentRecord(saveCloudflareUpdate(record, { ...receipt, stage: 'failed' }), home);
  if (live.claim) await releaseCloudflareClaim(db.database, receipt, { schema: receipt.start, next: CLOUDFLARE_UPDATE_COMMAND });
  return true;
}

/** The operation lock covers the snapshot, local evidence and the conditional result. */
export async function settleAttempt(record: DeploymentRecord, options: OperatorOptions,
  mode: Opportunity | 'source' | 'rollback' | 'apply', ready?: OperatorDatabase): Promise<Settlement> {
  const home = options.mycoHome;
  let job = readAttempt(home);
  let binding = bindingFile.read(home);
  const evidence = record.updateReceipts?.filter(unsettledRequest) ?? [];
  const open = openCloudflareUpdate(record);
  if (job) requireTarget(job, operatorTarget(record));
  if (binding && !sameTarget(binding, operatorTarget(record))) {
    if (job || open || evidence.length || (mode !== 'setup' && mode !== 'manual')) requireTarget(binding, operatorTarget(record));
    binding = null;
  }
  const local = !!job || evidence.length > 0;
  const special = mode === 'rollback' || mode === 'source';
  if (!local && !special && !binding && !open) return { stop: false, binding };
  if (!local && !open && mode === 'contact') {
    if (!binding?.automaticPickup) return { stop: true };
    try {
      if ((await options.settings(binding.origin)).serverUpdatePending !== true) return { stop: true };
    } catch (error) {
      if (!(error instanceof OperatorMaintenance)) throw error;
    }
  }
  const db = ready ?? await preflight(record, options);
  const legacy = !await db.tracked();
  const row = legacy ? null : await db.read();
  const accepted = row?.state === 'accepted';
  const restored = accepted && record.updateReceipts?.find(r => r.settled && r.owner === row.attempt && r.generation === row.generation);
  if (restored) {
    // Only a database restore accepts a settled attempt again. Rollback is its one way out.
    const reopened: CloudflareUpdateReceipt = { ...restored, stage: 'rollback-serving', settled: undefined, closedAt: undefined };
    writeDeploymentRecord(saveCloudflareUpdate(record, reopened), home);
    evidence.push(reopened);
  }
  const stale = evidence.filter(r => !accepted || (r.generation && r.generation !== row.generation));
  const retained = evidence.filter(r => !stale.includes(r));
  const [receipt] = retained;
  const admitting = !!job && row?.state === 'pending' && job.id === row.id && matchesBinding(row, job);
  const discard = !!job && !admitting && (!accepted || job.generation !== row.generation);
  retire(home, stale, discard);
  if (discard) {
    job = null;
    if (mode === 'apply') return { stop: true };
  }
  if (accepted && ((job && job.attempt !== row.attempt) || retained.some(r => r.owner !== row.attempt))) throw acceptedUpdate(row);
  if (accepted && !receipt && !job) {
    if (mode !== 'manual' || !binding || !matchesBinding(row, binding) || !options.ask || !row.id || !row.attempt ||
        !await confirm(options.ask, `This home has no record of the update on machine ${row.machineId}. If it is no longer running, abandon it and start again?`, 'an interactive terminal')) {
      throw acceptedUpdate(row);
    }
    const held = { id: row.id, attempt: row.attempt, generation: binding.generation };
    if (!await db.write(reportServerUpdateSql(held, { result: 'abandoned', reason: 'abandoned' }, Date.now()))) {
      throw new Error('Update abandonment unconfirmed. Run myco server status.');
    }
    operatorRecovery.clear(home);
    options.report?.(`Server update ${row.release}: abandoned`);
    return { stop: false, db, binding };
  }
  if (!accepted && !admitting) {
    if (special && row && (binding ? !matchesBinding(row, binding) : row.fingerprint)) throw new Error('Another machine holds this server.');
    if (binding && row && matchesBinding(row, binding) && (mode === 'source' || mode === 'recover' || mode === 'setup')) {
      await observation(db, binding, row);
    }
    if (mode === 'source' && !open?.source && row?.state) throw new Error('Settle the server update request before deploying a source build.');
    if (mode === 'rollback') {
      const { versionId } = await rollbackCloudflareDeployment(db.database);
      if (binding && row?.fingerprint) await observation(db, binding);
      return { stop: true, versionId };
    }
    if (open?.stage === 'rollback-serving') throw new Error('Resume with myco server rollback --target cloudflare.');
    if (open && !open.requestId && mode !== 'source') {
      if (open.source) throw new Error('Resume the source deployment with make source-deploy.');
      if (mode !== 'manual') throw new Error('Recovery needed. Run myco server update --target cloudflare to resume.');
      const updated = await outsideRunnerUpdate(home, () => updateCloudflareDeployment(db.database));
      for (const line of cloudflareUpdateLines(updated.summary)) options.report?.(line);
      options.report?.(`  Worker version applied: ${updated.versionId ?? 'unknown'}.`);
      return { stop: true };
    }
    return { stop: false, db, binding: legacy ? null : binding };
  }
  if (!row || !binding || (job && !matchesBinding(row, job))) {
    throw new Error('Another machine holds this server. Check the operator on the server page.');
  }
  const current = checkBinding(db, binding, row);
  const attempt = admitting ? job?.attempt : row.attempt;
  if (!attempt || !row.id || !row.channel || !row.release || row.protocol !== SERVER_UPDATE_PROTOCOL ||
      (accepted && row.predecessor !== current.servingVersion) ||
      (receipt && (receipt.requestId !== row.id || receipt.databaseId !== binding.database ||
        receipt.release !== row.release || receipt.predecessor !== current.servingVersion)) ||
      (job && (row.id !== job.id || row.protocol !== job.protocol || row.release !== job.release || row.channel !== job.channel ||
        current.servingVersion !== job.servingVersion || current.servingRelease !== job.servingRelease))) {
    throw new Error('The request no longer matches the local update. Check myco server status.');
  }
  const held = { ...binding, attempt, id: row.id, release: row.release, channel: row.channel, protocol: row.protocol,
    servingVersion: current.servingVersion, servingRelease: current.servingRelease, cpuLimit: receipt?.cpuLimit ?? job?.cpuLimit };
  const eligibility = updateEligibility(held.release, held.servingRelease, held.channel);
  if (eligibility !== 'equal' && eligibility !== 'newer') throw new Error('Ineligible update release.');
  if (admitting && job?.program && mode !== 'apply') {
    if (mode === 'rollback') throw new Error('A server update is pending. Finish it before rollback.');
    return { stop: true, job: await verifiedProgram(options, job) ? job : await stage(options, held) };
  }
  if (admitting && job) await admit(home, db, job, row.configuredChannel);
  const finish = async (outcome: UpdateResult): Promise<Settlement> => {
    if (!await db.write(reportServerUpdateSql(held, outcome, Date.now()))) throw new Error('Update result unconfirmed. Run myco server status.');
    const saved = readDeploymentRecord(home)?.updateReceipts?.filter(r => r.owner === attempt) ?? [];
    operatorRecovery.clear(home);
    retire(home, saved, true);
    options.report?.(`Server update ${held.release}: ${outcome.result}`);
    return { stop: true, versionId: outcome.result === 'abandoned' ? held.servingVersion : undefined };
  };
  const failed = () => finish({ result: 'failed', reason: 'update_failed' });
  const abandon = () => finish({ result: 'abandoned', reason: 'abandoned' });
  if (receipt?.stage === 'abandoned') return abandon();
  if (mode !== 'rollback' && receipt?.stage === 'rollback-serving') throw new Error('Finish rollback with myco server rollback --target cloudflare.');
  try {
    if (receipt?.stage === 'failed') {
      if (!await unchangedFailure(home, db, attempt)) throw new Error('Cannot confirm the failed update. Check myco server status.');
      return await failed();
    }
    let candidate = receipt?.candidate;
    const complete = receipt?.stage === 'completed';
    const equal = eligibility === 'equal' && !held.cpuLimit && !candidate;
    if (!equal && mode !== 'apply' && mode !== 'rollback') {
      return { stop: true, job: job && await verifiedProgram(options, job) ? job : await stage(options, held) };
    }
    if (!receipt) {
      const state = await readCloudflareMaintenance(db.database);
      const latest = readDeploymentRecord(home);
      if (!latest) throw new Error('Missing Cloudflare deployment record.');
      const initial = await beginCloudflareUpdate(db.database, latest, state, held.servingVersion, options.report, attempt);
      const codeOnly = initial.start === initial.target && !await peopleUnplaced(db.database);
      writeDeploymentRecord(saveCloudflareUpdate(latest, { ...initial, requestId: held.id, generation: held.generation,
        release: held.release, cpuLimit: held.cpuLimit, codeOnly, stage: equal ? 'completed' : 'prepared' }), home);
    }
    if (mode === 'rollback') {
      await rollbackCloudflareDeployment({ ...db.database, rollbackAttempt: attempt });
      return await abandon();
    }
    if (equal) return await finish({ result: 'no_update' });
    if (!complete) {
      const serving = await db.traffic();
      if (!serving || (serving !== held.servingVersion && serving !== candidate)) throw new Error('Unexpected serving version. Check myco server status.');
      const result = await updateCloudflareDeployment({ ...db.database, cpuLimit: held.cpuLimit, admission: { attempt } });
      for (const line of cloudflareUpdateLines(result.summary)) options.report?.(line);
      candidate = result.versionId ?? undefined;
    }
    if (!candidate || await db.traffic() !== candidate) throw new Error('The requested Worker is not serving.');
    await db.confirm(held.release);
    await options.settings(held.origin);
    return await finish({ result: 'updated', successor: candidate });
  } catch (error) {
    let settled = false;
    try {
      if (receipt?.stage !== 'failed' && await unchangedFailure(home, db, attempt, error)) {
        await failed();
        settled = true;
      }
    } catch (settlementError) {
      console.error('Could not confirm an unchanged update:', settlementError);
    }
    if (settled) throw error;
    operatorRecovery.delay(home, attempt);
    if (error instanceof WorkerUpdateStopped && error.phase === 'triggers') {
      operatorNotice.write(home, { message: 'Trigger deployment failed. Run myco server update --target cloudflare to resume.' });
    }
    try {
      await db.write(reportServerUpdateSql(held, { result: 'recovery_needed', reason: 'recovery_required' }, Date.now()));
    } catch (reportError) {
      console.error('Could not report the server update result:', reportError);
    }
    throw error;
  }
}

export async function rollbackServer(options: OperatorOptions) {
  const home = options.mycoHome;
  return withCloudflareOperation(home, async () => {
    const record = readDeploymentRecord(home);
    if (!record) throw new Error('Missing Cloudflare deployment record. Nothing to roll back.');
    const result = await outsideRunnerUpdate(home, () => settleAttempt(record, options, 'rollback'));
    if (!result.stop || !result.versionId) throw new Error('Rollback result unconfirmed. Run myco server status.');
    pruneOperatorPrograms(home);
    return { versionId: result.versionId };
  });
}

/** Only the selected release may deploy. */
export async function runServerProgram(options: OperatorOptions, attempt: string) {
  const home = options.mycoHome;
  await withCloudflareOperation(home, async () => {
    const job = readAttempt(home);
    const record = readDeploymentRecord(home);
    if (!job || !record || attempt !== job.attempt || job.protocol !== SERVER_UPDATE_PROTOCOL ||
        job.release !== getPluginVersion() || !await verifiedProgram(options, job)) {
      throw new Error('Wrong server update program or protocol.');
    }
    await outsideRunnerUpdate(home, () => settleAttempt(record, options, 'apply'));
  });
}
