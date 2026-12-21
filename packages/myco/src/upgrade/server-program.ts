import { SERVER_UPDATE_PROTOCOL, serverChannel, updateEligibility, acceptServerUpdateSql, refuseServerUpdateSql, reportServerUpdateSql, type UpdateResult } from '@goondocks/myco-shared/server-update';
import { getPluginVersion } from '../version.js';
import { readDeploymentRecord } from '../server/cloudflare.js';
import { abandonAttempt, operatorDatabase, OperatorRefusal, operatorTarget, type OperatorDatabase } from '../server/cloudflare-operator.js';
import { withCloudflareOperation } from '../server/cloudflare-operation.js';
import { cloudflareUpdateLines, updateCloudflareDeployment, type LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import { WorkerUpdateStopped } from '../server/cloudflare-worker-update.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { attemptFile, bindingFile, operatorProgram, operatorNotice, readAttempt, requireTarget, type Binding, type Journal } from '../runtime/operator-state.js';

export type OperatorOptions = LifecycleOptions & {
  mycoHome: string;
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

async function currentRequest(home: string, job: Journal, db: OperatorDatabase) {
  const row = await db.read();
  const owned = row.state === 'accepted' && row.attempt === job.attempt;
  if (!owned && (row.fingerprint !== job.fingerprint || row.generation !== job.generation ||
      row.id !== job.id || row.state !== 'pending')) {
    attemptFile.clear(home);
    return null;
  }
  return checkBinding(db, job, row);
}

async function apply(options: OperatorOptions, job: Journal, db: OperatorDatabase) {
  const home = options.mycoHome;
  const row = await currentRequest(home, job, db);
  if (!row) return;
  const binding = bindingFile.read(home);
  if (binding?.fingerprint !== job.fingerprint || binding.generation !== job.generation) {
    throw new Error('The local operator binding no longer matches this attempt. Check myco server status.');
  }
  requireTarget(binding, db.target);
  if (row.id !== job.id) throw new Error('The accepted request does not match the journal.');
  if (row.protocol !== job.protocol || row.release !== job.release || row.channel !== job.channel ||
      row.servingVersion !== job.servingVersion || row.servingRelease !== job.servingRelease) {
    throw new Error('The request no longer matches the journal. Check myco server status.');
  }
  const eligibility = updateEligibility(job.release, job.servingRelease, job.channel);
  if (eligibility !== 'equal' && eligibility !== 'newer') throw new Error('Ineligible update release.');
  if (row.state === 'pending') {
    const live = await db.live();
    if (live.servingVersion !== job.servingVersion || live.servingRelease !== job.servingRelease) throw new Error('The serving Worker changed before admission.');
    if (serverChannel(job.servingRelease, row.configuredChannel) !== job.channel) {
      if (await db.write(refuseServerUpdateSql(job, 'wrong_channel', Date.now()))) attemptFile.clear(home);
      throw new Error('The server channel changed before admission.');
    }
    if (!await db.write(acceptServerUpdateSql({ ...job, configuredChannel: row.configuredChannel }, Date.now()))) {
      if (!await currentRequest(home, job, db)) return;
      throw new Error('Server update admission refused. Check the pending request and serving version.');
    }
  } else if (row.state !== 'accepted' || row.attempt !== job.attempt || row.predecessor !== job.servingVersion) {
    throw new Error('No matching accepted attempt.');
  }
  const finish = async (outcome: UpdateResult) => {
    if (!await db.write(reportServerUpdateSql(job, outcome, Date.now()))) throw new Error('Update result unconfirmed. Run myco server status.');
    attemptFile.clear(home);
    options.report?.(`Server update ${job.release}: ${outcome.result}`);
  };
  try {
    if (eligibility === 'equal' && !job.cpuLimit) return await finish({ result: 'no_update' });
    const receipt = readDeploymentRecord(home)?.updateReceipts?.find(entry => entry.owner === job.attempt);
    if (receipt?.stage === 'rollback-serving') throw new Error('Finish rollback with myco server rollback --target cloudflare.');
    if (receipt?.stage === 'abandoned') {
      await abandonAttempt(db, job);
      attemptFile.clear(home);
      return;
    }
    const serving = await db.traffic();
    if (!serving || (serving !== job.servingVersion && serving !== (receipt?.candidate ?? job.candidate))) {
      throw new Error('Unexpected serving version. Check myco server status.');
    }
    const confirmOrigin = () => db.confirm(job.release);
    let successor = receipt?.candidate;
    if (receipt?.stage !== 'completed') {
      const result = await updateCloudflareDeployment({ ...db.database, cpuLimit: job.cpuLimit,
        admission: { requestId: job.id, attempt: job.attempt, predecessor: job.servingVersion, candidate: job.candidate, confirmOrigin,
          remember(candidate) { attemptFile.write(home, { ...job, candidate }); } },
      });
      for (const line of cloudflareUpdateLines(result.summary)) options.report?.(line);
      successor = result.versionId ?? undefined;
    }
    if (!successor || await db.traffic() !== successor) throw new Error('The requested Worker is not serving.');
    await confirmOrigin();
    await options.settings(job.origin);
    await finish({ result: 'updated', successor });
  } catch (error) {
    if (error instanceof WorkerUpdateStopped && error.phase === 'triggers') {
      operatorNotice.write(home, { message: 'Trigger deployment failed. Run myco server update --target cloudflare to resume.' });
    }
    try {
      if (error instanceof WorkerUpdateStopped && error.phase === 'upload' && !readDeploymentRecord(home)?.updateReceipts?.some(r => r.owner === job.attempt)) {
        await finish({ result: 'failed', reason: 'update_failed' });
      } else {
        await db.write(reportServerUpdateSql(job, { result: 'recovery_needed', reason: 'recovery_required' }, Date.now()));
      }
    } catch (reportError) {
      console.error('Could not report the server update result:', reportError);
    }
    throw error;
  }
}

/** An equal release needs admission and a durable result, but no executable or deployment. */
export async function settleEqual(options: OperatorOptions, job: Journal, db: OperatorDatabase) {
  if (job.release !== job.servingRelease || job.protocol !== SERVER_UPDATE_PROTOCOL) throw new Error('Invalid no-update request.');
  await outsideRunnerUpdate(options.mycoHome, () => apply(options, job, db));
}

/** Only the selected release may deploy. */
export async function runServerProgram(options: OperatorOptions, attempt: string) {
  const home = options.mycoHome;
  await withCloudflareOperation(home, async () => {
    const job = readAttempt(home);
    const record = readDeploymentRecord(home);
    if (!job || !record || attempt !== job.attempt || job.protocol !== SERVER_UPDATE_PROTOCOL ||
        job.release !== getPluginVersion() || job.program !== operatorProgram(home, job.release)) {
      throw new Error('Wrong server update program or protocol.');
    }
    requireTarget(job, operatorTarget(record));
    await outsideRunnerUpdate(home, async () => apply(options, job, await preflight(record, options)));
  });
}
