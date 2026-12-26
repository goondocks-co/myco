import { z } from 'zod';
import { runningJobs, stoppedJobsWords } from '@goondocks/myco-shared/server-update';
import {
  JOBS_HELD_UNDER_CLAIM_SQL, MAINTENANCE_STATE_SQL, PLACEMENT_OPERATION, UNPLACED_SQL, claimBlockersSql, claimLost, exportReservedBy, maintenanceClaimOf, releaseClaimSql, settleLapsedExportsSql, takeClaimSql,
  stopJobsUnderClaimSql, takeClaimStoppingJobsSql,
} from '@goondocks/myco-server/hosted';
import {
  CloudflareAuthenticationError, cloudflareDatabaseHasTables, D1_STATEMENT_TIMEOUT_MS,
  queryCloudflareDatabase, queryCloudflareDatabaseBatch, readCloudflareDatabase, runCloudflareCommand, wranglerJson,
  type CloudflareOptions, type DeploymentRecord,
} from './cloudflare.js';
import { CommandFailed } from './runner.js';
import { isD1Overload } from './cloudflare-migration-pacing.js';
import { cloudflareClaimExit, closedCloudflareUpdate, expectedTraffic, CLOUDFLARE_UPDATE_COMMAND, CLOUDFLARE_ROLLBACK_COMMAND,
  MANUAL_CLAIM_RECOVERY, openCloudflareUpdate, type CloudflareUpdateReceipt } from './cloudflare-update-receipt.js';

export const CLOUDFLARE_STATUS_COMMAND = 'myco server status --target cloudflare';
/** How long an automatic update lets the jobs that are running finish before it stops them. */
const JOBS_FINISH_MS = 180_000;
/** How long taking the claim may go on once nothing is left to wait for. */
const CLAIM_TAKE_MS = 60_000;
export const CLAIM_WAIT_MS = JOBS_FINISH_MS + CLAIM_TAKE_MS;
const CLAIM_POLL_MS = 3_000;
const CLAIM_CONFIRM_MIN_MS = 5_000;
const EXPORT_HOLDER = { operator: 'an operator backup', producer: 'the Deployment’s backup producer', unknown: 'an unknown owner' };

export type MaintenanceDatabase = CloudflareOptions & { databaseName: string };
const maintenanceRow = z.object({
  value: z.string().regex(/^[1-9][0-9]*$/).transform(Number).pipe(z.number().int().safe()),
  claim: z.string().nullable(),
  deploymentId: z.string().min(1).nullish(),
});
const unplacedRow = z.tuple([z.object({ unplaced: z.number() })]);
const heldJobs = z.tuple([z.object({ held: z.number().int().nonnegative() })]);
const claimBlocker = z.object({
  leases: z.number().int().nonnegative(),
  reservation: z.string().nullable(),
  attempt: z.string().nullable(),
  reserved_at: z.number().nullable(),
});

export interface MaintenanceState {
  schema: number;
  deploymentId: string | null;
  claim: { owner: string; operation: string; since: string; stopped?: number } | null;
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
    rows = await readCloudflareDatabase({
      ...options,
      sql: MAINTENANCE_STATE_SQL,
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
  const claim = maintenanceClaimOf(row.claim);
  if (claim === null) throw new Error('D1 has an unreadable maintenance claim');
  return { ...state, claim: { owner: claim.owner, operation: claim.operation, since: new Date(claim.claimed_at).toISOString(), stopped: claim.stopped } };
}

/** Whether a database at this build's schema holds people an update has still to place in projects. */
export async function peopleUnplaced(options: MaintenanceDatabase): Promise<boolean> {
  const [row] = unplacedRow.parse(await readCloudflareDatabase({ ...options, sql: UNPLACED_SQL, timeoutMs: D1_STATEMENT_TIMEOUT_MS }));
  return row.unplaced === 1;
}

export function claimStampDisagrees(receipt: CloudflareUpdateReceipt, schema: number): boolean {
  return schema < receipt.start || schema > receipt.target
    || (!closedCloudflareUpdate(receipt) && !receipt.migrationSent && schema !== receipt.start)
    || (['schema-ready', 'placed', 'activating', 'serving'].includes(receipt.stage) && schema !== receipt.target);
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
    || (traffic.versionId !== local.candidate && (closedCloudflareUpdate(local) || local.stage === 'serving' || !expectedTraffic(local, traffic.versionId))))) {
    return `${owned} Cloudflare reports ${traffic.description}. ${MANUAL_CLAIM_RECOVERY}`;
  }
  if (local.requestId && local.stage === 'migrating' && state.schema > local.start) {
    return `${owned} Run ${CLOUDFLARE_UPDATE_COMMAND} to resume or install a published fix.`;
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

/**
 * The state a create, update or rollback begins from. A claim taken to place people before any Worker served is no
 * other operation's: the create or update that finds it goes on under it.
 */
export async function observeCloudflareMaintenance(
  options: MaintenanceDatabase, action: 'create' | 'update' | 'rollback',
): Promise<MaintenanceState> {
  try {
    if (action === 'rollback') return await readCloudflareMaintenance(options);
    if (!await cloudflareDatabaseHasTables(options)) return { schema: 0, deploymentId: null, claim: null };
    const state = await readCloudflareMaintenance(options);
    return state.claim?.operation === PLACEMENT_OPERATION ? { ...state, claim: null } : state;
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

export function requireCloudflareUpdateDatabase(state: MaintenanceState, record: DeploymentRecord, receipt: CloudflareUpdateReceipt): void {
  if (state.deploymentId !== receipt.deploymentId || record.databaseId !== receipt.databaseId) {
    const next = state.claim?.owner === receipt.owner ? MANUAL_CLAIM_RECOVERY : `Run ${CLOUDFLARE_STATUS_COMMAND}.`;
    throw new CloudflareMaintenanceRefused(`The database at schema ${state.schema} does not match this machine's update receipt. ${next}`);
  }
}

interface ClaimWait {
  now?: () => number; sleep?: (ms: number) => Promise<void>; report?: (line: string) => void;
  /** This update holds no claim and may be started again. */
  notTaken?: () => void;
}

/**
 * Confirms that the jobs `claim` was to stop are stopped. The provider does not say that a request which failed part way
 * left nothing behind, so the jobs are read, whatever the stop answered. While one is still held, or the stop was not
 * `answered` in full, it is sent again until `deadline`. Where the jobs cannot be stopped the claim is released and the
 * update ends.
 */
export async function settleStoppedJobs(options: MaintenanceDatabase, receipt: CloudflareUpdateReceipt,
  claim: NonNullable<MaintenanceState['claim']>, wait: ClaimWait, { answered = false, deadline = (wait.now ?? Date.now)() + CLAIM_TAKE_MS } = {}): Promise<void> {
  if (!claim.stopped) return;
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => Bun.sleep(ms));
  const stop = stopJobsUnderClaimSql(receipt.owner);
  let complete = answered;
  let held: number;
  for (let sent = 0; ; sent++) {
    [{ held }] = heldJobs.parse(await readCloudflareDatabase({ ...options, sql: JOBS_HELD_UNDER_CLAIM_SQL, timeoutMs: D1_STATEMENT_TIMEOUT_MS }).catch(cause => {
      throw new Error(`The update could not read whether the running jobs were stopped, so the server still holds writes for it. Run ${CLOUDFLARE_UPDATE_COMMAND} to continue.`, { cause });
    }));
    if ((held === 0 && complete) || (sent > 0 && now() >= deadline)) break;
    if (sent > 0) await sleep(CLAIM_POLL_MS);
    complete = await queryCloudflareDatabaseBatch({ ...options, sql: stop.join(';\n'), timeoutMs: D1_STATEMENT_TIMEOUT_MS }, stop.length).then(() => true, () => false);
  }
  if (held === 0) { wait.report?.(stoppedJobsWords(claim.stopped)); return; }
  await releaseCloudflareClaim(options, receipt, { schema: receipt.start, next: CLOUDFLARE_UPDATE_COMMAND });
  wait.notTaken?.();
  throw new Error(`The update did not start. It could not stop ${runningJobs(held)}, so the server takes writes again and the work goes on. Run ${CLOUDFLARE_UPDATE_COMMAND} to try again.`);
}

/**
 * Takes the update's claim from whatever runs. An update a person asked for stops the running jobs at once. An
 * automatic one gives them `JOBS_FINISH_MS` to finish and then stops them. A schema from before jobs could be stopped is
 * waited out by both.
 */
export async function takeCloudflareClaim(options: MaintenanceDatabase, receipt: CloudflareUpdateReceipt, wait: ClaimWait & { automatic?: boolean }): Promise<void> {
  const request = { owner: receipt.owner, fromSchema: receipt.start, deploymentId: receipt.deploymentId };
  const waiting = [takeClaimSql(request)];
  const stopping = takeClaimStoppingJobsSql(request);
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => Bun.sleep(ms));
  const finishBy = now() + JOBS_FINISH_MS;
  const deadline = stopping === null ? finishBy : finishBy + CLAIM_TAKE_MS;
  const stopsNow = () => stopping !== null && (!wait.automatic || now() >= finishBy);
  const timeout = () => Math.max(1, Math.min(D1_STATEMENT_TIMEOUT_MS, deadline - now()));
  const settleLapsed = settleLapsedExportsSql(receipt.start);
  if (settleLapsed !== null) {
    try {
      await queryCloudflareDatabase({ ...options, sql: settleLapsed, timeoutMs: timeout() });
    } catch (cause) {
      throw new Error(`D1 could not settle lapsed operator export reservations before taking the update claim. Run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause });
    }
  }
  let lastCount = 0;
  let verifiedEmpty = false;
  let retriedClear = false;
  try {
    while (now() < deadline) {
      let failure: Error | undefined;
      let empty = false;
      verifiedEmpty = false;
      try {
        const statements = stopsNow() ? stopping! : waiting;
        const [taken] = await queryCloudflareDatabaseBatch({ ...options, sql: statements.join(';\n'), timeoutMs: timeout() }, statements.length);
        empty = taken!.length === 0;
      } catch (cause) {
        failure = cloudflareGuardedError(cause, receipt.owner);
      }
      const state = await readCloudflareMaintenance(options, Math.max(CLAIM_CONFIRM_MIN_MS, timeout())).catch(cause => {
        throw new Error(`D1 could not confirm the maintenance claim. Run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause });
      });
      if (state.deploymentId !== receipt.deploymentId || state.schema !== receipt.start) {
        if (state.claim?.owner === receipt.owner) {
          throw new CloudflareMaintenanceRefused(`D1 reports schema ${state.schema} after taking this update's claim. Expected schema ${receipt.start} and the same Deployment. ${MANUAL_CLAIM_RECOVERY}`);
        }
        throw new Error(`D1 changed to schema ${state.schema} or a different Deployment before taking the claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
      }
      if (state.claim?.owner === receipt.owner) {
        return await settleStoppedJobs(options, receipt, state.claim, wait, { answered: failure === undefined, deadline });
      }
      if (state.claim !== null) refuseCloudflareClaim(state, 'update');
      verifiedEmpty = empty;
      if (failure !== undefined) throw new Error(`The claim request failed and D1 currently shows no claim. ${failure.message}. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
      if (now() >= deadline) break;
      const result = await readCloudflareDatabase({ ...options,
        sql: claimBlockersSql(receipt.start),
        timeoutMs: timeout(),
      });
      const [blocker] = z.tuple([claimBlocker]).parse(result);
      if (blocker.reservation !== null) {
        const holder = EXPORT_HOLDER[exportReservedBy(blocker.attempt ?? '')];
        const at = new Date(blocker.reserved_at ?? NaN);
        const since = Number.isFinite(at.getTime()) ? ` since ${at.toISOString()}` : '';
        throw new Error(`A backup export start is reserved by ${holder}${since}. After the reservation settles, run ${CLOUDFLARE_UPDATE_COMMAND}.`);
      }
      lastCount = blocker.leases;
      if (!lastCount && !retriedClear) {
        retriedClear = true;
        continue;
      }
      if (lastCount > 0 && !stopsNow()) wait.report?.(`Waiting for ${runningJobs(lastCount)} to finish before the update.${
        stopping === null ? '' : ' Any job still running after three minutes is stopped, and starts again by itself after the update.'}`);
      await sleep(Math.min(CLAIM_POLL_MS, Math.max(0, (stopsNow() ? deadline : finishBy) - now())));
    }
    throw new Error(`The update did not start. ${lastCount === 0 ? 'The server did not hold its writes for it'
      : `The server’s release cannot stop jobs for an update, and ${runningJobs(lastCount)} did not finish within three minutes`}. The uploaded version ${receipt.candidate} is not in use. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  } finally {
    if (verifiedEmpty) wait.notTaken?.();
  }
}

export async function releaseCloudflareClaim(options: MaintenanceDatabase, receipt: CloudflareUpdateReceipt, completion: {
  schema: number; next: string;
}): Promise<void> {
  try {
    await queryCloudflareDatabase({ ...options, timeoutMs: D1_STATEMENT_TIMEOUT_MS,
      sql: releaseClaimSql({ owner: receipt.owner, schema: completion.schema, deploymentId: receipt.deploymentId }),
    });
  } catch {
    // The read below settles an unacknowledged deletion.
  }
  const state = await readCloudflareMaintenance(options).catch(cause => {
    throw new Error(`D1 could not confirm release of the maintenance claim. Run ${completion.next}.`, { cause });
  });
  if (state.deploymentId !== receipt.deploymentId) throw new Error(`The database changed during claim release. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  if (state.schema !== completion.schema) {
    throw new Error(`D1 moved from schema ${completion.schema} to ${state.schema} during claim release. Run ${CLOUDFLARE_UPDATE_COMMAND}.`);
  }
  if (state.claim?.owner === receipt.owner) throw new Error(`D1 still holds this machine's maintenance claim. Run ${completion.next}.`);
  if (state.claim !== null) refuseCloudflareClaim(state, 'claim release');
}

/** Keep the named SQLite refusal and the provider's retryable error code without exposing the claim token. */
export function cloudflareGuardedError(cause: unknown, owner: string): Error {
  const redact = (value: string) => value.replaceAll(owner, '[redacted]');
  if (cause instanceof CommandFailed) {
    const clean = new CommandFailed(cause.command, cause.args.map(redact), {
      ...cause.result, stdout: redact(cause.stdout), stderr: redact(cause.stderr),
    });
    if (claimLost(clean)) return new CloudflareClaimLost();
    if (cause instanceof CloudflareAuthenticationError && !cause.message.includes(owner)) return cause;
    return clean;
  }
  if (cause instanceof Error) return cause.message.includes(owner) ? new Error(redact(cause.message)) : cause;
  return new Error(redact(String(cause)));
}
