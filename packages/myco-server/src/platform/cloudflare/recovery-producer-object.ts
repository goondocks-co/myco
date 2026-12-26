import { recoveryInventoryIdentity, type RecoveryOmission } from '../../core/recovery-objects.js';
import { importUploadUnfinished } from '../../db/recovery/restore-jobs.js';
import { readRecoveryForget } from '../../db/recovery/forget-commands.js';
import { readExportStartRefusal, releaseExportStart, releaseLapsedOperatorExportStart, reserveExportStart } from '../../db/recovery/export-start.js';
import { deploymentStore } from './deployment-store.js';
import { FENCED_WAKE_MS, wakeFenced } from '../../core/wake-fence.js';
import { SCHEDULED_BY } from '../../core/recovery-admission.js';
/**
 * The hosted recovery producer's checkpoint authority: one Durable Object holding every durable fact of one attempt
 * in its own SQLite storage, while the Deployment's database is unavailable to queries for as long as it exports.
 *
 * It holds no alarm. The Deployment's clock is the only alarm owner, and it calls `continue` before it reads
 * storage, so an attempt advances even while the source is paused and resumes after a reset. `continue` never opens
 * an attempt: admission reads the Deployment and belongs to the wake's ordinary jobs.
 *
 * Admission and continuation mutate one attempt, so both run one at a time through this object's own gate, and
 * overlapping continuations share the one step in flight rather than each starting an export of its own. An attempt
 * advances only once its schema and open manifest are staged; a failed publication retains its payload ownership.
 */
import { DurableObject } from 'cloudflare:workers';
import {
  ADVANCING_STAGES, ADVANCING_STAGES_SQL, continueAttempt, exportWait, failAttempt, forgettableAt, freshScan, PRODUCER_LIMITS, PRODUCER_STALL_MS, publishAttempt, reconcileUnconfirmed, settlementOf, stagedSqlKey,
  type AttemptCheckpoint, type AttemptObject, type AttemptPart, type AttemptStage, type AttemptState, type ContinuationReport, type ExportWait, type HoldSettlement,
  type ExportStartAdmission, type ProducerLimits, type RecoveryProducerStatus, type ScanProgress, type StagingPrunePolicy, type StagingPruneReport,
  type StagingPruneRequest, type TableDefinitions, type ForgetUnsettledOutcome,
} from '../../core/recovery-producer.js';
import { prunableStagings, type RetainedStaging } from '../../core/staging-retention.js';
import {
  STAGING_MANIFEST_FILE, STAGING_OBJECTS_DIRECTORY, STAGING_SCHEMA_FILE, STAGING_SQL_FILE, stagingPath,
} from '../../core/recovery-staging.js';

/**
 * The files every staging holds, in the order retention releases them, counted by the attempt's own cursor.
 *
 * The manifest goes first: a staging whose manifest has gone reads as nothing for an operator to recover from.
 */
const FIXED_STAGING_FILES = [STAGING_MANIFEST_FILE, STAGING_SQL_FILE, STAGING_SCHEMA_FILE] as const;
import { CHECKPOINT_STATEMENT_CHARS, newInventoryProgress, within, type SavedDigest } from '../../core/recovery-inventory.js';
import type { StatementScan } from '../../db/sql-statements.js';
import { serialGate } from '../../core/serial-gate.js';
import {
  admittedStarter, boundRecoveryConfiguration, cloudflareFailurePorts, cloudflareProducerPorts, R2_MINIMUM_PART_BYTES, recordedAdmission, STAGING_TARGET,
  type RecoveryAdmissionWire, type StagingBucket,
} from './recovery-export.js';
import type { CloudflareBindings } from './env.js';
import { classify, emit, failureTelemetry, WriteFencedError } from '../../telemetry.js';
import type { ErrorClass } from '../../core/adapters.js';

/** The one producer a Deployment keeps. */
export const PRODUCER_NAME = 'recovery';
const EXPORT_START_RECEIPT = 'export-start-receipt';

interface ExportStartReceipt {
  id: number;
  generation: number;
  owner: string;
  refusedAt?: number;
}

interface AttemptRow {
  id: number; stage: string; prefix: string; started_at: number; error: string | null; attempts: number;
  bookmark: string | null; polls: number; export_started_at: number | null; export_completed_at: number | null;
  export_requested_at: number | null; export_answered_at: number | null; export_absent_at: number | null;
  re_exports: number; sql_bytes: number | null; sql_etag: string | null; upload_id: string | null;
  download_offset: number; reconcile_offset: number; reconciled: number; locator: string; tables: string;
  schema_sha256: string; schema_bytes: number; captured: string; defined: string; scan: string; scan_bytes: string;
  inventory_started_at: number | null; inventory_parts: number; inventory_identity: string | null;
  inventory_bytes: number; inventory_scan: string;
  inventory_scan_bytes: string; inventory_digest: string | null; database_sha256: string | null;
  database_bytes: number | null; copy_started_at: number | null; completed_at: number | null; admission: string | null;
  hold_token: string | null; last_progress_at: number | null; in_flight: string | null;
  prune_started_at: number | null; prune_cursor: number; payload_pruned_at: number | null;
  staging_writes: number; staging_revision: number; staging_recheck_until: number | null;
}

interface ObjectRow {
  key: string; source: string | null; bytes: number; size_known: number; omission: RecoveryOmission['reason'] | null; sha256: string | null; staged_sha256: string | null; staged_bytes: number | null;
}

const objectOf = (row: ObjectRow): AttemptObject => ({
  // A row recorded before sources were recorded names an object stored under its key.
  key: row.key, source: row.source ?? row.key, bytes: row.size_known === 0 ? null : row.bytes, ...(row.omission === null ? {} : { omission: row.omission }), sha256: row.sha256, stagedSha256: row.staged_sha256, stagedBytes: row.staged_bytes,
});

const COLUMN: Record<keyof AttemptState, string> = {
  id: 'id', stage: 'stage', prefix: 'prefix', startedAt: 'started_at', error: 'error', attempts: 'attempts',
  bookmark: 'bookmark', polls: 'polls', exportStartedAt: 'export_started_at', exportCompletedAt: 'export_completed_at',
  exportRequestedAt: 'export_requested_at', exportAnsweredAt: 'export_answered_at', exportAbsentAt: 'export_absent_at',
  reExports: 're_exports', sqlBytes: 'sql_bytes', sqlEtag: 'sql_etag', uploadId: 'upload_id',
  downloadOffset: 'download_offset', reconcileOffset: 'reconcile_offset', reconciled: 'reconciled',
  tables: 'tables', captured: 'captured', defined: 'defined', scan: 'scan', scanBytes: 'scan_bytes',
  inventoryStartedAt: 'inventory_started_at', inventoryParts: 'inventory_parts', inventoryBytes: 'inventory_bytes',
  inventoryScan: 'inventory_scan', inventoryScanBytes: 'inventory_scan_bytes', inventoryDigest: 'inventory_digest',
  databaseSha256: 'database_sha256', databaseBytes: 'database_bytes', copyStartedAt: 'copy_started_at',
  completedAt: 'completed_at', admission: 'admission', inFlight: 'in_flight',
};

/**
 * Columns an existing attempts table gains, as one idempotent step. A Deployment whose object already holds attempts
 * keeps every row: a settled export-only attempt stays exactly as it rests.
 */
const ADDED_COLUMNS: readonly [string, string][] = [
  ['inventory_started_at', 'INTEGER'],
  ['inventory_parts', 'INTEGER NOT NULL DEFAULT 0'],
  ['inventory_identity', 'TEXT'],
  ['inventory_bytes', 'INTEGER NOT NULL DEFAULT 0'],
  ['inventory_scan', "TEXT NOT NULL DEFAULT ''"],
  ['inventory_scan_bytes', "TEXT NOT NULL DEFAULT ''"],
  ['inventory_digest', 'TEXT'],
  ['database_sha256', 'TEXT'],
  ['database_bytes', 'INTEGER'],
  ['copy_started_at', 'INTEGER'],
  ['completed_at', 'INTEGER'],
  ['admission', 'TEXT'],
  ['hold_token', 'TEXT'],
  ['last_progress_at', 'INTEGER'],
  ['in_flight', 'TEXT'],
  ['prune_started_at', 'INTEGER'],
  ['prune_cursor', 'INTEGER NOT NULL DEFAULT 0'],
  ['payload_pruned_at', 'INTEGER'],
  ['export_requested_at', 'INTEGER'],
  ['export_answered_at', 'INTEGER'],
  ['export_absent_at', 'INTEGER'],
  ['staging_writes', 'INTEGER NOT NULL DEFAULT 0'],
  ['staging_revision', 'INTEGER NOT NULL DEFAULT 0'],
  ['staging_recheck_until', 'INTEGER'],
];

/** Columns holding a list or a record are written as JSON text, so one update path serves every field. */
const JSON_COLUMNS = new Set<keyof AttemptState>([
  'tables', 'captured', 'defined', 'scan', 'inventoryScan', 'inventoryDigest', 'admission', 'inFlight',
]);

const stateOf = (row: AttemptRow): AttemptState => ({
  id: row.id, stage: row.stage as AttemptState['stage'], prefix: row.prefix, startedAt: row.started_at,
  error: row.error as AttemptState['error'], attempts: row.attempts, bookmark: row.bookmark, polls: row.polls,
  exportStartedAt: row.export_started_at, exportCompletedAt: row.export_completed_at, reExports: row.re_exports,
  exportRequestedAt: row.export_requested_at, exportAnsweredAt: row.export_answered_at, exportAbsentAt: row.export_absent_at,
  sqlBytes: row.sql_bytes, sqlEtag: row.sql_etag, uploadId: row.upload_id,
  downloadOffset: row.download_offset, reconcileOffset: row.reconcile_offset, reconciled: row.reconciled,
  tables: JSON.parse(row.tables) as string[], captured: JSON.parse(row.captured) as TableDefinitions,
  defined: JSON.parse(row.defined) as TableDefinitions, scan: JSON.parse(row.scan) as StatementScan,
  scanBytes: row.scan_bytes,
  inventoryStartedAt: row.inventory_started_at, inventoryParts: row.inventory_parts,
  inventoryBytes: row.inventory_bytes,
  // A row an earlier attempts table wrote carries no inventory scan of its own, and reads as one not yet started.
  inventoryScan: row.inventory_scan === '' ? newInventoryProgress().scan : JSON.parse(row.inventory_scan) as StatementScan,
  inventoryScanBytes: row.inventory_scan_bytes,
  inventoryDigest: row.inventory_digest === null ? null : JSON.parse(row.inventory_digest) as SavedDigest,
  databaseSha256: row.database_sha256, databaseBytes: row.database_bytes, copyStartedAt: row.copy_started_at,
  completedAt: row.completed_at,
  inFlight: row.in_flight === null ? null : JSON.parse(row.in_flight) as AttemptState['inFlight'],
  // An attempt admitted before admissions were recorded carries none.
  admission: row.admission === null ? null : JSON.parse(row.admission) as AttemptState['admission'],
});

/** Terminalization and payload cleanup ownership commit together for each interrupted preparation. */
function stopPreparations(sql: SqlStorage, now: number, attempt?: number): number[] {
  return (sql.exec(
    `UPDATE attempts SET stage = 'failed', error = 'internal', last_progress_at = ?, prune_started_at = ?
       WHERE stage = 'preparing'${attempt === undefined ? '' : ' AND id = ?'} RETURNING id`,
    now, now, ...(attempt === undefined ? [] : [attempt]),
  ).toArray() as unknown as { id: number }[]).map(row => row.id);
}

export class RecoveryProducer extends DurableObject<CloudflareBindings> {
  /** One mutation of this attempt at a time, and one continuation shared by the wakes that overlap it. */
  private readonly gate = serialGate();

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, stage TEXT NOT NULL, prefix TEXT NOT NULL, locator TEXT NOT NULL,
      started_at INTEGER NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      bookmark TEXT, polls INTEGER NOT NULL DEFAULT 0, export_started_at INTEGER, export_completed_at INTEGER,
      re_exports INTEGER NOT NULL DEFAULT 0, sql_bytes INTEGER, sql_etag TEXT, upload_id TEXT,
      download_offset INTEGER NOT NULL DEFAULT 0, reconcile_offset INTEGER NOT NULL DEFAULT 0,
      reconciled INTEGER NOT NULL DEFAULT 0, tables TEXT NOT NULL DEFAULT '[]',
      schema_sha256 TEXT NOT NULL DEFAULT '', schema_bytes INTEGER NOT NULL DEFAULT 0,
      captured TEXT NOT NULL DEFAULT '{}', defined TEXT NOT NULL DEFAULT '{}',
      scan TEXT NOT NULL, scan_bytes TEXT NOT NULL DEFAULT '')`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS parts (
      attempt INTEGER NOT NULL, part INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, etag TEXT NOT NULL,
      PRIMARY KEY (attempt, part))`);
    // One row per object, so no checkpoint value grows with the inventory the export names.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS objects (
      attempt INTEGER NOT NULL, key TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT,
      staged_sha256 TEXT, staged_bytes INTEGER, registered INTEGER NOT NULL,
      PRIMARY KEY (attempt, key))`);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS forgotten_commands (id TEXT PRIMARY KEY, outcome TEXT NOT NULL)');
    // A hold token no attempt carries, retired once: admission refuses it for ever after.
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS retired_hold_tokens (token TEXT PRIMARY KEY, retired_at INTEGER NOT NULL)');
    const held = new Set((ctx.storage.sql.exec("SELECT name FROM pragma_table_info('attempts')").toArray() as unknown as { name: string }[]).map((column) => column.name));
    for (const [name, declaration] of ADDED_COLUMNS) {
      if (!held.has(name)) ctx.storage.sql.exec(`ALTER TABLE attempts ADD COLUMN ${name} ${declaration}`);
    }
    // A replacement instance owns no earlier in-flight writes. Recheck their files through one request window.
    ctx.storage.sql.exec(
      `UPDATE attempts SET staging_writes = 0, staging_recheck_until = ?, prune_cursor = 0, payload_pruned_at = NULL
         WHERE staging_writes > 0`, Date.now() + PRODUCER_LIMITS.requestMs,
    );
    stopPreparations(ctx.storage.sql, Date.now());
    // One attempt per hold token, ever: an admission replayed with a token some attempt already carries answers that
    // attempt. Attempts admitted before tokens existed carry none and are not constrained.
    ctx.storage.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_hold_token ON attempts (hold_token) WHERE hold_token IS NOT NULL');
    const objectColumns = new Set((ctx.storage.sql.exec("SELECT name FROM pragma_table_info('objects')").toArray() as unknown as { name: string }[]).map(column => column.name));
    for (const [name, declaration] of [['source', 'TEXT'], ['size_known', 'INTEGER NOT NULL DEFAULT 1'], ['omission', 'TEXT']] as const) {
      if (!objectColumns.has(name)) ctx.storage.sql.exec(`ALTER TABLE objects ADD COLUMN ${name} ${declaration}`);
    }
    ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_objects_to_copy ON objects (attempt, registered, key)
      WHERE staged_sha256 IS NULL AND omission IS NULL`);
  }

  private row(where: string, ...args: (string | number)[]): AttemptRow | null {
    return (this.ctx.storage.sql.exec(`SELECT * FROM attempts WHERE ${where} ORDER BY id DESC LIMIT 1`, ...args).toArray()[0] as unknown as AttemptRow) ?? null;
  }

  private checkpoint(): AttemptCheckpoint {
    const sql = this.ctx.storage.sql;
    const storage = this.ctx.storage;
    // A write to an attempt already terminal changes nothing: a step that outlived the attempt's terminalization cannot
    // bring it back. Every write that lands records progress.
    const writable = `stage IN (${ADVANCING_STAGES_SQL}, 'unconfirmed')`;
    const stillWritable = (id: number): boolean => sql.exec(`SELECT 1 FROM attempts WHERE id = ? AND ${writable}`, id).toArray().length > 0;
    return {
      open: () => {
        const row = this.row(`stage IN (${ADVANCING_STAGES_SQL})`);
        return row === null ? null : stateOf(row);
      },
      update: (id, fields) => {
        const entries = Object.entries(fields) as Array<[keyof AttemptState, AttemptState[keyof AttemptState]]>;
        if (entries.length === 0) return;
        const advancing = entries.some(([key]) => key !== 'inFlight');
        sql.exec(
          `UPDATE attempts SET ${entries.map(([key]) => `${COLUMN[key]} = ?`).join(', ')}${advancing ? ', last_progress_at = ?' : ''} WHERE id = ? AND ${writable}`,
          ...entries.map(([key, value]) => (JSON_COLUMNS.has(key) ? (value === null || value === undefined ? null : JSON.stringify(value)) : value as string | number | null)), ...(advancing ? [Date.now()] : []), id,
        );
      },
      parts: (id) => sql.exec('SELECT part, bytes, sha256, etag FROM parts WHERE attempt = ? ORDER BY part', id).toArray() as unknown as AttemptPart[],
      recordPart: (id, part, downloadOffset, progress) => {
        storage.transactionSync(() => {
          if (!stillWritable(id)) return;
          sql.exec('INSERT OR REPLACE INTO parts (attempt, part, bytes, sha256, etag) VALUES (?, ?, ?, ?, ?)', id, part.part, part.bytes, part.sha256, part.etag);
          sql.exec(
            'UPDATE attempts SET download_offset = ?, defined = ?, scan = ?, scan_bytes = ?, attempts = 0, error = NULL, in_flight = NULL, last_progress_at = ? WHERE id = ?',
            downloadOffset, JSON.stringify(progress.defined), JSON.stringify(progress.scan), progress.scanBytes, Date.now(), id,
          );
        });
      },
      clearParts: (id) => { if (stillWritable(id) || this.row("id = ? AND stage = 'failed'", id) !== null) sql.exec('DELETE FROM parts WHERE attempt = ?', id); },
      recordInventory: (id, progress, objects) => {
        // The cursor, the reading, the digest over the bytes read and the objects they name commit as one step.
        storage.transactionSync(() => {
          if (!stillWritable(id)) return;
          for (const object of objects) {
            sql.exec(
              `INSERT INTO objects (attempt, key, source, bytes, size_known, sha256, staged_sha256, staged_bytes, registered)
                 VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)
                 ON CONFLICT (attempt, key) DO UPDATE SET source = excluded.source, bytes = excluded.bytes,
                   size_known = excluded.size_known, sha256 = excluded.sha256`,
              id, object.key, object.source, object.bytes ?? 0, Number(object.bytes !== null), object.sha256, progress.parts,
            );
          }
          sql.exec(
            `UPDATE attempts SET inventory_parts = ?, inventory_bytes = ?, inventory_scan = ?, inventory_scan_bytes = ?,
               inventory_digest = ?, attempts = 0, error = NULL, in_flight = NULL, last_progress_at = ? WHERE id = ?`,
            progress.parts, progress.bytes, JSON.stringify(progress.scan), progress.scanBytes,
            JSON.stringify(progress.digest), Date.now(), id,
          );
        });
      },
      pendingObjects: (id, limit) => (sql.exec(
        `SELECT key, source, bytes, size_known, sha256, staged_sha256, staged_bytes, omission FROM objects
           WHERE attempt = ? AND staged_sha256 IS NULL AND omission IS NULL ORDER BY registered, key LIMIT ?`, id, limit,
      ).toArray() as unknown as ObjectRow[]).map(objectOf),
      recordOmitted: (id, omission) => {
        storage.transactionSync(() => {
          if (!stillWritable(id)) return;
          sql.exec('UPDATE objects SET omission = ? WHERE attempt = ? AND key = ? AND staged_sha256 IS NULL', omission.reason, id, omission.key);
          sql.exec('UPDATE attempts SET attempts = 0, error = NULL, in_flight = NULL, last_progress_at = ? WHERE id = ?', Date.now(), id);
        });
      },
      recordCopied: (id, key, staged) => {
        storage.transactionSync(() => {
          if (!stillWritable(id)) return;
          sql.exec('UPDATE objects SET staged_sha256 = ?, staged_bytes = ? WHERE attempt = ? AND key = ?', staged.sha256, staged.bytes, id, key);
          sql.exec('UPDATE attempts SET attempts = 0, error = NULL, in_flight = NULL, last_progress_at = ? WHERE id = ?', Date.now(), id);
        });
      },
      objects: (id) => (sql.exec(
        'SELECT key, source, bytes, size_known, sha256, staged_sha256, staged_bytes, omission FROM objects WHERE attempt = ? ORDER BY key', id,
      ).toArray() as unknown as ObjectRow[]).map(objectOf),
      objectCounts: (id) => {
        const row = sql.exec(
          `SELECT COUNT(*) AS registered, COUNT(staged_sha256) AS staged, COUNT(omission) AS omitted FROM objects WHERE attempt = ?`, id,
        ).one() as unknown as { registered: number; staged: number; omitted: number };
        return { registered: row.registered, staged: row.staged, omitted: row.omitted };
      },
      // Any attempt's, whatever its stage: an export a failed attempt requested may still run.
      unsettledExport: () => {
        const held = sql.exec(
          'SELECT id, export_requested_at, export_answered_at, bookmark FROM attempts WHERE export_requested_at IS NOT NULL ORDER BY id DESC LIMIT 1',
        ).toArray()[0] as unknown as { id: number; export_requested_at: number; export_answered_at: number | null; bookmark: string | null } | undefined;
        return held === undefined ? null : { attempt: held.id, requestedAt: held.export_requested_at, answeredAt: held.export_answered_at, bookmark: held.bookmark };
      },
      // Written whatever the attempt's stage: the export an ended attempt requested is what these record.
      noteUnsettled: (attempt, outcome) => {
        if (outcome === 'settled') sql.exec('UPDATE attempts SET export_requested_at = NULL WHERE id = ?', attempt);
        else sql.exec('UPDATE attempts SET export_answered_at = ? WHERE id = ? AND export_requested_at IS NOT NULL', outcome.running, attempt);
      },
      signedUrl: (id) => storage.get<string>(`signed:${id}`).then((held) => held ?? null),
      setSignedUrl: async (id, url) => {
        if (url === null) await storage.delete(`signed:${id}`);
        else await storage.put(`signed:${id}`, url);
      },
    };
  }

  /**
   * The export target: the account and database this Deployment's own bindings name, the credential held only here,
   * and the tables the admitted attempt captured. No caller contributes any of them.
   */
  private target(tables: readonly string[]): { accountId: string; databaseId: string; tables: string[]; token: string; apiOrigin?: string } {
    const { MYCO_RECOVERY_ACCOUNT_ID: accountId, MYCO_RECOVERY_DATABASE_ID: databaseId, RECOVERY_EXPORT_TOKEN: token } = this.env;
    if (!accountId || !databaseId || !token) throw new Error('this Deployment carries no recovery export target');
    if (tables.length === 0) throw new Error('a recovery export names no tables');
    return { accountId, databaseId, tables: [...tables], token, apiOrigin: this.env.MYCO_RECOVERY_API_ORIGIN };
  }

  /** The Deployment this Worker's own bindings name. */
  private locator(): string {
    const { MYCO_RECOVERY_ACCOUNT_ID: accountId, MYCO_RECOVERY_DATABASE_ID: databaseId } = this.env;
    if (!accountId || !databaseId) throw new Error('this Deployment carries no recovery export target');
    return `${accountId}/${databaseId}`;
  }

  private bucket(): StagingBucket {
    const bucket = this.env.RECOVERY_BUCKET;
    if (bucket === undefined) throw new Error('this Deployment binds no recovery staging bucket');
    return bucket;
  }

  /** Opens one attempt from a schema captured before any export ran. Refuses while another attempt is open. */
  async admit(admission: RecoveryAdmissionWire, limits: Partial<ProducerLimits> = {}): Promise<RecoveryProducerStatus> {
    return this.gate.exclusive(() => this.publish(admission, { ...PRODUCER_LIMITS, ...limits }));
  }

  /**
   * Records payload ownership before staging the capture. Publication advances the attempt to export only after
   * both staging writes finish. A failed or interrupted preparation is retained for cleanup and cadence.
   */
  private async publish(admission: RecoveryAdmissionWire, limits: ProducerLimits): Promise<RecoveryProducerStatus> {
    // A token an attempt already carries is answered with that attempt, whatever its stage: an admission is never
    // staged twice for one hold.
    const carrying = this.row('hold_token = ?', admission.holdToken);
    if (carrying !== null) return this.statusOf(carrying);
    if (this.retired(admission.holdToken)) return { ...await this.status(), holdRetired: true };
    if (this.row(`stage IN (${ADVANCING_STAGES_SQL})`) !== null) return this.status();
    // An earlier attempt resting unconfirmed is read once more before a new attempt supersedes it,
    // so a manifest that landed late is recorded as the complete staging it is. A read that settles nothing leaves
    // that attempt resting as it was, and never holds the new admission back.
    const identity = await recoveryInventoryIdentity();
    const resting = this.row("stage = 'unconfirmed' AND (inventory_identity = ? OR inventory_identity IS NULL)", identity);
    if (resting !== null) {
      const ports = cloudflareProducerPorts(this.target(JSON.parse(resting.tables) as string[]), this.bucket(), this.env.BUCKET, {
        testRoutes: this.env.HARNESS_LAUNCH_MODE === 'record',
      });
      await within(() => reconcileUnconfirmed(stateOf(resting), this.checkpoint(), ports, limits, { legacyReceipt: resting.inventory_identity === null }), limits.requestMs, Date.now).catch(() => undefined);
    }
    const locator = this.locator();
    const now = Math.max(Date.now(), (this.row('1 = 1')?.started_at ?? 0) + 1);
    const prefix = `staging/${now}`;
    const bytes = new TextEncoder().encode(admission.schema);
    const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
    const schema = {
      sha256: [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join(''),
      bytes: bytes.byteLength,
    };
    const scan: ScanProgress = freshScan();
    const attempt = this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO attempts (stage, prefix, locator, started_at, tables, schema_sha256, schema_bytes, captured, defined, scan, scan_bytes, hold_token, last_progress_at, inventory_identity)
           VALUES ('preparing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        prefix, locator, now, JSON.stringify([...admission.tables]), schema.sha256, schema.bytes,
        JSON.stringify(admission.captured), JSON.stringify(scan.defined), JSON.stringify(scan.scan), scan.scanBytes,
        admission.holdToken, now, identity,
      );
      return this.row('hold_token = ?', admission.holdToken)!;
    });
    try {
      const target = this.target(admission.tables);
      if (admission.unrecordable !== undefined) throw new Error(admission.unrecordable);
      const bound = boundRecoveryConfiguration(this.env);
      if (!bound.ok) throw new Error(bound.reason);
      const { configuration, credentialsRequired } = recordedAdmission(bound.configuration, admittedStarter(admission));
      const recorded = JSON.stringify({ configuration, credentialsRequired });
      if (recorded.length > CHECKPOINT_STATEMENT_CHARS) throw new Error('a recovery admission is too large to record');
      const unbounded = cloudflareProducerPorts(target, this.bucket(), this.env.BUCKET, { testRoutes: this.env.HARNESS_LAUNCH_MODE === 'record' });
      // Admission holds this object's gate. A late staging write removes its file after observing the expired signal.
      const ports = {
        ...unbounded,
        writeStagingFile: (prefix: string, name: string, body: string) =>
          within((signal) => {
            this.ctx.storage.sql.exec('UPDATE attempts SET staging_writes = staging_writes + 1 WHERE id = ?', attempt.id);
            const writing = unbounded.writeStagingFile(prefix, name, body, signal).then(async () => {
              if (signal.aborted) await within(() => this.bucket().delete(stagingPath(prefix, name)), limits.requestMs, Date.now);
            }).finally(() => {
              this.ctx.storage.sql.exec(
                `UPDATE attempts SET staging_writes = MAX(0, staging_writes - 1), staging_revision = staging_revision + 1,
                   prune_cursor = CASE WHEN stage = 'failed' THEN 0 ELSE prune_cursor END,
                   payload_pruned_at = CASE WHEN stage = 'failed' THEN NULL ELSE payload_pruned_at END WHERE id = ?`, attempt.id,
              );
            }).catch((error: unknown) => {
              if (signal.aborted) {
                emit({ kind: 'recovery_staging_settlement_failed', ...failureTelemetry(error) });
              }
              throw error;
            });
            // Late failures are reported above or by admission; the write keeps its cleanup alive past the deadline.
            this.ctx.waitUntil(writing.then(() => undefined, () => undefined));
            return writing;
          }, limits.requestMs, Date.now),
      };
      await publishAttempt(ports, {
        prefix, target: STAGING_TARGET, locator, startedAt: now, schema, schemaText: admission.schema,
        configuration, credentialsRequired,
      }, (published) => {
        this.checkpoint().update(attempt.id, { stage: 'export', admission: published });
      });
    } catch (error) {
      // A failed publication retains its start and payload ownership. Retention resumes any refused cleanup.
      await this.failPreparation(attempt.id);
      throw error;
    }
    return this.status();
  }

  /**
   * Advances the open attempt, if any. Holds no alarm and opens nothing. Callers that overlap share the step already
   * in flight, so two wakes arriving together ask the provider for one export and not two.
   */
  async continue(limits: ProducerLimits = PRODUCER_LIMITS): Promise<ContinuationReport> {
    return this.gate.shared(() => this.step(limits));
  }

  /** Stop an unfinished scheduled attempt and release its upload through the terminal failure writer. */
  async stopAttempt(): Promise<void> {
    return this.gate.exclusive(async () => {
      const open = this.checkpoint().open();
      if (open === null || open.admission?.configuration.startedBy !== SCHEDULED_BY) return;
      await failAttempt(open, this.checkpoint(), cloudflareFailurePorts(this.bucket()), 'backup_disabled');
      await this.settleExportStart();
    });
  }

  private async step(limits: ProducerLimits): Promise<ContinuationReport> {
    // A caller's limits stand on the defaults, so a partial set bounds the step it names and nothing else. Every
    // part but the last must clear the provider's floor, or the completion it accepts today is refused.
    const asked = { ...PRODUCER_LIMITS, ...limits };
    const bounded: ProducerLimits = { ...asked, partBytes: Math.max(R2_MINIMUM_PART_BYTES, asked.partBytes) };
    await this.settleStoppedAttempts(Date.now(), bounded);
    const open = this.row(`stage IN (${ADVANCING_STAGES_SQL})`);
    if (open === null) {
      const settled = await this.settleExportStart(bounded);
      return { attempt: null, stage: 'idle', progressed: false, nextInMs: settled ? null : FENCED_WAKE_MS, sourcePaused: false };
    }
    // Export starts commit their own fenced reservation. Every bookmark poll uses the producer checkpoint alone.
    if (open.stage !== 'export') await this.settleExportStart(bounded);
    if (open.stage !== 'export' && await wakeFenced(() => deploymentStore(this.env))) {
      this.checkpoint().update(open.id, { stage: open.stage as AttemptStage });
      return { attempt: open.id, stage: open.stage as AttemptStage, progressed: false, nextInMs: FENCED_WAKE_MS, sourcePaused: false };
    }
    const checkpoint = this.checkpoint();
    if (open.inventory_identity !== await recoveryInventoryIdentity()) {
      const report = await failAttempt(stateOf(open), checkpoint, cloudflareFailurePorts(this.bucket()), 'inventory_changed');
      await this.settleExportStart(bounded);
      return report;
    }
    const target = this.target(JSON.parse(open.tables) as string[]);
    const ports = cloudflareProducerPorts(target, this.bucket(), this.env.BUCKET, {
      testRoutes: this.env.HARNESS_LAUNCH_MODE === 'record', requestMs: bounded.requestMs,
    });
    const report = await continueAttempt(checkpoint, {
      ...ports, importUnfinished: key => importUploadUnfinished(deploymentStore(this.env), key),
      reserveExportStart: attempt => this.reserveExportStart(attempt, bounded),
    }, bounded);
    if (report.stage === 'download' || report.stage === 'failed') {
      if (!await this.settleExportStart(bounded) && report.nextInMs === null) return { ...report, nextInMs: FENCED_WAKE_MS };
    }
    return report;
  }

  private async reserveExportStart(attempt: AttemptState, limits: ProducerLimits): Promise<ExportStartAdmission> {
    if (!await this.settleExportStart(limits)) return { kind: 'deferred' };
    const storage = this.ctx.storage;
    let receipt = await storage.get<ExportStartReceipt>(EXPORT_START_RECEIPT);
    if (receipt === undefined) {
      receipt = { id: attempt.id, generation: attempt.reExports, owner: `producer:${attempt.id}:${crypto.randomUUID()}` };
      // The receipt precedes the D1 write whose answer may be lost.
      await storage.put(EXPORT_START_RECEIPT, receipt);
    }
    const db = deploymentStore(this.env);
    try {
      await releaseLapsedOperatorExportStart(db);
      if (await reserveExportStart(db, receipt.owner)) return { kind: 'reserved' };
      const refusal = await readExportStartRefusal(db);
      if (refusal?.maintenance === 0 && refusal.reservation !== null) {
        const since = receipt.refusedAt ?? Date.now();
        if (receipt.refusedAt === undefined) await storage.put(EXPORT_START_RECEIPT, { ...receipt, refusedAt: since });
        return { kind: 'contended', holder: refusal.attempt ?? 'unknown', since };
      }
    } catch (error) {
      if (!(error instanceof WriteFencedError)) {
        emit({ kind: 'recovery_export_reservation_failed', ...failureTelemetry(error) });
        return { kind: 'deferred' };
      }
    }
    if (receipt.refusedAt !== undefined) {
      await storage.put(EXPORT_START_RECEIPT, { id: receipt.id, generation: receipt.generation, owner: receipt.owner } satisfies ExportStartReceipt);
    }
    return { kind: 'deferred' };
  }

  private async settleExportStart(limits: ProducerLimits = PRODUCER_LIMITS): Promise<boolean> {
    const storage = this.ctx.storage;
    const receipt = await storage.get<ExportStartReceipt>(EXPORT_START_RECEIPT);
    if (receipt === undefined) return true;
    const attempt = this.row('id = ?', receipt.id);
    if (attempt !== null && attempt.re_exports === receipt.generation && attempt.bookmark === null) {
      if (attempt.stage === 'export') return true;
      const lastContact = attempt.export_answered_at ?? attempt.export_requested_at;
      if (attempt.stage === 'failed' && attempt.export_requested_at !== null && lastContact !== null && Date.now() - lastContact < limits.exportStaleMs) return false;
    }
    if (!await this.releaseExportStart(receipt)) return false;
    await storage.delete(EXPORT_START_RECEIPT);
    return true;
  }

  private async releaseExportStart(receipt: ExportStartReceipt): Promise<boolean> {
    try {
      await releaseExportStart(deploymentStore(this.env), receipt.owner);
      return true;
    } catch (error) {
      if (!(error instanceof WriteFencedError)) emit({ kind: 'recovery_export_reservation_release_failed', ...failureTelemetry(error) });
      return false;
    }
  }

  /** A preparation left without its publication settles as failed; retention owns every file it may have written. */
  private async failPreparation(attempt: number): Promise<void> {
    if (stopPreparations(this.ctx.storage.sql, Date.now(), attempt).length === 0) return;
    await this.prune({ keep: 0, protect: [], budget: FIXED_STAGING_FILES.length }, [attempt]);
  }

  /** Settles preparations that lost their publication and fails exports whose last checkpoint exceeds `PRODUCER_STALL_MS`. */
  private async settleStoppedAttempts(now: number, limits: ProducerLimits): Promise<void> {
    // The mutation gate excludes an admission in flight; a preparing row here has lost its publication.
    const preparing = this.ctx.storage.sql.exec("SELECT id FROM attempts WHERE stage = 'preparing'").toArray() as unknown as { id: number }[];
    for (const row of preparing) await this.failPreparation(row.id);
    const stalled = this.ctx.storage.sql.exec(
      `SELECT * FROM attempts WHERE stage IN (${ADVANCING_STAGES_SQL}) AND COALESCE(last_progress_at, started_at) < ? ORDER BY id`,
      now - PRODUCER_STALL_MS,
    ).toArray() as unknown as AttemptRow[];
    for (const row of stalled) {
      const state = stateOf(row);
      const ports = cloudflareProducerPorts(this.target(state.tables), this.bucket(), this.env.BUCKET, {
        testRoutes: this.env.HARNESS_LAUNCH_MODE === 'record', requestMs: limits.requestMs,
      });
      await failAttempt(state, this.checkpoint(), ports, 'producer_stalled', { idleMs: now - (row.last_progress_at ?? row.started_at) }, undefined, limits.requestMs);
    }
  }

  private retired(token: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM retired_hold_tokens WHERE token = ?', token).toArray().length > 0;
  }

  /**
   * Decides a recovery hold against the attempts, one at a time with admission: the attempt carrying the token answers
   * whether it still advances, and a token no attempt carries is retired in the same synchronous transaction, so no
   * later admission can carry it. See `HoldSettlement`.
   */
  async settleHold(token: string, limits: Partial<ProducerLimits> = {}): Promise<HoldSettlement> {
    return this.gate.exclusive(async () => {
      await this.settleStoppedAttempts(Date.now(), { ...PRODUCER_LIMITS, ...limits });
      return this.ctx.storage.transactionSync(() => this.settle(token));
    });
  }

  private settle(token: string): HoldSettlement {
    const row = this.row('hold_token = ?', token);
    const settlement = settlementOf(row === null ? null : { id: row.id, stage: row.stage as AttemptState['stage'] });
    if (settlement.state === 'retired') {
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO retired_hold_tokens (token, retired_at) VALUES (?, ?)', token, Date.now());
    }
    return settlement;
  }

  /**
   * Forget every export an attempt requested and never saw settle, at an owner's word: the next attempt then starts its
   * own. Refused while an attempt advances, as that attempt may be following one, and until the provider has said
   * nothing of the export for `exportStaleMs` (`forgettableAt`): one it answered for lately may still run, and a new
   * export beside it would be a second.
   */
  async forgetUnsettledExport(commandId: string): Promise<ForgetUnsettledOutcome> {
    return this.gate.exclusive(async () => {
      const command = typeof commandId === 'string' ? await readRecoveryForget(deploymentStore(this.env), commandId) : null;
      if (command === null) return { refused: 'not_admin' as const };
      const replay = this.ctx.storage.sql.exec('SELECT outcome FROM forgotten_commands WHERE id = ?', commandId).toArray() as unknown as { outcome: string }[];
      if (replay[0]) return JSON.parse(replay[0].outcome) as ForgetUnsettledOutcome;
      return this.ctx.storage.transactionSync(() => {
        const outcome = this.forgetUnsettled(command);
        this.ctx.storage.sql.exec('INSERT INTO forgotten_commands (id, outcome) VALUES (?, ?)', commandId, JSON.stringify(outcome));
        return outcome;
      });
    });
  }

  private forgetUnsettled(command: { attempt: number | null; forgettableAt: number | null }): ForgetUnsettledOutcome {
    const latest = this.row('1 = 1');
    if (latest !== null && (ADVANCING_STAGES as readonly string[]).includes(latest.stage)) return { refused: 'attempt_advancing' as const, attempt: latest.id };
    const unsettled = this.checkpoint().unsettledExport();
    if (unsettled === null || unsettled.attempt !== command.attempt) return { forgotten: null };
    const from = forgettableAt(unsettled, PRODUCER_LIMITS);
    if (Date.now() < from || command.forgettableAt !== from) return { refused: 'export_recent' as const, attempt: unsettled.attempt, forgettableAt: from };
    this.ctx.storage.sql.exec('UPDATE attempts SET export_requested_at = NULL WHERE export_requested_at IS NOT NULL');
    emit({ kind: 'recovery_export_forgotten', attempt: unsettled.attempt, requestedAt: unsettled.requestedAt });
    return { forgotten: { attempt: unsettled.attempt, requestedAt: unsettled.requestedAt } };
  }
  /** The attempt's progress, with no credential, no signed download and no claim of recoverability. */
  async status(): Promise<RecoveryProducerStatus> {
    return this.statusOf(this.row('1 = 1'));
  }

  /** The export an attempt requested and never saw settle, and when an owner may have it forgotten; nothing where none is. */
  private unsettledOf(): { unsettledExport?: { attempt: number; forgettableAt: number } } {
    const unsettled = this.checkpoint().unsettledExport();
    return unsettled === null ? {} : { unsettledExport: { attempt: unsettled.attempt, forgettableAt: forgettableAt(unsettled, PRODUCER_LIMITS) } };
  }

  /** What an attempt at its export waits on, and from what instant, as the export stage decides it. */
  private waitOf(row: AttemptRow): { waiting: ExportWait | null; waitingSince: number | null } {
    const unsettled = this.checkpoint().unsettledExport();
    const waiting = exportWait({ id: row.id, stage: row.stage as AttemptStage, bookmark: row.bookmark }, unsettled, Date.now(), PRODUCER_LIMITS);
    return { waiting, waitingSince: waiting === null ? null : unsettled!.requestedAt };
  }

  private statusOf(row: AttemptRow | null): RecoveryProducerStatus {
    if (row === null) {
      return { attempt: null, stage: 'idle', form: 'staging', startedAt: null, recoverable: false, staged: null, export: null, error: null, transientSpent: 0, stagedSchema: null };
    }
    const parts = this.ctx.storage.sql.exec('SELECT COUNT(*) AS held FROM parts WHERE attempt = ?', row.id).one().held as number;
    const objects = this.ctx.storage.sql.exec(
      'SELECT COUNT(*) AS registered, COUNT(staged_sha256) AS staged FROM objects WHERE attempt = ?', row.id,
    ).one() as unknown as { registered: number; staged: number };
    // An attempt whose release began holds no staging to report, whether or not its last file has gone yet.
    const pruned = row.prune_started_at !== null;
    return {
      attempt: row.id,
      stage: row.stage as RecoveryProducerStatus['stage'],
      form: 'staging',
      startedAt: row.started_at,
      recoverable: false,
      inFlight: stateOf(row).inFlight,
      ...(pruned ? { stagingPruned: true as const } : {}),
      staged: pruned ? null : {
        prefix: row.prefix, sqlBytes: row.sql_bytes, downloadedBytes: row.download_offset, parts,
        objects: { registered: objects.registered, staged: objects.staged },
      },
      export: { running: row.stage === 'export' && row.bookmark !== null && row.export_absent_at === null && row.error === null,
        polls: row.polls, bookmark: row.bookmark !== null, reExports: row.re_exports, ...this.waitOf(row) },
      error: row.error as RecoveryProducerStatus['error'],
      ...this.unsettledOf(),
      transientSpent: row.attempts,
      stagedSchema: row.schema_sha256 === '' ? null : { sha256: row.schema_sha256, bytes: row.schema_bytes },
    };
  }

  /**
   * The Deployment's schema no longer matches the capture this attempt staged, so the staged export describes a
   * source that has moved: the attempt is failed, and nothing may read its staging as recoverable. A staging whose
   * completion is recorded is a snapshot whole as taken, and a later schema change leaves it as it is.
   */
  async noteSchemaDrift(attempt: number): Promise<RecoveryProducerStatus> {
    return this.gate.exclusive(async () => {
      const row = this.row('id = ?', attempt);
      if (row !== null && row.stage !== 'failed' && row.stage !== 'complete' && row.completed_at === null) {
        const state = stateOf(row);
        const ports = cloudflareProducerPorts(this.target(state.tables), this.bucket(), this.env.BUCKET, {
          testRoutes: this.env.HARNESS_LAUNCH_MODE === 'record', requestMs: PRODUCER_LIMITS.requestMs,
        });
        await failAttempt(state, this.checkpoint(), ports, 'schema_disagrees');
      }
      return this.status();
    });
  }

  /** Every attempt as retention reads it. */
  private retained(): RetainedStaging[] {
    return (this.ctx.storage.sql.exec(
      'SELECT id, stage, hold_token, prune_started_at FROM attempts ORDER BY id',
    ).toArray() as unknown as { id: number; stage: string; hold_token: string | null; prune_started_at: number | null }[])
      .map((row) => ({ id: row.id, stage: row.stage, holdToken: row.hold_token, pruneStartedAt: row.prune_started_at }));
  }

  /** The attempts whose release began and has not finished. Each resumes from its own rows, ahead of any new one. */
  private begun(): number[] {
    return (this.ctx.storage.sql.exec(
      'SELECT id FROM attempts WHERE prune_started_at IS NOT NULL AND payload_pruned_at IS NULL ORDER BY id',
    ).toArray() as unknown as { id: number }[]).map((row) => row.id);
  }

  /** How many staged payloads this policy lets go of and retention has not finished releasing. */
  async pendingStagingPrunes(policy: StagingPrunePolicy): Promise<number> {
    return this.begun().length + prunableStagings(this.retained(), policy.keep, policy.protect).length;
  }

  /**
   * Releases the staged payloads the policy lets go of, one pass at a time with admission and continuation.
   *
   * Within one staging: the manifest first, so no operator reads a staging under release as one whole to recover
   * from, then the export and its schema, then one file per registered object. Each file's cursor — the count of
   * fixed files released, or the object's own row — commits only once the store acknowledged its delete, so no
   * file is ever asked for twice and a pass of any budget moves the staging forward.
   *
   * The attempt row stays as a tombstone carrying its hold token, its start, its stage and its refusal, so a
   * settled token still answers admission and the cadence still reads its own history.
   *
   * A pass releases no more files than its budget and reports what it left. A store that refuses a delete ends the
   * pass with every cursor in place, and the next one resumes at the file it refused.
   */
  async pruneStagings(request: StagingPruneRequest): Promise<StagingPruneReport> {
    return this.gate.exclusive(() => this.prune(request));
  }

  private async prune(request: StagingPruneRequest, attempts = [...this.begun(), ...prunableStagings(this.retained(), request.keep, request.protect)]): Promise<StagingPruneReport> {
    const sql = this.ctx.storage.sql;
    const budget = Math.max(0, Math.floor(request.budget));
    const bucket = this.bucket();
    let releasedFiles = 0;
    let releasedStagings = 0;
    let refused: ErrorClass | null = null;
    /** Answers false where the budget is spent, so a staging left part-released keeps every cursor it needs. */
    const release = async (name: string): Promise<boolean> => {
      if (releasedFiles >= budget) return false;
      await within(() => bucket.delete(name), PRODUCER_LIMITS.requestMs, Date.now);
      releasedFiles += 1;
      return true;
    };
    for (const id of attempts) {
      if (releasedFiles >= budget || refused !== null) break;
      const row = this.row('id = ?', id);
      if (row === null) continue;
      const passStartedAt = Date.now();
      try {
        let spent = false;
        let cursor = row.prune_cursor;
        while (cursor < FIXED_STAGING_FILES.length) {
          if (!await release(stagingPath(row.prefix, FIXED_STAGING_FILES[cursor]!))) { spent = true; break; }
          cursor += 1;
          sql.exec(
            'UPDATE attempts SET prune_cursor = ?, prune_started_at = COALESCE(prune_started_at, ?) WHERE id = ?',
            cursor, Date.now(), id,
          );
        }
        if (spent) break;
        for (;;) {
          const next = (sql.exec('SELECT key FROM objects WHERE attempt = ? ORDER BY key LIMIT 1', id).toArray() as unknown as { key: string }[])[0];
          if (next === undefined) break;
          if (!await release(stagingPath(row.prefix, STAGING_OBJECTS_DIRECTORY, next.key))) { spent = true; break; }
          sql.exec('DELETE FROM objects WHERE attempt = ? AND key = ?', id, next.key);
        }
        if (spent) break;
        const current = this.row('id = ?', id)!;
        // Live writes and the restart request window retain ownership; a settlement requires a fresh file pass.
        if (current.staging_writes > 0 || current.staging_revision !== row.staging_revision || (current.staging_recheck_until ?? 0) > passStartedAt) {
          sql.exec('UPDATE attempts SET prune_cursor = 0 WHERE id = ?', id);
          continue;
        }
        sql.exec('DELETE FROM parts WHERE attempt = ?', id);
        await this.ctx.storage.delete(`signed:${id}`);
        // What the tombstone stops holding: the download's cursor, the capture, and the readings over bytes now gone.
        sql.exec(
          `UPDATE attempts SET payload_pruned_at = ?, bookmark = NULL, upload_id = NULL, sql_etag = NULL,
             captured = '{}', defined = '{}', scan = ?, scan_bytes = '',
             inventory_scan = '', inventory_scan_bytes = '', inventory_digest = NULL WHERE id = ?`,
          Date.now(), JSON.stringify(freshScan().scan), id,
        );
        releasedStagings += 1;
      } catch (error) {
        refused = classify(error);
      }
    }
    return { releasedFiles, releasedStagings, refused, pending: await this.pendingStagingPrunes(request) };
  }

  /** Where the staged export of one attempt lives, for an operator fetching it. */
  async stagedKey(attempt: number): Promise<string | null> {
    const row = this.row('id = ?', attempt);
    return row === null ? null : stagedSqlKey(row.prefix);
  }
}
