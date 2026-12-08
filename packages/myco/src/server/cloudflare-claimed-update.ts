import { randomUUID } from 'node:crypto';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { getPluginVersion } from '../version.js';
import type { CloudflareOptions, DeploymentRecord } from './cloudflare.js';
import { admitCloudflareUpgrade, applyCloudflareSchema } from './cloudflare-schema.js';
import {
  CLOUDFLARE_STATUS_COMMAND, cloudflareWorkerFences, readCloudflareMaintenance, refuseCloudflareClaim,
  releaseCloudflareClaim, requireCloudflareUpdateDatabase, takeCloudflareClaim,
  type MaintenanceDatabase, type MaintenanceState,
} from './cloudflare-maintenance.js';
import {
  CLOUDFLARE_ROLLBACK_COMMAND, CLOUDFLARE_UPDATE_COMMAND, saveCloudflareUpdate,
  type CloudflareUpdateReceipt,
} from './cloudflare-update-receipt.js';
import { stageCloudflareClaimedMigrations } from './cloudflare-stage.js';
import { confirmCloudflareActivation, recordCloudflareVersion, soleCloudflareVersion } from './cloudflare-version-evidence.js';
import { CloudflareWorkerUpdate, type WorkerRetry } from './cloudflare-worker-update.js';
import type { OverloadRetry } from './cloudflare-migration-pacing.js';

type SchemaOptions = Parameters<typeof applyCloudflareSchema>[0];
interface ClaimedUpdateOptions extends MaintenanceDatabase {
  fetchImpl?: typeof fetch;
  claimRetry?: WorkerRetry;
  workerRetry?: WorkerRetry;
  overloadRetry?: OverloadRetry;
  report?: (line: string) => void;
  observe?: SchemaOptions['observe'];
  prepare: (record: DeploymentRecord) => Promise<{ record: DeploymentRecord; versionId: string }>;
  workerConfig: CloudflareOptions;
  persist: (record: DeploymentRecord) => void;
  reportCandidate: (versionId: string) => void;
  reportActivation: (phase: 'attempted; outcome unknown' | 'applied') => void;
  reportPublication: () => void;
}

export async function beginCloudflareUpdate(options: MaintenanceDatabase, record: DeploymentRecord, state: MaintenanceState,
  predecessor: string, report?: (line: string) => void,
): Promise<CloudflareUpdateReceipt> {
  if (!record.databaseId || !state.deploymentId) {
    throw new Error(`D1 did not confirm the recorded Deployment's identity. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  }
  await admitCloudflareUpgrade(options, state.schema, report);
  return {
    owner: randomUUID(), operation: 'update', databaseId: record.databaseId, deploymentId: state.deploymentId,
    start: state.schema, target: SERVER_SCHEMA_VERSION, release: getPluginVersion(), predecessor, stage: 'prepared',
    ...(record.versionId === predecessor && record.release !== undefined ? { predecessorRelease: record.release } : {}),
  };
}

export function requireCloudflareUpdateState(record: DeploymentRecord, receipt: CloudflareUpdateReceipt, state: MaintenanceState,
): void {
  if (state.claim !== null && state.claim.owner !== receipt.owner) refuseCloudflareClaim(state, 'update');
  requireCloudflareUpdateDatabase(state, record, receipt);
  if (receipt.stage === 'rollback-serving') throw new Error(`A rollback has started. Run ${CLOUDFLARE_ROLLBACK_COMMAND}.`);
  const beforeClaim = ['prepared', 'uploaded', 'claim-sent'].includes(receipt.stage);
  const mayLackClaim = beforeClaim || receipt.unfenced || ['fallback-releasing', 'serving', 'released'].includes(receipt.stage);
  const beforeMigration = !receipt.migrationSent;
  const afterMigration = ['schema-ready', 'activating', 'serving', 'released'].includes(receipt.stage);
  const expectedStamp = afterMigration ? receipt.target : beforeMigration ? receipt.start : null;
  if ((!mayLackClaim && state.claim === null)
    || ((receipt.stage === 'prepared' || receipt.stage === 'uploaded' || receipt.unfenced || receipt.stage === 'released') && state.claim !== null)
    || (expectedStamp !== null && state.schema !== expectedStamp)
    || state.schema < receipt.start || state.schema > receipt.target
    || (receipt.stage !== 'prepared' && receipt.candidate === undefined)) {
    const next = state.claim?.owner === receipt.owner && state.schema === receipt.start ? CLOUDFLARE_ROLLBACK_COMMAND : CLOUDFLARE_STATUS_COMMAND;
    throw new Error(`The update receipt is at ${receipt.stage}, with D1 at schema ${state.schema} and its claim ${state.claim === null ? 'absent' : 'held'}. Run ${next}.`);
  }
}

export async function continueClaimedCloudflareUpdate(options: ClaimedUpdateOptions, initial: DeploymentRecord,
  initialReceipt: CloudflareUpdateReceipt,
): Promise<{ versionId: string; record: DeploymentRecord }> {
  let record = initial;
  let receipt = initialReceipt;
  const checkpoint = (facts: Partial<CloudflareUpdateReceipt>) => {
    receipt = { ...receipt, ...facts };
    record = saveCloudflareUpdate(record, receipt);
    options.persist(record);
  };
  const migrationStage = stageCloudflareClaimedMigrations(record, receipt, options.mycoHome);
  const bound: MaintenanceDatabase = {
    accountId: options.accountId, databaseName: options.databaseName, mycoHome: options.mycoHome,
    runner: options.runner, configDir: migrationStage.dir, configFile: migrationStage.configFile,
  };
  const state = await readCloudflareMaintenance(bound);
  requireCloudflareUpdateState(record, receipt, state);

  if (receipt.stage === 'prepared') {
    const prepared = await options.prepare(record);
    record = prepared.record;
    checkpoint({ candidate: prepared.versionId, stage: 'uploaded' });
  }
  const candidate = receipt.candidate;
  if (candidate === undefined) throw new Error(`The update receipt has no candidate Worker. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  options.reportCandidate(candidate);
  if (receipt.stage === 'uploaded' || receipt.stage === 'claim-sent') {
    if (receipt.stage === 'uploaded') checkpoint({ stage: 'claim-sent' });
    if (state.claim === null) await takeCloudflareClaim(bound, receipt, { ...options.claimRetry, report: options.report });
    checkpoint({ stage: 'claim-held' });
  }
  if (receipt.stage === 'claim-held') {
    if (await cloudflareWorkerFences(record.url, options.fetchImpl)) checkpoint({ stage: 'fenced' });
    else checkpoint({ stage: 'fallback-releasing' });
  }
  if (receipt.stage === 'fallback-releasing') {
    await releaseCloudflareClaim(bound, receipt, { schema: receipt.start, next: CLOUDFLARE_UPDATE_COMMAND });
    checkpoint({ stage: 'unfenced', unfenced: true });
  }
  if (receipt.unfenced && receipt.stage !== 'released') {
    options.report?.('The serving Worker predates the write fence. This update runs without a hold. Writes between its recovery point and first migration are outside that recovery point.');
  }

  if (['fenced', 'unfenced', 'bookmarked', 'migrating', 'schema-ready'].includes(receipt.stage)) {
    const database: MaintenanceDatabase = receipt.unfenced
      ? { ...options.workerConfig, databaseName: options.databaseName } : bound;
    record = await applyCloudflareSchema({
      ...database, record, receipt, checkedSchema: state.schema, persist: options.persist,
      report: options.report, observe: options.observe, overloadRetry: options.overloadRetry,
    });
    receipt = record.updateReceipts!.find(entry => entry.owner === receipt.owner)!;
  }

  const worker = new CloudflareWorkerUpdate({ ...options.workerConfig, report: options.report, workerRetry: options.workerRetry });
  let confirmed: MaintenanceState | undefined;
  if (receipt.stage === 'schema-ready' || receipt.stage === 'activating') {
    const live = await soleCloudflareVersion({ ...options, workerName: record.workerName });
    if (live !== candidate && live !== receipt.predecessor) {
      throw new Error(`The serving Worker is ${live ?? 'unproved'}, outside this update receipt. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
    }
    options.reportActivation('attempted; outcome unknown');
    if (live !== candidate) {
      checkpoint({ stage: 'activating', activationSent: true });
      await worker.deploy(candidate);
    }
    const after = await confirmCloudflareActivation(bound, {
      workerName: record.workerName, versionId: candidate, schema: receipt.target, next: CLOUDFLARE_UPDATE_COMMAND,
    });
    confirmed = after;
    requireCloudflareUpdateDatabase(after, record, receipt);
    if (receipt.unfenced) {
      if (after.claim !== null) refuseCloudflareClaim(after, 'update');
    } else if (after.claim?.owner !== receipt.owner) {
      if (after.claim !== null) refuseCloudflareClaim(after, 'update');
      throw new Error(`D1 no longer holds this update's claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
    }
    record = recordCloudflareVersion({
      ...record, previousVersionId: receipt.predecessor, release: receipt.release,
      versionId: candidate, deployedAt: new Date().toISOString(),
    }, candidate);
    checkpoint({ stage: 'serving' });
    options.reportPublication();
  }
  options.reportActivation('applied');
  if (receipt.stage === 'serving' || receipt.stage === 'released') {
    const after = confirmed ?? await confirmCloudflareActivation(bound, {
      workerName: record.workerName, versionId: candidate, schema: receipt.target, next: CLOUDFLARE_UPDATE_COMMAND,
    });
    requireCloudflareUpdateDatabase(after, record, receipt);
    if (after.claim !== null && after.claim.owner !== receipt.owner) refuseCloudflareClaim(after, 'update');
    if (receipt.stage === 'serving') {
      if (after.claim !== null) await releaseCloudflareClaim(bound, receipt, { schema: receipt.target, next: CLOUDFLARE_UPDATE_COMMAND });
      checkpoint({ stage: 'released' });
    } else if (after.claim !== null) refuseCloudflareClaim(after, 'update', record);
  }
  await worker.triggers();
  checkpoint({ stage: 'completed' });
  options.reportPublication();
  return { versionId: candidate, record };
}
