import type { CloudflareSchemaUpdate, DeploymentRecord } from './cloudflare.js';

export const CLOUDFLARE_UPDATE_COMMAND = 'myco server update --target cloudflare';
export const CLOUDFLARE_ROLLBACK_COMMAND = 'myco server rollback --target cloudflare';

export type UpdateStage =
  | 'prepared' | 'uploaded' | 'claim-sent' | 'claim-held' | 'fenced'
  | 'fallback-releasing' | 'unfenced' | 'bookmarked' | 'migrating'
  | 'schema-ready' | 'activating' | 'serving' | 'released'
  | 'rollback-serving' | 'completed' | 'abandoned';

export interface CloudflareUpdateReceipt {
  owner: string;
  operation: 'update';
  databaseId: string;
  deploymentId: string;
  start: number;
  target: number;
  release: string;
  predecessor: string;
  predecessorRelease?: string;
  candidate?: string;
  stage: UpdateStage;
  unfenced?: true;
  point?: CloudflareSchemaUpdate;
  migrationSent?: true;
  reached?: number;
  activationSent?: true;
}

export function openCloudflareUpdate(record: DeploymentRecord): CloudflareUpdateReceipt | undefined {
  return record.updateReceipts?.slice().reverse().find(receipt => receipt.stage !== 'completed' && receipt.stage !== 'abandoned');
}

export function saveCloudflareUpdate(record: DeploymentRecord, receipt: CloudflareUpdateReceipt): DeploymentRecord {
  const existing = record.updateReceipts ?? [];
  return { ...record, updateReceipts: existing.some(entry => entry.owner === receipt.owner)
    ? existing.map(entry => entry.owner === receipt.owner ? receipt : entry)
    : [...existing, receipt] };
}
