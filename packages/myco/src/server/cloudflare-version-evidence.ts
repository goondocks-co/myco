import { z } from 'zod';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { getPluginVersion } from '../version.js';
import { runCloudflareCommand, wranglerJson, type CloudflareOptions, type DeploymentRecord } from './cloudflare.js';
import { OPERATOR_AUTH_TIMEOUT_MS } from './cloudflare-read.js';

const MESSAGE_PREFIX = 'Myco Worker ';
export const workerVersionId = z.string().uuid().transform(id => id.toLowerCase());
const schemaEvidence = z.object({ schema: z.number().int().positive().safe(), release: z.string().min(1) });
export type WorkerVersionEvidence = z.infer<typeof schemaEvidence>;

export function cloudflareVersionMessage(): string {
  return MESSAGE_PREFIX + JSON.stringify({ schema: SERVER_SCHEMA_VERSION, release: getPluginVersion() });
}

export function recordCloudflareVersion(record: DeploymentRecord, versionId: string | null,
  evidence: WorkerVersionEvidence = { schema: SERVER_SCHEMA_VERSION, release: getPluginVersion() },
): DeploymentRecord {
  if (versionId === null) return record;
  return { ...record, workerVersions: { ...record.workerVersions, [versionId]: evidence } };
}

const versionAnswer = z.object({
  id: workerVersionId,
  annotations: z.object({ 'workers/message': z.string().nullish() }).nullish(),
});

/** Version metadata takes precedence over the local record of an activation. */
export async function cloudflareVersionEvidence(
  options: CloudflareOptions, record: DeploymentRecord, versionId: string,
): Promise<WorkerVersionEvidence | null> {
  const result = await runCloudflareCommand(
    options, ['versions', 'view', versionId, '--name', record.workerName, '--json'], OPERATOR_AUTH_TIMEOUT_MS,
  );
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
export async function soleCloudflareVersion(options: CloudflareOptions & { workerName: string }): Promise<string | null> {
  const result = await runCloudflareCommand(
    options, ['deployments', 'status', '--name', options.workerName, '--json'], OPERATOR_AUTH_TIMEOUT_MS,
  );
  const answer = deploymentAnswer.safeParse(wranglerJson(result.stdout));
  if (!answer.success) throw new Error('Cloudflare did not return a readable Worker traffic allocation');
  const { versions } = answer.data;
  return versions.length === 1 && versions[0]!.percentage === 100 ? versions[0]!.version_id : null;
}
