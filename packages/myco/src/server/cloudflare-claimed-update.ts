import { randomUUID } from 'node:crypto';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { getPluginVersion } from '../version.js';
import { finishServing } from './cloudflare-serving.js';
import type { PlacementOperator } from './cloudflare-placement.js';
import { accountResourceNames, type CloudflareOptions, type DeploymentRecord } from './cloudflare.js';
import { admitCloudflareUpgrade, applyCloudflareSchema, cloudflareRestoreCommand } from './cloudflare-schema.js';
import {
  claimStampDisagrees, CloudflareMaintenanceRefused, CLOUDFLARE_STATUS_COMMAND, peopleUnplaced, readCloudflareMaintenance, refuseCloudflareClaim,
  releaseCloudflareClaim, requireCloudflareUpdateDatabase, takeCloudflareClaim,
  type MaintenanceDatabase, type MaintenanceState,
} from './cloudflare-maintenance.js';
import {
  CLOUDFLARE_ROLLBACK_COMMAND, CLOUDFLARE_UPDATE_COMMAND, MANUAL_CLAIM_RECOVERY, saveCloudflareUpdate,
  type CloudflareUpdateReceipt,
} from './cloudflare-update-receipt.js';
import { cloudflareClaimedMigrationLocation, stageCloudflareClaimedMigrations } from './cloudflare-stage.js';
import { cloudflareTraffic, cloudflareVersionEvidence, confirmCloudflareActivation, recordCloudflareVersion } from './cloudflare-version-evidence.js';
import { cloudflareFenceProbeFailure, cloudflareFenceReading, verifyCloudflareFence } from './cloudflare-fence-probe.js';
import { CloudflareWorkerUpdate, type WorkerRetry } from './cloudflare-worker-update.js';
import type { OverloadRetry } from './cloudflare-migration-pacing.js';

type SchemaOptions = Parameters<typeof applyCloudflareSchema>[0];
/** What placing a Deployment's people is handed: the database as the update reaches it, and the update's own records. */
export type CloudflarePlacement = (update: { database: MaintenanceDatabase; record: DeploymentRecord; receipt: CloudflareUpdateReceipt }) => Promise<void>;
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
  operator: PlacementOperator;
  confirmOrigin?: () => Promise<void>;
  /** Places the Deployment's people once its schema is ready and before the new Worker serves them. */
  place: CloudflarePlacement;
}

const CANNOT_HOLD = `The serving Worker is from a release before 2.0.0-alpha.35, which cannot hold writes while people are placed in projects, so nothing was changed. Update the server with Myco 2.0.0-alpha.42 first. Then, with this release, run ${CLOUDFLARE_UPDATE_COMMAND}.`;

export function cloudflareClaimRestore(options: CloudflareOptions, record: DeploymentRecord, receipt: CloudflareUpdateReceipt): string | undefined {
  if (receipt.point === undefined) return undefined;
  const location = cloudflareClaimedMigrationLocation(receipt, options.mycoHome);
  return cloudflareRestoreCommand({ ...options, configDir: location.dir, configFile: location.configFile }, record, receipt.point.bookmark);
}

export async function beginCloudflareUpdate(options: MaintenanceDatabase, record: DeploymentRecord, state: MaintenanceState,
  predecessor: string, report?: (line: string) => void, owner: string = randomUUID(),
): Promise<CloudflareUpdateReceipt> {
  if (!record.databaseId || !state.deploymentId) {
    throw new Error(`D1 did not confirm the recorded Deployment's identity. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  }
  await admitCloudflareUpgrade(options, state.schema, report);
  const cached = record.workerVersions?.[predecessor];
  const evidence = cached?.writeFence === true ? cached : await cloudflareVersionEvidence(options, record, predecessor).catch(cause => {
    throw new Error(`The serving Worker's version evidence could not be read. No claim was taken. Run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause });
  });
  return {
    owner, operation: 'update', databaseId: record.databaseId, deploymentId: state.deploymentId,
    start: state.schema, target: SERVER_SCHEMA_VERSION, release: getPluginVersion(), predecessor, stage: 'prepared',
    predecessorRelease: evidence?.release ?? (record.versionId === predecessor ? record.release : undefined),
    predecessorFenced: evidence?.writeFence,
  };
}

export function requireCloudflareUpdateState(record: DeploymentRecord, receipt: CloudflareUpdateReceipt, state: MaintenanceState,
): void {
  if (state.claim !== null && state.claim.owner !== receipt.owner) refuseCloudflareClaim(state, 'update');
  requireCloudflareUpdateDatabase(state, record, receipt);
  if (state.claim?.owner === receipt.owner && claimStampDisagrees(receipt, state.schema)) {
    throw new CloudflareMaintenanceRefused(`The update claim is held with D1 at schema ${state.schema}, outside the receipt's expected state (${receipt.start} to ${receipt.target}, stage ${receipt.stage}). ${MANUAL_CLAIM_RECOVERY}`);
  }
  if (receipt.stage === 'rollback-serving') throw new Error(`A rollback has started. Run ${CLOUDFLARE_ROLLBACK_COMMAND}.`);
  const beforeClaim = ['prepared', 'uploaded', 'claim-sent'].includes(receipt.stage);
  const mayLackClaim = receipt.codeOnly || beforeClaim || ['probe-releasing', 'fallback-releasing', 'serving', 'released'].includes(receipt.stage);
  const beforeMigration = !receipt.migrationSent;
  const afterMigration = ['schema-ready', 'placed', 'activating', 'serving', 'released'].includes(receipt.stage);
  const expectedStamp = afterMigration ? receipt.target : beforeMigration ? receipt.start : null;
  if ((!mayLackClaim && state.claim === null)
    || (receipt.binding === undefined && !receipt.source && (receipt.stage === 'prepared' || receipt.stage === 'uploaded') && state.claim !== null)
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
  const migrationStage = !receipt.codeOnly && stageCloudflareClaimedMigrations(record, receipt, options.mycoHome);
  const bound: MaintenanceDatabase = !migrationStage ? options : {
    accountId: options.accountId, databaseName: options.databaseName, mycoHome: options.mycoHome,
    runner: options.runner, configDir: migrationStage.dir, configFile: migrationStage.configFile,
  };
  const state = await readCloudflareMaintenance(bound);
  requireCloudflareUpdateState(record, receipt, state);
  // A database restored to a moment before its people were placed has them placed again, whatever this machine recorded.
  if (['placed', 'activating', 'serving', 'released'].includes(receipt.stage) && state.claim !== null && await peopleUnplaced(bound)) checkpoint({ stage: 'schema-ready' });

  const reserved = receipt.binding !== undefined;
  const claim = async () => {
    if (state.claim !== null) return;
    if (!receipt.predecessorFenced && !receipt.codeOnly) {
      const reading = await cloudflareFenceReading(record.url, options.fetchImpl);
      if (reading.kind !== 'normal') throw new CloudflareMaintenanceRefused(cloudflareFenceProbeFailure(reading.description));
      checkpoint({ preClaimProbe: true });
    }
    if (!reserved) checkpoint({ stage: 'claim-sent' });
    await takeCloudflareClaim(bound, receipt, { ...options.claimRetry, report: options.report,
      notTaken: () => checkpoint({ stage: !reserved ? 'uploaded' : receipt.requestId ? receipt.stage : 'abandoned', preClaimProbe: undefined }),
    });
  };
  if (reserved && ['prepared', 'uploaded', 'claim-sent', 'placed', 'activating'].includes(receipt.stage)) {
    if (receipt.stage === 'prepared') await accountResourceNames(options);
    await claim();
  }
  if (receipt.stage === 'prepared') {
    const prepared = await options.prepare(record);
    record = recordCloudflareVersion(prepared.record, prepared.versionId);
    checkpoint({ candidate: prepared.versionId, stage: 'uploaded' });
  }
  const candidate = receipt.candidate;
  if (candidate === undefined) throw new Error(`The update receipt has no candidate Worker. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  options.reportCandidate(candidate);
  if (receipt.stage === 'uploaded' || receipt.stage === 'claim-sent') {
    if (!reserved && !receipt.codeOnly) await claim();
    checkpoint({ stage: receipt.codeOnly ? 'placed' : 'claim-held' });
  }
  if (receipt.stage === 'claim-held') {
    const probe = receipt.predecessorFenced ? 'fenced' : receipt.preClaimProbe
      ? await verifyCloudflareFence(record.url, options.fetchImpl, options.claimRetry?.sleep)
      : { issue: 'no pre-claim reading was recorded' };
    if (probe === 'fenced') {
      checkpoint({ stage: 'fenced' });
      options.report?.('Writes are held from here until the new Worker serves. Members keep capture on their machines and send it afterwards.');
    }
    else if (probe === 'normal') checkpoint({ stage: 'fallback-releasing' });
    else checkpoint({ stage: 'probe-releasing', probeIssue: probe.issue });
  }
  if (receipt.stage === 'probe-releasing') {
    const issue = receipt.probeIssue ?? 'the sign-in response was unreadable';
    await releaseCloudflareClaim(bound, receipt, { schema: receipt.start, next: CLOUDFLARE_UPDATE_COMMAND });
    checkpoint({ stage: 'uploaded', preClaimProbe: undefined, probeIssue: undefined });
    throw new CloudflareMaintenanceRefused(cloudflareFenceProbeFailure(issue));
  }
  if (receipt.stage === 'fallback-releasing') {
    await releaseCloudflareClaim(bound, receipt, { schema: receipt.start, next: CLOUDFLARE_UPDATE_COMMAND });
    checkpoint({ stage: 'uploaded', preClaimProbe: undefined });
    throw new CloudflareMaintenanceRefused(CANNOT_HOLD);
  }

  if (['fenced', 'bookmarked', 'migrating', 'schema-ready'].includes(receipt.stage)) {
    record = await applyCloudflareSchema({
      ...bound, record, receipt, checkedSchema: state.schema, persist: options.persist,
      report: options.report, observe: options.observe, overloadRetry: options.overloadRetry,
    });
    receipt = record.updateReceipts!.find(entry => entry.owner === receipt.owner)!;
  }

  if (receipt.stage === 'schema-ready') {
    await options.place({ database: bound, record, receipt });
    checkpoint({ stage: 'placed' });
  }

  const worker = new CloudflareWorkerUpdate({ ...options.workerConfig, report: options.report, workerRetry: options.workerRetry });
  let confirmed: MaintenanceState | undefined;
  if (receipt.stage === 'placed' || receipt.stage === 'activating') {
    const traffic = await cloudflareTraffic({ ...options, workerName: record.workerName });
    if (traffic.versionId !== candidate && traffic.versionId !== receipt.predecessor) {
      throw new CloudflareMaintenanceRefused(`Cloudflare reports ${traffic.description}. This update expects ${candidate} or ${receipt.predecessor} at 100%. ${MANUAL_CLAIM_RECOVERY}`);
    }
    options.reportActivation('attempted; outcome unknown');
    if (traffic.versionId !== candidate) {
      checkpoint({ stage: 'activating', activationSent: true });
      await worker.deploy(candidate, (reserved || options.confirmOrigin) && { workerName: record.workerName, predecessor: receipt.predecessor });
    }
    const after = await confirmCloudflareActivation(bound, {
      workerName: record.workerName, versionId: candidate, schema: receipt.target, next: CLOUDFLARE_UPDATE_COMMAND, claimed: true,
    });
    confirmed = after;
    requireCloudflareUpdateDatabase(after, record, receipt);
    if (after.claim !== null && after.claim.owner !== receipt.owner) refuseCloudflareClaim(after, 'update');
    if ((reserved || !receipt.codeOnly) && after.claim === null) {
      throw new Error(`D1 no longer holds this update's claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
    }
    record = recordCloudflareVersion({
      ...record, previousVersionId: candidate === receipt.predecessor || receipt.operation === 'create' ? null : receipt.predecessor, release: receipt.release,
      versionId: candidate, deployedAt: new Date().toISOString(),
    }, candidate);
    checkpoint({ stage: 'serving' });
    options.reportPublication();
  }
  options.reportActivation('applied');
  if (reserved) {
    await options.confirmOrigin?.();
    await finishServing(bound, options.operator, record, receipt, {
      versionId: candidate, schema: receipt.target, release: receipt.release, next: CLOUDFLARE_UPDATE_COMMAND,
    }, () => worker.triggers(), confirmed);
  } else if (receipt.stage === 'serving' || receipt.stage === 'released') {
    const after = confirmed ?? await confirmCloudflareActivation(bound, {
      workerName: record.workerName, versionId: candidate, schema: receipt.target, next: CLOUDFLARE_UPDATE_COMMAND, claimed: true,
    });
    requireCloudflareUpdateDatabase(after, record, receipt);
    if (after.claim !== null && after.claim.owner !== receipt.owner) refuseCloudflareClaim(after, 'update');
    await options.confirmOrigin?.();
    // A database restore to a moment before the release brings this update's claim back; the candidate is proven serving, so it is released again.
    if (after.claim !== null) {
      await releaseCloudflareClaim(bound, receipt, { schema: receipt.target, next: CLOUDFLARE_UPDATE_COMMAND });
      options.report?.('The write hold is released; the Deployment accepts writes again.');
    }
    if (receipt.stage === 'serving') checkpoint({ stage: 'released' });
  }
  if (!reserved) await worker.triggers();
  checkpoint({ stage: 'completed' });
  options.reportPublication();
  return { versionId: candidate, record };
}
