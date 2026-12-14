import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { z } from 'zod';
import { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY } from '@myco-server-worker/db/meta/write-fence.js';
import { exportStartSql, operatorExportHold } from '@myco-server-worker/db/recovery/export-start.js';
import { SQL_NOW_MS } from '@myco-server-worker/core/run-deadline.js';
import { abortSql, refusalCode, refused } from '@myco-server-worker/db/kernel/refusal.js';
import {
  CloudflareAuthenticationError, cloudflareDatabaseHasTables, D1_STATEMENT_TIMEOUT_MS,
  queryCloudflareDatabase, runCloudflareCommand, wranglerJson,
  type CloudflareOptions, type DeploymentRecord,
} from './cloudflare.js';
import { CommandFailed } from './runner.js';
import { isD1Overload } from './cloudflare-migration-pacing.js';
import { cloudflareClaimExit, closedCloudflareUpdate, CLOUDFLARE_UPDATE_COMMAND, CLOUDFLARE_ROLLBACK_COMMAND,
  MANUAL_CLAIM_RECOVERY, openCloudflareUpdate, type CloudflareUpdateReceipt } from './cloudflare-update-receipt.js';

export const CLOUDFLARE_STATUS_COMMAND = 'myco server status --target cloudflare';
const CLAIM_NO_LONGER_HELD = refusalCode('claim_no_longer_held');
const LEASE_SCHEMA = 33;
const OPERATOR_HOLD_SCHEMA = 43;
const RUNNER_LEASE_SCHEMA = 79;
const CLAIM_WAIT_MS = 180_000;
const CLAIM_POLL_MS = 3_000;
const CLAIM_CONFIRM_MIN_MS = 5_000;
const META_CLAIM = `(SELECT value FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}')`;
const DEPLOYMENT_ID = "(SELECT value FROM schema_meta WHERE key = 'deployment_id')";
const STAMP = "(SELECT value FROM schema_meta WHERE key = 'version')";
const EXPORT_RESERVED = `EXISTS (SELECT 1 FROM schema_meta WHERE key = '${RECOVERY_EXPORT_START_KEY}')`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const ownedClaim = (owner: string) => `json_extract(${META_CLAIM}, '$.owner') = ${literal(owner)}`;

export type MaintenanceDatabase = CloudflareOptions & { databaseName: string };
const maintenanceRow = z.object({
  value: z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().safe()),
  claim: z.string().nullable(),
  deploymentId: z.string().min(1).nullish(),
});
const claimValue = z.object({
  owner: z.string().min(1),
  operation: z.string().regex(/^[a-z]+(?:_[a-z]+)*$/),
  claimed_at: z.number().int().nonnegative().max(8_640_000_000_000_000),
});
const claimBlocker = z.object({
  leases: z.number().int().nonnegative(),
  reservation: z.string().nullable(),
  attempt: z.string().nullable(),
  reserved_at: z.number().nullable(),
});

export interface MaintenanceState {
  schema: number;
  deploymentId: string | null;
  claim: { owner: string; operation: string; since: string } | null;
}

export class CloudflareMaintenanceRefused extends Error {}
export class CloudflareClaimLost extends Error {
  constructor() {
    super(`D1 migration refused because the claim is no longer held. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  }
}

/** Read the live stamp, lineage and claim in the same D1 snapshot. */
export async function readCloudflareMaintenance(options: MaintenanceDatabase, timeoutMs = D1_STATEMENT_TIMEOUT_MS): Promise<MaintenanceState> {
  let rows: unknown;
  try {
    rows = await queryCloudflareDatabase({
      ...options,
      sql: `SELECT value, ${META_CLAIM} AS claim, ${DEPLOYMENT_ID} AS deploymentId FROM schema_meta WHERE key = 'version'`,
      timeoutMs,
    });
  } catch (error) {
    if (error instanceof CommandFailed && /\bno such table:\s+(?:main\.)?schema_meta\b/i.test(error.stdout + error.stderr)
      && !await cloudflareDatabaseHasTables(options)) return { schema: 0, deploymentId: null, claim: null };
    throw error;
  }
  const answer = z.array(maintenanceRow).length(1).safeParse(rows);
  if (!answer.success) throw new Error('D1 did not return a valid schema stamp and maintenance state');
  const row = answer.data[0]!;
  const state = { schema: row.value, deploymentId: row.deploymentId ?? null };
  if (row.claim === null) return { ...state, claim: null };
  let value: unknown;
  try { value = JSON.parse(row.claim); }
  catch { throw new Error('D1 has an unreadable maintenance claim'); }
  const claim = claimValue.safeParse(value);
  if (!claim.success) throw new Error('D1 has an unreadable maintenance claim');
  return { ...state, claim: {
    owner: claim.data.owner, operation: claim.data.operation, since: new Date(claim.data.claimed_at).toISOString(),
  } };
}

export function claimStampDisagrees(receipt: CloudflareUpdateReceipt, schema: number): boolean {
  return schema < receipt.start || schema > receipt.target
    || (!closedCloudflareUpdate(receipt) && !receipt.migrationSent && schema !== receipt.start)
    || (['schema-ready', 'activating', 'serving'].includes(receipt.stage) && schema !== receipt.target);
}

export function cloudflareMaintenanceLine(state: MaintenanceState, record?: DeploymentRecord, evidence?: {
  restore?: string; traffic?: { versionId: string | null; description: string };
}): string {
  const { claim } = state;
  const pending = record === undefined ? undefined : openCloudflareUpdate(record);
  const stage = pending === undefined ? '' : ` Local update stage: ${pending.stage}.`;
  if (claim === null) return pending === undefined ? 'Maintenance claim is clear.'
    : `Maintenance claim is clear.${stage} Run ${pending.stage === 'rollback-serving' ? CLOUDFLARE_ROLLBACK_COMMAND : CLOUDFLARE_UPDATE_COMMAND}.`;
  const local = record?.updateReceipts?.find(receipt => receipt.owner === claim.owner);
  const found = `for ${claim.operation} since ${claim.since}.`;
  if (local === undefined) return `Maintenance claim held by another machine ${found}${stage} On the machine that started it, run ${CLOUDFLARE_UPDATE_COMMAND}. If the machine or receipt is gone, ${MANUAL_CLAIM_RECOVERY}`;
  const owned = `This machine owns the maintenance claim ${found} Local update stage: ${local.stage}.`;
  if (state.deploymentId !== local.deploymentId || record?.databaseId !== local.databaseId || claimStampDisagrees(local, state.schema)) {
    return `${owned} D1 reports schema ${state.schema} and the Deployment or schema differs from the receipt's expected state. ${MANUAL_CLAIM_RECOVERY}`;
  }
  const traffic = evidence?.traffic;
  if (state.schema === local.target && traffic !== undefined && (traffic.versionId === null
    || (traffic.versionId !== local.candidate && (closedCloudflareUpdate(local) || local.stage === 'serving' || traffic.versionId !== local.predecessor)))) {
    return `${owned} Cloudflare reports ${traffic.description}. ${MANUAL_CLAIM_RECOVERY}`;
  }
  if ((local.stage === 'migrating' && state.schema !== local.target) || (closedCloudflareUpdate(local) && state.schema !== local.target)
    || (local.stage === 'rollback-serving' && state.schema === local.start)) {
    return `${owned} The Deployment refuses writes until the claim is released. ${cloudflareClaimExit(local, state.schema, evidence?.restore)}`;
  }
  if (state.schema === local.start && !closedCloudflareUpdate(local)) {
    return `${owned} Run ${CLOUDFLARE_UPDATE_COMMAND}. To give up this update and release the claim instead, run ${CLOUDFLARE_ROLLBACK_COMMAND}.`;
  }
  return `${owned} Run ${CLOUDFLARE_UPDATE_COMMAND}.`;
}

export function refuseCloudflareClaim(state: MaintenanceState, action: string, record?: DeploymentRecord): never {
  throw new CloudflareMaintenanceRefused(`Cloudflare ${action} refused. ${cloudflareMaintenanceLine(state, record)}`);
}

export async function observeCloudflareMaintenance(
  options: MaintenanceDatabase, action: 'create' | 'update' | 'rollback',
): Promise<MaintenanceState> {
  try {
    return action !== 'rollback' && !await cloudflareDatabaseHasTables(options)
      ? { schema: 0, deploymentId: null, claim: null } : await readCloudflareMaintenance(options);
  } catch (cause) {
    if (cause instanceof CloudflareAuthenticationError) throw cause;
    if (action === 'update' && isD1Overload(cause)) {
      throw new Error(`Schema update refused because D1 database ${options.databaseName} was overloaded (code 7429) before the update started; nothing was changed. Wait a few minutes for its load to settle, then run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause });
    }
    throw new Error(`Cloudflare ${action} refused because the database could not be read. Run ${CLOUDFLARE_STATUS_COMMAND}.`, { cause });
  }
}

export async function requireClearCloudflareMaintenance(options: MaintenanceDatabase, action: 'create', record: DeploymentRecord): Promise<MaintenanceState> {
  const state = await observeCloudflareMaintenance(options, action);
  if (state.claim !== null) refuseCloudflareClaim(state, action, record);
  if (openCloudflareUpdate(record) !== undefined) throw new CloudflareMaintenanceRefused(`Cloudflare create refused because an update is pending on this machine. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  return state;
}

function liveRunnerLeases(start: number): string {
  if (start < LEASE_SCHEMA) return 'SELECT 1 WHERE 0';
  const owner = start < RUNNER_LEASE_SCHEMA
    ? "NULLIF(leased_by, '') IS NOT NULL"
    : "(NULLIF(leased_runner_id, '') IS NOT NULL OR NULLIF(leased_by, '') IS NOT NULL)";
  return `SELECT 1 FROM agent_runs WHERE status = '${runStatus.key.running}' AND ${owner} AND lease_expires_at > ${SQL_NOW_MS}`;
}

export function requireCloudflareUpdateDatabase(state: MaintenanceState, record: DeploymentRecord, receipt: CloudflareUpdateReceipt): void {
  if (state.deploymentId !== receipt.deploymentId || record.databaseId !== receipt.databaseId) {
    const next = state.claim?.owner === receipt.owner ? MANUAL_CLAIM_RECOVERY : `Run ${CLOUDFLARE_STATUS_COMMAND}.`;
    throw new CloudflareMaintenanceRefused(`The database at schema ${state.schema} does not match this machine's update receipt. ${next}`);
  }
}

export async function takeCloudflareClaim(options: MaintenanceDatabase, receipt: CloudflareUpdateReceipt, wait: {
  now?: () => number; sleep?: (ms: number) => Promise<void>; report?: (line: string) => void; notTaken?: () => void;
}): Promise<void> {
  const liveLeases = liveRunnerLeases(receipt.start);
  const insert = `INSERT INTO schema_meta (key,value)
SELECT '${MAINTENANCE_CLAIM_KEY}', json_object('owner', ${literal(receipt.owner)}, 'operation', 'update', 'claimed_at', ${SQL_NOW_MS})
WHERE ${META_CLAIM} IS NULL AND ${STAMP} = ${literal(String(receipt.start))}
AND ${DEPLOYMENT_ID} = ${literal(receipt.deploymentId)}
AND NOT EXISTS (${liveLeases}) AND NOT ${EXPORT_RESERVED}
RETURNING key,value`;
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = now() + CLAIM_WAIT_MS;
  const timeout = () => Math.max(1, Math.min(D1_STATEMENT_TIMEOUT_MS, deadline - now()));
  if (receipt.start >= OPERATOR_HOLD_SCHEMA) {
    try {
      await queryCloudflareDatabase({ ...options, sql: exportStartSql.releaseLapsedOperator, timeoutMs: timeout() });
    } catch (cause) {
      throw new Error(`D1 could not settle lapsed operator export reservations before taking the update claim. Run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause });
    }
  }
  let lastCount = 0;
  let verifiedEmpty = false;
  try {
    while (now() < deadline) {
      let failure: Error | undefined;
      let empty = false;
      verifiedEmpty = false;
      try {
        empty = z.array(z.unknown()).parse(await queryCloudflareDatabase({ ...options, sql: insert, timeoutMs: timeout() })).length === 0;
      } catch (cause) {
        failure = cloudflareGuardedError(cause, receipt.owner);
      }
      const state = await readCloudflareMaintenance(options, Math.max(CLAIM_CONFIRM_MIN_MS, timeout())).catch(() => {
        throw new Error(`D1 could not confirm the maintenance claim. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
      });
      if (state.deploymentId !== receipt.deploymentId || state.schema !== receipt.start) {
        if (state.claim?.owner === receipt.owner) {
          throw new CloudflareMaintenanceRefused(`D1 reports schema ${state.schema} after taking this update's claim. Expected schema ${receipt.start} and the same Deployment. ${MANUAL_CLAIM_RECOVERY}`);
        }
        throw new Error(`D1 changed to schema ${state.schema} or a different Deployment before taking the claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
      }
      if (state.claim?.owner === receipt.owner) return;
      if (state.claim !== null) refuseCloudflareClaim(state, 'update');
      verifiedEmpty = empty;
      if (failure !== undefined) throw new Error(`The claim request failed and D1 currently shows no claim. ${failure.message}. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
      if (now() >= deadline) break;
      const result = await queryCloudflareDatabase({ ...options,
        sql: `SELECT (SELECT COUNT(*) FROM (${liveLeases})) AS leases, reservation, attempt, reserved_at FROM (${exportStartSql.refusal})`,
        timeoutMs: timeout(),
      });
      const [blocker] = z.tuple([claimBlocker]).parse(result);
      if (blocker.reservation !== null) {
        const attempt = blocker.attempt ?? '';
        const holder = operatorExportHold(attempt) !== null ? 'an operator backup'
          : attempt.startsWith('producer:') ? 'the Deployment’s backup producer' : 'an unknown owner';
        const at = new Date(blocker.reserved_at ?? NaN);
        const since = Number.isFinite(at.getTime()) ? ` since ${at.toISOString()}` : '';
        throw new Error(`A backup export start is reserved by ${holder}${since}. After the reservation settles, run ${CLOUDFLARE_UPDATE_COMMAND}.`);
      }
      lastCount = blocker.leases;
      if (lastCount > 0) wait.report?.(`Waiting for ${lastCount} live runner leases to finish before taking the update claim.`);
      await sleep(Math.min(CLAIM_POLL_MS, Math.max(0, deadline - now())));
    }
    throw new Error(`The claim was not taken. D1 last reported ${lastCount} live runner leases. The uploaded candidate ${receipt.candidate} is inactive. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  } finally {
    if (verifiedEmpty) wait.notTaken?.();
  }
}

export async function releaseCloudflareClaim(options: MaintenanceDatabase, receipt: CloudflareUpdateReceipt, completion: {
  schema: number; next: string;
}): Promise<void> {
  try {
    await queryCloudflareDatabase({ ...options, timeoutMs: D1_STATEMENT_TIMEOUT_MS,
      sql: `DELETE FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}' AND ${ownedClaim(receipt.owner)}
AND ${STAMP} = ${literal(String(completion.schema))} AND ${DEPLOYMENT_ID} = ${literal(receipt.deploymentId)}
RETURNING key,value`,
    });
  } catch {
    // The read below settles an unacknowledged deletion.
  }
  const state = await readCloudflareMaintenance(options).catch(() => {
    throw new Error(`D1 could not confirm release of the maintenance claim. Run ${completion.next}.`);
  });
  if (state.deploymentId !== receipt.deploymentId) throw new Error(`The database changed during claim release. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  if (state.schema !== completion.schema) {
    throw new Error(`D1 moved from schema ${completion.schema} to ${state.schema} during claim release. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  }
  if (state.claim?.owner === receipt.owner) throw new Error(`D1 still holds this machine's maintenance claim. Run ${completion.next}.`);
  if (state.claim !== null) refuseCloudflareClaim(state, 'claim release');
}

export function cloudflareClaimAssertion(owner: string): string {
  return `SELECT CASE WHEN ${ownedClaim(owner)} THEN 1 ELSE ${abortSql(CLAIM_NO_LONGER_HELD)} END AS admitted`;
}

/** Keep the named SQLite refusal and the provider's retryable error code without exposing the claim token. */
export function cloudflareGuardedError(cause: unknown, owner: string): Error {
  const redact = (value: string) => value.replaceAll(owner, '[redacted]');
  if (cause instanceof CommandFailed) {
    const clean = new CommandFailed(cause.command, cause.args.map(redact), {
      ...cause.result, stdout: redact(cause.stdout), stderr: redact(cause.stderr),
    });
    if (refused(clean, CLAIM_NO_LONGER_HELD)) return new CloudflareClaimLost();
    if (cause instanceof CloudflareAuthenticationError && !cause.message.includes(owner)) return cause;
    return clean;
  }
  if (cause instanceof Error) return cause.message.includes(owner) ? new Error(redact(cause.message)) : cause;
  return new Error(redact(String(cause)));
}
