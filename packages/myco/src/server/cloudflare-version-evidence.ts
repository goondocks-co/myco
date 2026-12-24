import { z } from 'zod';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { getPluginVersion } from '../version.js';
import { runCloudflareCommand, wranglerJson, type CloudflareOptions, type DeploymentRecord } from './cloudflare.js';
import { OPERATOR_AUTH_TIMEOUT_MS, readCloudflareAnswer } from './cloudflare-read.js';
import { CLOUDFLARE_STATUS_COMMAND, CloudflareMaintenanceRefused, readCloudflareMaintenance, type MaintenanceDatabase, type MaintenanceState } from './cloudflare-maintenance.js';
import { CLOUDFLARE_UPDATE_COMMAND, MANUAL_CLAIM_RECOVERY } from './cloudflare-update-receipt.js';

const MESSAGE_PREFIX = 'Myco Worker ';
export const workerVersionId = z.string().uuid().transform(id => id.toLowerCase());
const schemaEvidence = z.object({ schema: z.number().int().positive().safe(), release: z.string().min(1), writeFence: z.literal(true).optional() });
export type WorkerVersionEvidence = z.infer<typeof schemaEvidence>;
const currentEvidence = (): WorkerVersionEvidence => ({ schema: SERVER_SCHEMA_VERSION, release: getPluginVersion(), writeFence: true });

export function cloudflareVersionMessage(): string {
  return MESSAGE_PREFIX + JSON.stringify(currentEvidence());
}

export function recordCloudflareVersion(record: DeploymentRecord, versionId: string | null,
  evidence: WorkerVersionEvidence = currentEvidence(),
): DeploymentRecord {
  if (versionId === null) return record;
  const cached = record.workerVersions?.[versionId];
  const retained = cached?.writeFence === true && cached.schema === evidence.schema && cached.release === evidence.release
    ? { ...evidence, writeFence: true as const } : evidence;
  return { ...record, workerVersions: { ...record.workerVersions, [versionId]: retained } };
}

const versionAnswer = z.object({
  id: workerVersionId,
  annotations: z.object({ 'workers/message': z.string().nullish() }).nullish(),
});

/** Version metadata takes precedence over the local record of an activation. */
export async function cloudflareVersionEvidence(
  options: CloudflareOptions, record: DeploymentRecord, versionId: string,
): Promise<WorkerVersionEvidence | null> {
  const result = await readCloudflareAnswer(options.readRetry, () => runCloudflareCommand(
    options, ['versions', 'view', versionId, '--name', record.workerName, '--json'], OPERATOR_AUTH_TIMEOUT_MS,
  ));
  const answer = versionAnswer.safeParse(wranglerJson(result.stdout));
  if (!answer.success || answer.data.id !== versionId) throw new Error('Cloudflare did not return the requested Worker version');
  const message = answer.data.annotations?.['workers/message'];
  if (message?.startsWith(MESSAGE_PREFIX)) {
    const evidence = schemaEvidence.safeParse(wranglerJson(message.slice(MESSAGE_PREFIX.length)));
    if (!evidence.success) throw new Error('The Worker version has an unreadable Myco schema annotation');
    return evidence.data;
  }
  const cached = schemaEvidence.safeParse(record.workerVersions?.[versionId]);
  return cached.success ? cached.data : null;
}

const deploymentAnswer = z.object({
  versions: z.array(z.object({ version_id: workerVersionId, percentage: z.number() })),
});

/** The latest deployment must name one version with its full traffic share. */
export async function cloudflareTraffic(options: CloudflareOptions & { workerName: string }) {
  const result = await readCloudflareAnswer(options.readRetry, () => runCloudflareCommand(
    options, ['deployments', 'status', '--name', options.workerName, '--json'], OPERATOR_AUTH_TIMEOUT_MS,
  ));
  const answer = deploymentAnswer.safeParse(wranglerJson(result.stdout));
  if (!answer.success) throw new Error('Cloudflare did not return a readable Worker traffic allocation');
  const { versions } = answer.data;
  return { versionId: versions.length === 1 && versions[0]!.percentage === 100 ? versions[0]!.version_id : null,
    description: versions.map(({ version_id, percentage }) => `${version_id} at ${percentage}%`).join(', ') || 'no serving versions' };
}

export async function soleCloudflareVersion(options: CloudflareOptions & { workerName: string }): Promise<string | null> {
  return (await cloudflareTraffic(options)).versionId;
}
/** An activation settles only when the provider shows the expected schema and sole serving version. */
export async function confirmCloudflareActivation(options: MaintenanceDatabase, target: {
  workerName: string; versionId?: string; schema: number; next: string; claimed?: boolean;
}): Promise<MaintenanceState> {
  const state = await readCloudflareMaintenance(options).catch(cause => {
    throw new Error(`D1 could not confirm the schema after Worker activation. Run ${target.next}.`, { cause });
  });
  if (state.schema !== target.schema) {
    const repair = state.schema === SERVER_SCHEMA_VERSION
      ? `Run ${CLOUDFLARE_UPDATE_COMMAND}.`
      : `Use the Myco release that serves schema ${state.schema}, then run ${CLOUDFLARE_UPDATE_COMMAND}.`;
    const version = target.versionId === undefined ? 'the activated Worker' : `Worker ${target.versionId}`;
    const mismatch = `The Deployment's schema is ${state.schema} while ${version} serves schema ${target.schema}. The Deployment refuses writes until a matching Worker serves.`;
    if (target.claimed) throw new CloudflareMaintenanceRefused(`${mismatch} ${MANUAL_CLAIM_RECOVERY}`);
    throw new Error(`${mismatch} ${repair}`);
  }
  if (target.versionId === undefined) return state;
  let traffic;
  try {
    traffic = await cloudflareTraffic({ ...options, workerName: target.workerName });
  } catch (cause) {
    throw new Error(`Worker ${target.versionId} could not be confirmed at 100% of traffic. Run ${target.next}.`, { cause });
  }
  if (traffic.versionId === target.versionId) return state;
  const mismatch = `Worker ${target.versionId} could not be confirmed at 100% of traffic. Cloudflare reports ${traffic.description}.`;
  if (target.claimed) throw new CloudflareMaintenanceRefused(`${mismatch} ${MANUAL_CLAIM_RECOVERY}`);
  throw new Error(`${mismatch} Run ${target.next || CLOUDFLARE_STATUS_COMMAND}.`);
}
