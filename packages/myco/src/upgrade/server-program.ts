import { REQUEST_SCHEMA, SERVER_UPDATE_PROTOCOL, serverChannel, updateEligibility, acceptServerUpdateSql, refuseServerUpdateSql, reportServerUpdateSql, type UpdateResult } from '@goondocks/myco-shared/server-update';
import { getPluginVersion } from '../version.js';
import { beginCloudflareUpdate } from '../server/cloudflare-claimed-update.js';
import { migrationRefused } from '../server/cloudflare-schema.js';
import { peopleUnplaced, readCloudflareMaintenance, releaseCloudflareClaim, requireCloudflareUpdateDatabase } from '../server/cloudflare-maintenance.js';
import { CLOUDFLARE_UPDATE_COMMAND, openCloudflareUpdate, saveCloudflareUpdate, unsettledRequest, type CloudflareUpdateReceipt } from '../server/cloudflare-update-receipt.js';
import { stage, verifiedProgram, type ReleaseOptions } from './server-release.js';
import { cloudflareSchemaVersion, readDeploymentRecord, writeDeploymentRecord, type DeploymentRecord } from '../server/cloudflare.js';
import { observedIdentity, operatorDatabase, OperatorRefusal, operatorTarget, type OperatorDatabase } from '../server/cloudflare-operator.js';
import { withCloudflareOperation } from '../server/cloudflare-operation.js';
import { rollbackCloudflareDeployment, cloudflareUpdateLines, updateCloudflareDeployment, type LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import type { RunOptions } from '../server/runner.js';
import { WorkerUpdateStopped } from '../server/cloudflare-worker-update.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { attemptFile, bindingFile, operatorNotice, operatorRecovery, readAttempt, requireTarget, sameTarget, pruneOperatorPrograms, type Binding, type Journal } from '../runtime/operator-state.js';

export class OperatorMaintenance extends Error {}

export type Opportunity = 'setup' | 'manual' | 'daily' | 'contact' | 'hint' | 'recover';
export type OperatorOptions = LifecycleOptions & ReleaseOptions & {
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

export async function observation(db: OperatorDatabase, binding: Binding) {
  return checkBinding(db, binding, await db.read());
}

function checkBinding(db: OperatorDatabase, binding: Binding, row: Awaited<ReturnType<OperatorDatabase['read']>>) {
  requireTarget(binding, db.target);
  if (!row.servingVersion || !row.servingRelease || !row.fingerprint || !row.generation || !matchesBinding(row, binding)) {
    throw new Error('Another machine holds this server. Check the operator on the server page.');
  }
  return { ...row, generation: row.generation, fingerprint: row.fingerprint, servingVersion: row.servingVersion, servingRelease: row.servingRelease };
}

export function matchesBinding(row: Awaited<ReturnType<OperatorDatabase['read']>>, binding: Binding) {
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

async function admit(home: string, db: OperatorDatabase, job: Journal, configuredChannel: Awaited<ReturnType<OperatorDatabase['read']>>['configuredChannel']) {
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
  const upload = error instanceof WorkerUpdateStopped && error.phase === 'upload' &&
    receipt.stage === 'prepared' && !receipt.migrationSent;
  if (!upload && !migrationRefused(error, receipt) && receipt.stage !== 'failed') return false;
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
  const legacy = !local && (open ? open.start < REQUEST_SCHEMA : special && await cloudflareSchemaVersion(db.database) < REQUEST_SCHEMA);
  const row = legacy ? null : await db.read();
  const accepted = row?.state === 'accepted';
  if (accepted && !local && special) throw new Error('Finish the accepted server update on its operator machine.');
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
  if (!accepted && !admitting) {
    if (special && row?.fingerprint && (!binding || !matchesBinding(row, binding))) throw new Error('Another machine holds this server.');
    if (mode === 'source' && !open?.source && row?.state) throw new Error('Settle the server update request before deploying a source build.');
    if (mode === 'rollback') {
      const { versionId } = await rollbackCloudflareDeployment({ ...db.database, observed: row && observedIdentity(row) });
      return { stop: true, versionId };
    }
    if (open?.operation === 'create') throw new Error('Resume with myco server create --target cloudflare.');
    if (open?.stage === 'rollback-serving') throw new Error('Resume with myco server rollback --target cloudflare.');
    if (open && !open.requestId && mode !== 'source') {
      if (open.source) throw new Error('Resume the source deployment with make source-deploy.');
      if (mode !== 'manual') throw new Error('Recovery needed. Run myco server update --target cloudflare to resume.');
      const updated = await outsideRunnerUpdate(home, () => updateCloudflareDeployment(db.database));
      for (const line of cloudflareUpdateLines(updated.summary)) options.report?.(line);
      options.report?.(`  Worker version applied: ${updated.versionId ?? 'unknown'}.`);
      return { stop: true };
    }
    return { stop: false, db: { ...db, database: { ...db.database, observed: row && observedIdentity(row) } }, binding };
  }
  if (!row || !binding || (job && !matchesBinding(row, job)) ||
      (accepted && ((job && job.attempt !== row.attempt) || retained.some(r => r.owner !== row.attempt)))) {
    throw new Error('Another machine holds this server. Check the operator on the server page.');
  }
  const observed = checkBinding(db, binding, row);
  const published = accepted && row.predecessor !== observed.servingVersion && row.release === observed.servingRelease &&
    (!receipt || receipt.candidate === observed.servingVersion);
  const current = published && row.predecessor
    ? { ...observed, servingVersion: row.predecessor, servingRelease: job?.servingRelease ?? receipt?.binding?.servingRelease ?? observed.servingRelease }
    : observed;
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
  const confirmOrigin = () => db.confirm(held.release);
  try {
    if (receipt?.stage === 'failed') {
      if (!await unchangedFailure(home, db, attempt)) throw new Error('Cannot confirm the failed update. Check myco server status.');
      return await failed();
    }
    let candidate = receipt?.candidate ?? job?.candidate;
    const complete = receipt?.stage === 'completed';
    if (!receipt && (!job || published)) {
      const live = await db.live();
      if (live.servingVersion !== held.servingVersion) {
        if (live.servingRelease !== held.release) throw new Error('Unexpected serving version. Check myco server status.');
        candidate = live.servingVersion;
      }
    }
    const equal = eligibility === 'equal' && !held.cpuLimit && !candidate;
    if (!equal && mode !== 'apply' && mode !== 'rollback') {
      return { stop: true, job: job && await verifiedProgram(options, job) ? job : await stage(options, { ...held, candidate }) };
    }
    if (!receipt) {
      const state = await readCloudflareMaintenance(db.database);
      const latest = readDeploymentRecord(home);
      if (!latest) throw new Error('Missing Cloudflare deployment record.');
      const initial = await beginCloudflareUpdate(db.database, latest, state, held.servingVersion, options.report, attempt);
      const codeOnly = initial.start === initial.target && !await peopleUnplaced(db.database);
      writeDeploymentRecord(saveCloudflareUpdate(latest, { ...initial, requestId: held.id, generation: held.generation,
        binding: observedIdentity(observed), release: held.release, cpuLimit: held.cpuLimit, codeOnly, candidate,
        stage: equal ? 'completed' : candidate ? 'activating' : 'prepared', activationSent: candidate ? true : undefined }), home);
    }
    if (mode === 'rollback') {
      await rollbackCloudflareDeployment({ ...db.database, rollbackAttempt: attempt, observed: observedIdentity(observed) });
      return await abandon();
    }
    if (equal) return await finish({ result: 'no_update' });
    if (!complete) {
      const serving = await db.traffic();
      if (!serving || (serving !== held.servingVersion && serving !== candidate)) throw new Error('Unexpected serving version. Check myco server status.');
      const result = await updateCloudflareDeployment({ ...db.database, observed: observedIdentity(observed), cpuLimit: held.cpuLimit, admission: { attempt, confirmOrigin } });
      for (const line of cloudflareUpdateLines(result.summary)) options.report?.(line);
      candidate = result.versionId ?? undefined;
    }
    if (!candidate || await db.traffic() !== candidate) throw new Error('The requested Worker is not serving.');
    await confirmOrigin();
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
