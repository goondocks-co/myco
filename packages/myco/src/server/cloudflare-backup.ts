import { FAILED_RESTORE_UPLOAD_SQL } from '@myco-server-worker/db/recovery/restore-jobs.js';
import type { CommandRunner } from './runner.js';
import fs from 'node:fs';
import { HOSTED_BACKUP_CONTINUE_NOTICE, HOSTED_BACKUP_PAUSE_NOTICE } from '@goondocks/myco-shared/backup-words';
import { D1ExportStartBudget, D1ExportUnsettled, exportD1, exportRecordPath, exportResultPath, queryD1, queryD1Answer, releaseD1Export, releaseKeptD1Export, settleD1Export, type D1ExportContext, type D1ExportOptions } from './cloudflare-d1-export.js';
import path from 'node:path';
import { z } from 'zod';
import {
  assertWranglerReady, deploymentRecordPath, cloudflareBlobReader, D1_STATEMENT_TIMEOUT_MS, ensureCommandDir, operatorLogin, queryCloudflareDatabase, runCloudflareStatement, CloudflareObjectMissing,
  missingDeploymentRecordMessage, readDeploymentRecord, type CloudflareOptions, type CloudflareFetch, type DeploymentRecord, type OperatorObjectTimeouts, type OperatorNetworkRetry,
} from './cloudflare.js';
import type { LifecycleOptions } from './cloudflare-lifecycle.js';
import { renderDeployConfig } from './deploy-config.js';
import { HOSTED_RECOVERY_CREDENTIAL_NAMES } from '@myco-server-worker/core/recovery-staging.js';
import { recoveryHoldOf, recoveryHoldSql } from '@myco-server-worker/db/recovery/holds.js';
import { exportStartReservation, exportStartSql, operatorExportStart, releaseClosedOperatorExportSql } from '@myco-server-worker/db/recovery/export-start.js';
import { recoveryConfigurationOf } from './cloudflare-resources.js';
import {
  CaptureRefusedBeforeSnapshot, createRecoveryBundle, MissingRecoverySourceObject, recoveryDatabaseHeld, type RecoveryHoldOwner, type RecoveryHoldReading, type RecoveryManifest, type RecoveryRetryPolicy,
} from './recovery-bundle.js';
import { assertRecoverableSchema, buildSnapshotDatabase, exportedTables } from './recovery-snapshot.js';
import { schemaObjects, SCHEMA_QUERY } from './recovery-schema.js';
import { backupStorageReadKey, type StorageKeyPrompt } from './storage-read-key.js';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';
import { withCloudflareOperation } from './cloudflare-operation.js';

/** What a backup records about a Deployment from its record: the recovery configuration it resolves to, and the version it runs. */
function recordedConfiguration(record: DeploymentRecord) {
  return { ...recoveryConfigurationOf(record), versionId: record.versionId, deployedAt: record.deployedAt };
}

/** The Deployment's own recovery producer is exporting the database this backup would export. */
export class ProducerExporting extends CaptureRefusedBeforeSnapshot {
  constructor(since: number) {
    super(`an automatic backup of this Deployment has been running since ${new Date(since).toISOString()}, `
      + 'and two exports never run at once; run this backup again once it ends (the dashboard\'s Operations page shows it)');
    this.name = 'ProducerExporting';
  }
}

/** The exporter's fsynced receipt is the local authority for asking about a previously sent start. */
function readOperatorExport(context: D1ExportContext) {
  const file = exportRecordPath(context.recordDir, context.databaseId);
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  return z.object({ holdToken: z.string().nullish(), bookmark: z.string().nullable(), downloaded: z.boolean().optional() }).parse(JSON.parse(raw));
}

const startReceiptSchema = z.object({ hold: z.string().uuid(), id: z.string().uuid(), settled: z.boolean() });
type OperatorStartReceipt = z.infer<typeof startReceiptSchema>;
const UNANSWERED_OPERATOR_START = 'This backup’s D1 export had no answer that says whether it started. Its reservation stays held. '
  + 'Once the export has ended, run myco server recovery-hold --target cloudflare --to <dir> --abandon to close this attempt.';

function operatorStartReceipt(recordDir: string, databaseId: string) {
  const file = `${exportRecordPath(recordDir, databaseId)}.reservation`;
  return {
    existing: () => fs.existsSync(file) ? startReceiptSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) : null,
    save: (receipt: OperatorStartReceipt) => atomicWriteFileSync(file, JSON.stringify(receipt), { mode: 0o600, durable: true }),
    clear: () => fs.rmSync(file, { force: true }),
  };
}

async function reserveOperatorExport(context: D1ExportContext, receipt: OperatorStartReceipt): Promise<void> {
  const attempt = operatorExportStart(receipt.hold, receipt.id);
  const { results } = await queryD1Answer(context, exportStartSql.reserve, [exportStartReservation(attempt, Date.now()), attempt, receipt.hold]);
  if (results.length > 0) return;
  const [state] = z.array(z.object({ maintenance: z.number() })).parse(await queryD1(context, exportStartSql.refusal));
  throw new CaptureRefusedBeforeSnapshot(state?.maintenance === 1
    ? 'A maintenance claim is held. No D1 export was started. Run the backup again after maintenance finishes.'
    : 'Another D1 export start is reserved or this backup’s recovery hold is closed. No D1 export was started.');
}

/**
 * The recovery hold a hosted backup takes on the Deployment it is copying.
 *
 * The hold statements come from `recoveryHoldSql` and use the operator's Wrangler D1 path inside
 * `D1_STATEMENT_TIMEOUT_MS`. Each is idempotent by token, so an answer the provider loses is settled by reading
 * the hold back. One read answers the hold and the Deployment holding it together, never an identity read apart. The
 * hold is the Deployment's own row and outlives this process: an interrupted backup resumes under it, an abandoned one
 * is released explicitly.
 */
function cloudflareRecoveryHold(provider: CloudflareOptions & { databaseName: string }, record: DeploymentRecord): RecoveryHoldOwner {
  const databaseId = record.databaseId;
  if (databaseId === undefined) throw new Error('recovery hold requires the recorded D1 database');
  const reservation = operatorStartReceipt(provider.configDir, databaseId);
  const reading = async (token: string): Promise<RecoveryHoldReading> => {
    const rows = z.array(z.object({
      holder: z.string().nullable(), acquired_at: z.number().nullable(), released_at: z.number().nullable(),
      release_reason: z.string().nullable(), deployment_id: z.string().nullable(), schema_version: z.string().nullable(),
    })).parse(await queryCloudflareDatabase({ ...provider, sql: recoveryHoldSql.reading(token), timeoutMs: D1_STATEMENT_TIMEOUT_MS }));
    const { hold, source } = recoveryHoldOf(token, rows[0] ?? null);
    if (hold?.holder === 'operator' && hold.releasedAt !== null) {
      if (reservation.existing()?.hold === token) await withCloudflareOperation(provider.mycoHome, async () => {
        const receipt = reservation.existing();
        if (receipt?.hold !== token) return;
        reservation.save({ ...receipt, settled: true });
        await runCloudflareStatement({ ...provider, sql: releaseClosedOperatorExportSql(token, receipt.id), timeoutMs: D1_STATEMENT_TIMEOUT_MS });
        reservation.clear();
      });
      releaseKeptD1Export(provider.configDir, databaseId, token);
    }
    return {
      state: hold === null ? 'absent' : hold.holder !== 'operator' ? 'other-holder' : hold.releasedAt === null ? 'open' : 'released',
      source,
    };
  };
  return {
    locator: `${record.accountId}/${record.databaseId}`,
    acquire: async (token) => {
      new D1ExportStartBudget({ accountId: record.accountId, databaseId, recordDir: provider.configDir, holdToken: token });
      await runCloudflareStatement({ ...provider, sql: recoveryHoldSql.acquire(token, Date.now(), 'operator'), timeoutMs: D1_STATEMENT_TIMEOUT_MS });
      return reading(token);
    },
    inspect: reading,
    open: async () => {
      const rows = z.array(z.object({ token: z.string(), acquired_at: z.number() }))
        .parse(await queryCloudflareDatabase({ ...provider, sql: recoveryHoldSql.open('operator'), timeoutMs: D1_STATEMENT_TIMEOUT_MS }));
      return rows.length === 0 ? null : { token: rows[0]!.token, acquiredAt: rows[0]!.acquired_at };
    },
    release: (token, reason) => withCloudflareOperation(provider.mycoHome, async () => {
      await runCloudflareStatement({ ...provider, sql: recoveryHoldSql.releaseOperator(token, Date.now(), reason), timeoutMs: D1_STATEMENT_TIMEOUT_MS });
      return reading(token);
    }),
  };
}

/**
 * The recovery hold owner of the recorded hosted Deployment, for the commands that inspect or give up a hold without
 * capturing anything.
 */
export function cloudflareRecoveryHoldOf(options: LifecycleOptions & { fetch?: CloudflareFetch }): RecoveryHoldOwner {
  const record = readDeploymentRecord(options.mycoHome);
  if (record === null) throw new Error(missingDeploymentRecordMessage(options.mycoHome));
  if (record.accountId !== options.accountId) throw new Error('this account does not match the Cloudflare Deployment record');
  const configDir = ensureCommandDir(options.mycoHome);
  const config = renderDeployConfig(record, deploymentRecordPath(options.mycoHome));
  const configFile = path.join(configDir, 'wrangler.recovery-hold.toml');
  fs.writeFileSync(configFile, config, { mode: 0o600 });
  const databaseName = z.object({ d1_databases: z.array(z.object({ binding: z.string(), database_id: z.string() })) })
    .parse(Bun.TOML.parse(config)).d1_databases.filter((binding) => binding.database_id === record.databaseId)[0]?.binding;
  if (databaseName === undefined) throw new Error('recovery configuration must bind exactly the recorded D1 database');
  const ready = () => assertWranglerReady({ runner: options.runner, cwd: configDir, mycoHome: options.mycoHome, report: options.report });
  let selected: ReturnType<typeof ready> | undefined;
  const runner: CommandRunner = { async run(command, args, runOptions) {
    selected ??= ready();
    return (await selected).run(command, args, runOptions);
  } };
  return cloudflareRecoveryHold({ ...options, runner, configDir, configFile, databaseName }, record);
}

/** Capture provider SQL and all registered R2 bytes without changing the serving Deployment. */
export async function backupCloudflareDeployment(
  options: LifecycleOptions & {
    destination: string; fetch?: CloudflareFetch; timeouts?: OperatorObjectTimeouts; retry?: RecoveryRetryPolicy;
    networkRetry?: OperatorNetworkRetry;
    storageKeyPrompt?: StorageKeyPrompt;
    /** The export's clock, pause and bound overrides. */
    d1Export?: Pick<D1ExportOptions, 'now' | 'sleep' | 'boundMs' | 'marginMs' | 'pollMs'>;
  },
): Promise<RecoveryManifest> {
  const record = readDeploymentRecord(options.mycoHome);
  if (record === null) throw new Error(missingDeploymentRecordMessage(options.mycoHome));
  if (record.accountId !== options.accountId) throw new Error('backup account does not match the Cloudflare Deployment record');
  const storageKey = await backupStorageReadKey(record, options);
  options.report?.(recoveryDatabaseHeld(options.destination) ? HOSTED_BACKUP_CONTINUE_NOTICE : HOSTED_BACKUP_PAUSE_NOTICE);
  // One capture of the record names the export, renders its config and is what the artifact records.
  const config = renderDeployConfig(record, deploymentRecordPath(options.mycoHome));
  const recorded = recordedConfiguration(record);
  const bindings = z.object({ d1_databases: z.array(z.object({ binding: z.string(), database_id: z.string() })) })
    .parse(Bun.TOML.parse(config)).d1_databases.filter((binding) => binding.database_id === record.databaseId);
  if (bindings.length !== 1) throw new Error('recovery configuration must bind exactly the recorded D1 database');
  const databaseId = bindings[0]!.database_id;
  const databaseName = bindings[0]!.binding;
  const configDir = ensureCommandDir(options.mycoHome);
  options = { ...options, runner: await assertWranglerReady({ runner: options.runner, cwd: configDir, mycoHome: options.mycoHome, report: options.report }) };
  // One operator login serves the export and any REST object reads.
  const operator = operatorLogin({ ...options, configDir });
  const reader = cloudflareBlobReader({ ...options, configDir, bucketName: record.bucketName, login: operator }, storageKey);
  const source = { target: 'cloudflare' as const, locator: `${record.accountId}/${record.databaseId}/${record.bucketName}` };
  // The hold's statements run before any snapshot work directory exists, so its configuration is staged beside this
  // machine's own Cloudflare state, with the same rendered bindings the snapshot uses.
  const holdConfigFile = path.join(configDir, 'wrangler.recovery-hold.toml');
  fs.writeFileSync(holdConfigFile, config, { mode: 0o600 });
  const startBudget = new D1ExportStartBudget();
  const reservation = operatorStartReceipt(configDir, databaseId);
  const exportBase = { accountId: record.accountId, databaseId, output: exportResultPath(configDir, databaseId),
    recordDir: configDir, login: operator, fetch: options.fetch, report: options.report, startBudget, ...options.d1Export };
  // A bookmark already held here can be polled even while D1 cannot answer recovery-hold queries.
  if (!recoveryDatabaseHeld(options.destination)) await withCloudflareOperation(options.mycoHome, async () => {
    const recordedExport = readOperatorExport(exportBase);
    if (recordedExport?.bookmark != null && recordedExport.downloaded !== true) await settleD1Export(exportBase);
  });
  const hold = cloudflareRecoveryHold({ ...options, configDir, configFile: holdConfigFile, databaseName }, record);
  return createRecoveryBundle(options.destination, {
    source,
    progressNow: options.networkRetry?.now,
    readConcurrency: reader.readConcurrency,
    hold,
    snapshot: (file, _workDir, holdToken) => withCloudflareOperation(options.mycoHome, async () => {
      if (holdToken == null) throw new Error('A hosted backup needs an open recovery hold before starting an export.');
      // The export's SQL is kept beside its record rather than in the attempt's work directory: once it is downloaded,
      // an attempt after a failed step takes it again instead of exporting again (`releaseD1Export` gives it up).
      const exportContext = { ...exportBase, holdToken };
      // Every read here goes over the export's own API and login (`queryD1`), each retried inside its own bound.
      const read = (sql: string) => queryD1(exportContext, sql);
      // An export this machine left running pauses the schema read, so it is settled first.
      const prior = readOperatorExport(exportContext);
      let pending = reservation.existing();
      if (pending !== null && !pending.settled && prior?.holdToken === pending.hold && prior.bookmark === null && prior.downloaded !== true) {
        throw new Error(UNANSWERED_OPERATOR_START);
      }
      const release = async (receipt: OperatorStartReceipt) => {
        reservation.save({ ...receipt, settled: true });
        await queryD1Answer(exportContext, exportStartSql.release, [operatorExportStart(receipt.hold, receipt.id)]);
        reservation.clear();
      };
      const settled = await settleD1Export(exportContext);
      if (pending !== null && (pending.settled || prior !== null || pending.hold !== holdToken)) {
        await release(pending);
        pending = null;
      }
      // Read after this backup's own hold is open: a producer that opened its hold first is found here.
      const producing = z.array(z.object({ token: z.string(), acquired_at: z.number() })).parse(await read(recoveryHoldSql.open('producer')));
      if (producing.length > 0) throw new ProducerExporting(producing[0]!.acquired_at);
      const before = schemaObjects.parse(await read(SCHEMA_QUERY));
      const tables = exportedTables(before);
      if (tables.length === 0) throw new Error('D1 holds no ordinary tables to recover');
      assertRecoverableSchema(before);
      options.report?.('Exporting the database.');
      const schema = JSON.stringify(before);
      const start = settled?.schema === schema && settled.holdToken === holdToken ? null
        : pending ?? { hold: holdToken, id: crypto.randomUUID(), settled: false };
      if (start !== null) {
        reservation.save(start);
        await reserveOperatorExport(exportContext, start);
      }
      try {
        await exportD1({ ...exportContext, tables, schema, settled });
      } catch (error) {
        if (error instanceof D1ExportUnsettled) throw new Error(UNANSWERED_OPERATOR_START, { cause: error });
        // A failed start whose export receipt is gone either started nothing or received a terminal answer.
        if (start !== null && readOperatorExport(exportContext) === null) await release(start);
        throw error;
      }
      if (start !== null) await release(start);
      const after = schemaObjects.parse(await read(SCHEMA_QUERY));
      if (JSON.stringify(before) !== JSON.stringify(after)
        || JSON.stringify(record) !== JSON.stringify(readDeploymentRecord(options.mycoHome))) {
        throw new Error('Deployment schema or configuration changed during its snapshot; retry');
      }
      await buildSnapshotDatabase(file, exportBase.output, before);
      releaseD1Export(exportContext);
      return { configuration: { ...recorded }, credentialsRequired: [...HOSTED_RECOVERY_CREDENTIAL_NAMES] };
    }),
    blob: async (blob) => {
      try { return await reader(blob.source, blob); }
      catch (error) {
        if (error instanceof CloudflareObjectMissing) throw new MissingRecoverySourceObject(error.message, { cause: error });
        throw error;
      }
    },
    restoreFailed: async (key) => {
      const { results } = await queryD1Answer({ accountId: record.accountId, databaseId, login: operator, fetch: options.fetch, report: options.report,
        ...options.d1Export }, FAILED_RESTORE_UPLOAD_SQL, [key]);
      return z.array(z.object({ failed: z.literal(1) })).parse(results).length > 0;
    },
  }, options.report, options.retry);
}
