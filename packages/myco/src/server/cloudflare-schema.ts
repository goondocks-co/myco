import path from 'node:path';
import {
  THIN_LEARNING_REMOVAL_VERSION, THIN_LEARNING_PAUSE_VERSION, thinLearningUpgradeAdmission, budgetMigration, budgetCompletionMessage,
  claimedSql, migrationFileAfter,
} from '@goondocks/myco-server/hosted';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { cloudflareSchemaVersion, currentTimeTravelBookmark, runCloudflareCommand, queryCloudflareDatabase, queryCloudflareDatabaseBatch, runCloudflareStatement, D1_STATEMENT_TIMEOUT_MS, type CloudflareOptions, type DeploymentRecord } from './cloudflare.js';
import { CommandFailed } from './runner.js';
import { transientReadFailure } from './object-read.js';
import { cloudflareOperation } from './cloudflare-operation.js';
import { applyMigrationsPaced, isD1Overload, SchemaUpdateStopped, workerSchemaEvidence, type OverloadRetry, type PacedApply, type StopEvidence } from './cloudflare-migration-pacing.js';
import { CloudflareClaimLost, cloudflareGuardedError, type MaintenanceDatabase } from './cloudflare-maintenance.js';
import { CLOUDFLARE_ROLLBACK_COMMAND, CLOUDFLARE_UPDATE_COMMAND, saveCloudflareUpdate, type CloudflareUpdateReceipt } from './cloudflare-update-receipt.js';

class MigrationRefused extends Error {}

function permanentRefusal(error: unknown): error is CommandFailed {
  return error instanceof CommandFailed && !transientReadFailure(error);
}

export function migrationRefused(error: unknown, receipt: CloudflareUpdateReceipt) {
  if (receipt.activationSent) return false;
  if (!receipt.migrationSent) return error instanceof MigrationRefused;
  if (receipt.stage !== 'migrating' || receipt.reached !== receipt.start) return false;
  return error instanceof MigrationRefused || (error instanceof SchemaUpdateStopped &&
    error.stop.reason === 'migration_over_limit' && error.stop.reached === receipt.start);
}

interface SchemaOptions extends CloudflareOptions {
  mycoHome?: string;
  record: DeploymentRecord;
  /** The operation's durable record writer; a failure refuses all migration work. */
  persist: (record: DeploymentRecord) => void | Promise<void>;
  /** A database created by this operation, verified empty before its first migration. */
  freshDatabase?: boolean;
  /** The stamp read with the claim before staging an existing Deployment. */
  checkedSchema?: number;
  receipt?: CloudflareUpdateReceipt;
  report?: (line: string) => void;
  observe?: (event: { phase: 'observed' | 'applying' | 'applied' | 'failed' | 'unconfirmed'; before: number; after: number; reached?: number }) => void;
  /** Resource preparation and recovery-ledger writes run only after admission. */
  prepare?: (record: DeploymentRecord) => Promise<DeploymentRecord>;
  /** How an overloaded D1 is waited out between migration attempts. */
  overloadRetry?: OverloadRetry;
}

export async function admitCloudflareUpgrade(database: MaintenanceDatabase, from: number, report?: (line: string) => void): Promise<void> {
  const admission = thinLearningUpgradeAdmission(from, SERVER_SCHEMA_VERSION, line => report?.(line));
  let admitted = admission.next();
  while (!admitted.done) admitted = admission.next(await queryCloudflareDatabase({ ...database, sql: admitted.value, timeoutMs: D1_STATEMENT_TIMEOUT_MS }) as Record<string, unknown>[]);
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
export function cloudflareRestoreCommand(options: CloudflareOptions, record: DeploymentRecord, bookmark: string): string {
  const config = options.configFile === undefined ? '' : ` -c ${quote(path.join(options.configDir, options.configFile))}`;
  return `CLOUDFLARE_ACCOUNT_ID=${quote(record.accountId)} npx --no-install wrangler d1 time-travel restore ${quote(record.databaseName)} --bookmark=${bookmark}${config}`;
}

/** Admit and apply every hosted migration under the operator lease. */
export const applyCloudflareSchema = cloudflareOperation(async (options: SchemaOptions): Promise<DeploymentRecord> => {
  let record = options.record;
  if (options.accountId !== record.accountId) throw new Error('schema update refused: selected account does not match the deployment record');
  const database = { ...options, databaseName: record.databaseName };
  let before: number;
  try {
    before = options.checkedSchema ?? await cloudflareSchemaVersion(database);
  } catch (error) {
    if (!isD1Overload(error)) throw error;
    throw new Error(`schema update refused: D1 database ${record.databaseName} is overloaded (code 7429) before the update started; nothing was changed. Wait a few minutes for its load to settle, then run: myco server update --target cloudflare`, { cause: error });
  }
  options.observe?.({ phase: 'observed', before, after: SERVER_SCHEMA_VERSION });
  if (before > SERVER_SCHEMA_VERSION) throw new Error(`schema update refused: D1 schema ${before} is newer than this binary's ${SERVER_SCHEMA_VERSION}`);
  if (options.freshDatabase && before !== 0) throw new Error('fresh D1 provisioning refused: the destination is not empty');
  const admitUpgrade = (from: number) => admitCloudflareUpgrade(database, from, options.report);
  await admitUpgrade(before);
  let receipt = options.receipt;
  const guardedOwner = receipt?.owner;
  const restoreCommand = (bookmark: string) => cloudflareRestoreCommand(options, record, bookmark);
  const checkpoint = async (next: CloudflareUpdateReceipt) => {
    receipt = next;
    record = saveCloudflareUpdate(record, next);
    await options.persist(record);
  };
  if (before < SERVER_SCHEMA_VERSION) {
    if (!options.freshDatabase && receipt?.point === undefined) {
      let bookmark: string;
      try {
        bookmark = await currentTimeTravelBookmark(database);
      } catch (error) {
        const Refusal = receipt?.requestId && permanentRefusal(error) ? MigrationRefused : Error;
        throw new Refusal(`schema advance ${before} -> ${SERVER_SCHEMA_VERSION} refused: a current D1 Time Travel bookmark is required: ${error instanceof Error ? error.message : String(error)}. Run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause: error });
      }
      const point = { bookmark, schemaBefore: receipt?.start ?? before, schemaAfter: SERVER_SCHEMA_VERSION,
        recordedAt: new Date().toISOString(), workerVersionBefore: receipt?.predecessor ?? record.versionId };
      record = { ...record, schemaUpdates: [...(record.schemaUpdates ?? []), point] };
      if (receipt !== undefined) {
        receipt = { ...receipt, point, stage: 'bookmarked' };
        record = saveCloudflareUpdate(record, receipt);
      }
    }
    try {
      await options.persist(record);
    } catch (error) {
      throw new Error(`schema advance refused: could not durably record the D1 recovery point. Run ${CLOUDFLARE_UPDATE_COMMAND}.`, { cause: error });
    }
    if (!options.freshDatabase) {
      const point = receipt?.point ?? record.schemaUpdates!.at(-1)!;
      const { bookmark } = point;
      options.report?.(`D1 Time Travel bookmark recorded for schema ${point.schemaBefore} -> ${SERVER_SCHEMA_VERSION}: ${bookmark} (recorded at ${point.recordedAt})`);
      options.report?.(`Database rollback: ${restoreCommand(bookmark)}`);
      options.report?.('Confirm the restore prompt with y; it cancels in-flight queries and prints an undo bookmark.');
      options.report?.(guardedOwner !== undefined ? `After restoring the database, run ${CLOUDFLARE_ROLLBACK_COMMAND}.` : record.versionId === null
        ? 'Roll back the Worker too if its code depends on the new schema; run `myco doctor` to find the selected tool and use its deployments list command to find the prior version.'
        : `Roll back the Worker too if its code depends on the new schema: myco server rollback --target cloudflare --account-id=${quote(record.accountId)} --version=${quote(record.versionId)}`);
    }
  }
  record = await options.prepare?.(record) ?? record;
  if (before < SERVER_SCHEMA_VERSION) {
    options.observe?.({ phase: 'applying', before, after: SERVER_SCHEMA_VERSION });
    const settleReached = async (reached: number) => {
      options.observe?.({ phase: reached === before ? 'failed' : 'unconfirmed', before, after: SERVER_SCHEMA_VERSION, reached });
      if (receipt !== undefined) await checkpoint({ ...receipt, reached });
      if (before < THIN_LEARNING_REMOVAL_VERSION && reached >= THIN_LEARNING_PAUSE_VERSION) {
        await admitUpgrade(reached);
      }
    };
    const served = workerSchemaEvidence(record);
    const recorded = options.freshDatabase ? undefined : receipt?.point ?? record.schemaUpdates?.at(-1);
    const evidence: StopEvidence = {
      ...(served === undefined ? {} : { workerSchema: served.schema, compatible: {
        bookmark: served.bookmark.bookmark, schema: served.bookmark.schemaBefore, recordedAt: served.bookmark.recordedAt, command: restoreCommand(served.bookmark.bookmark) } }),
      ...(recorded === undefined ? {} : { current: {
        bookmark: recorded.bookmark, schema: recorded.schemaBefore, recordedAt: recorded.recordedAt, command: restoreCommand(recorded.bookmark) } }),
    };
    let paced: PacedApply;
    try {
      paced = await applyMigrationsPaced({
        databaseName: record.databaseName, before, target: SERVER_SCHEMA_VERSION,
        apply: async (timeoutMs) => {
          if (receipt !== undefined && receipt.stage !== 'migrating') {
            await checkpoint({ ...receipt, migrationSent: true, stage: 'migrating' });
          }
          try {
            return await runCloudflareCommand(options, ['d1', 'migrations', 'apply', record.databaseName, '--remote'], timeoutMs);
          } catch (cause) {
            throw guardedOwner === undefined ? cause : cloudflareGuardedError(cause, guardedOwner);
          }
        },
        liveSchema: () => cloudflareSchemaVersion(database),
        fileAfter: migrationFileAfter,
        evidence,
        ...(options.report === undefined ? {} : { report: options.report }),
        ...(options.overloadRetry === undefined ? {} : { retry: options.overloadRetry }),
      });
    } catch (error) {
      if (error instanceof SchemaUpdateStopped && error.stop.reached !== null) await settleReached(error.stop.reached);
      throw error;
    }
    if (paced.kind === 'failed') {
      const error = paced.error;
      if (error instanceof CloudflareClaimLost) throw error;
      let reached: number;
      try {
        reached = await cloudflareSchemaVersion(database);
      } catch (probeError) {
        options.report?.(`Live schema confirmation failed: ${probeError instanceof Error ? probeError.message : String(probeError)}`);
        throw error;
      }
      if (reached !== SERVER_SCHEMA_VERSION) {
        await settleReached(reached);
        if (receipt?.requestId && reached === receipt.start && permanentRefusal(error)) {
          throw new MigrationRefused(error.message, { cause: error });
        }
        throw error;
      }
      const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
      options.report?.(`D1 migration apply reported ${detail}; live schema confirmed ${reached} (target ${SERVER_SCHEMA_VERSION}); continuing to the Worker.`);
    } else if (paced.confirmed !== undefined) {
      options.report?.(`D1 migration apply reported ${paced.confirmed.detail}; live schema confirmed ${paced.confirmed.reached} (target ${SERVER_SCHEMA_VERSION}); continuing to the Worker.`);
    }
    options.observe?.({ phase: 'applied', before, after: SERVER_SCHEMA_VERSION });
    if (!options.freshDatabase && receipt === undefined) {
      record = { ...record, schemaUpdates: record.schemaUpdates!.map((entry, index, entries) =>
        index === entries.length - 1 ? { ...entry, appliedAt: new Date().toISOString() } : entry) };
      await options.persist(record);
    }
  }
  if (receipt !== undefined) {
    const reached = await cloudflareSchemaVersion(database);
    if (reached !== SERVER_SCHEMA_VERSION) throw new Error(`D1 is at schema ${reached}. Run myco server update --target cloudflare.`);
    if (receipt.point !== undefined && receipt.point.appliedAt === undefined) {
      const point = { ...receipt.point, appliedAt: new Date().toISOString() };
      record = { ...record, schemaUpdates: record.schemaUpdates?.map(entry =>
        entry.bookmark === point.bookmark && entry.recordedAt === point.recordedAt ? point : entry) ?? [point] };
      receipt = { ...receipt, point };
    }
    await checkpoint({ ...receipt, reached, stage: 'schema-ready' });
  }
  const completion = budgetMigration(Date.now());
  let next = completion.next();
  while (!next.done) {
    const step = next.value;
    const request = { ...database, sql: step.sql, timeoutMs: D1_STATEMENT_TIMEOUT_MS };
    let rows:Record<string,unknown>[];
    try {
      if (step.read) rows = await queryCloudflareDatabase(request) as Record<string, unknown>[];
      else {
        if (guardedOwner === undefined) await runCloudflareStatement(request);
        else await queryCloudflareDatabaseBatch({ ...request, sql: claimedSql(guardedOwner, step.sql) }, 2);
        rows = [];
      }
    } catch (cause) {
      const error = guardedOwner === undefined ? cause : cloudflareGuardedError(cause, guardedOwner);
      if (error instanceof CloudflareClaimLost) throw error;
      next = completion.throw(error);
      continue;
    }
    next = completion.next(rows);
  }
  const message=budgetCompletionMessage(next.value);
  if(message!==null)options.report?.(message);
  return record;
});
