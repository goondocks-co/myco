import type { CloudflareSchemaUpdate, DeploymentRecord } from './cloudflare.js';

export const CLOUDFLARE_UPDATE_COMMAND = 'myco server update --target cloudflare';
export const CLOUDFLARE_ROLLBACK_COMMAND = 'myco server rollback --target cloudflare';
export const MANUAL_CLAIM_RECOVERY = 'See “Release a hosted maintenance claim by hand” in docs/self-hosting.md.';
const CLOSED_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60_000;

export type UpdateStage =
  | 'prepared' | 'uploaded' | 'claim-sent' | 'claim-held' | 'fenced'
  | 'probe-releasing' | 'fallback-releasing' | 'bookmarked' | 'migrating'
  | 'schema-ready' | 'placed' | 'activating' | 'serving' | 'released'
  | 'rollback-serving' | 'completed' | 'abandoned' | 'failed';

export interface CloudflareUpdateReceipt {
  owner: string;
  operation: 'update';
  requestId?: string;
  generation?: string;
  settled?: true;
  codeOnly?: boolean;
  source?: boolean;
  cpuLimit?: boolean;
  databaseId: string;
  deploymentId: string;
  start: number;
  target: number;
  release: string;
  predecessor: string;
  predecessorRelease?: string;
  predecessorFenced?: true;
  candidate?: string;
  replacedCandidate?: string;
  stage: UpdateStage;
  preClaimProbe?: true;
  probeIssue?: string;
  point?: CloudflareSchemaUpdate;
  migrationSent?: true;
  reached?: number;
  activationSent?: true;
  closedAt?: number;
}

export function expectedTraffic(receipt: Pick<CloudflareUpdateReceipt, 'candidate' | 'predecessor' | 'replacedCandidate'>, version: string | null) {
  return !!version && (version === receipt.predecessor || version === receipt.candidate || version === receipt.replacedCandidate);
}

export const closedCloudflareUpdate = (receipt: CloudflareUpdateReceipt): boolean =>
  receipt.stage === 'completed' || receipt.stage === 'abandoned' || !!receipt.settled;

export const unsettledRequest = (receipt: CloudflareUpdateReceipt) => !!receipt.requestId && !receipt.settled;

export function openCloudflareUpdate(record: DeploymentRecord): CloudflareUpdateReceipt | undefined {
  return record.updateReceipts?.slice().reverse().find(receipt => !closedCloudflareUpdate(receipt));
}

export function saveCloudflareUpdate(record: DeploymentRecord, receipt: CloudflareUpdateReceipt): DeploymentRecord {
  const now = Date.now();
  const dateClosed = (entry: CloudflareUpdateReceipt) => closedCloudflareUpdate(entry) && entry.closedAt === undefined
    ? { ...entry, closedAt: now } : entry;
  const existing = (record.updateReceipts ?? []).filter(entry => unsettledRequest(entry) || !closedCloudflareUpdate(entry)
    || entry.closedAt === undefined || entry.closedAt >= now - CLOSED_RECEIPT_RETENTION_MS).map(dateClosed);
  receipt = dateClosed(receipt);
  return { ...record, updateReceipts: existing.some(entry => entry.owner === receipt.owner)
    ? existing.map(entry => entry.owner === receipt.owner ? receipt : entry)
    : [...existing, receipt] };
}

export function cloudflareClaimExit(receipt: CloudflareUpdateReceipt, schema: number, restore?: string): string {
  if (schema === receipt.start) return `Run ${CLOUDFLARE_ROLLBACK_COMMAND}.`;
  if (restore !== undefined) return `Restore the recovery point with ${restore}, then run ${CLOUDFLARE_ROLLBACK_COMMAND}.`;
  return MANUAL_CLAIM_RECOVERY;
}
