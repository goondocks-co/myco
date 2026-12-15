import { eventPayloadFieldSql, isArchivedEventMetadata } from '@myco-server-worker/db/document-tables.js';
import { BACKUP_COPY_STOPPED_NOTICE, RETIRED_BACKUP_TABLES, retiredBackupNotice } from '@goondocks/myco-shared/backup-words';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Database } from 'bun:sqlite';
import { diskBlobStore, sweepPartialObjects } from '@myco-server-worker/platform/bun/blobs.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { REGISTERED_BLOB_OBJECTS, blobReferenceColumn, kindFilter, referenceLabel } from '@myco-server-worker/core/blob-references.js';
import { verifyBundleArtifact } from '@myco-server-worker/core/archive-bundle.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { BlobStore } from '@myco-server-worker/core/adapters.js';
import { BLOB_KEY_GRAMMAR } from '@myco-server-worker/ingest/kinds.js';
import {
  BACKUP_KEY_PREFIX, RECOVERY_OBJECT_INVENTORY, matchesInventoryObject, objectEligibilitySql, recoveryObjectColumns, recoveryObjectFromRow,
  classifyRecoveryAbsence, recordMissingRecoveryObject, recoveryOmissions, reportRecoveryOmission,
  type InventoryObject, type RecoveryObjectInventory, type RecoveryOmission,
} from '@myco-server-worker/core/recovery-objects.js';
import { RECOVERY_CREDENTIAL_NAMES, recordedFleet } from '@myco-server-worker/core/recovery-staging.js';
import { atomicWriteFileSync, syncDirectoryForDurability as syncDirectory } from '@myco/utils/atomic-write.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { RECOVERY_OBJECT_COPY_CONCURRENCY, refusedAccountCode, transientReadFailure } from './object-read.js';
import { fingerprintSchema, recoveryOmissionSchema, STAGING_FORMAT } from './recovery-contract.js';
import { quoteIdentifier } from './recovery-schema.js';
import { recoveryBundleInventory } from './recovery-bundle-inventory.js';
import { reportRecoveryPackClosure } from './recovery-pack-closure.js';

const MANIFEST_FILE = 'recovery.json';
const DATABASE_FILE = 'myco.sqlite';
const LOCK_FILE = '.recovery.lock';
const HOLD_FILE = '.recovery-hold.json';
const HOLD_BOUND_FILE = '.recovery-hold-bound.json';
const SNAPSHOT_DIRECTORY = '.snapshot';
const OWNER_DIRECTORY_MODE = 0o700;
const OWNER_FILE_MODE = 0o600;
export { RECOVERY_OBJECT_COPY_CONCURRENCY };
const OBJECT_COPY_REPORT_INTERVAL = 1_000;
export const RECOVERY_OBJECT_PROGRESS_INTERVAL_MS = 30_000;
const DIGEST = BLOB_KEY_GRAMMAR;

/** `receipt` names the exact source snapshot an artifact came from, where its producer can name one. */
const sourceSchema = z.object({ target: z.enum(['local', 'cloudflare']), locator: z.string().min(1), receipt: z.string().regex(DIGEST).optional() });
const blobSchema = z.object({ key: z.string(), sha256: z.string().regex(DIGEST), bytes: z.number().int().nonnegative() });
const danglingEventBlobSchema = z.object({ table: z.string(), column: z.string(), kind: z.string(), count: z.number().int().positive() });
const snapshotSchema = z.object({
  deploymentId: z.string().min(1), schemaVersion: z.number().int().positive(),
  database: fingerprintSchema, blobCount: z.number().int().nonnegative(), blobBytes: z.number().int().nonnegative(),
  configuration: z.record(z.string(), z.unknown()),
  credentialsRequired: z.array(z.string()), capturedAt: z.string().datetime(),
  danglingEventBlobs: z.array(danglingEventBlobSchema).optional(),
});
const manifestFields = {
  source: sourceSchema, startedAt: z.string().datetime(),
  status: z.enum(['snapshot', 'content', 'complete']), snapshot: snapshotSchema.optional(),
  completedAt: z.string().datetime().optional(),
};
const manifestSchema = z.discriminatedUnion('format', [
  z.object({ ...manifestFields, format: z.literal('myco-recovery/1') }),
  // The manifest's backupObjects field carries receipts for all objects stored outside the blob register.
  z.object({ ...manifestFields, format: z.literal('myco-recovery/2'), backupObjects: z.array(blobSchema), uncopiedObjects: z.array(recoveryOmissionSchema).optional() }),
]).superRefine((value, ctx) => {
  if (value.status !== 'snapshot' && value.snapshot === undefined) ctx.addIssue({ code: 'custom', message: 'recovery snapshot is missing' });
  if (value.status === 'complete' && value.completedAt === undefined) ctx.addIssue({ code: 'custom', message: 'recovery completion time is missing' });
});

export type RecoverySource = z.infer<typeof sourceSchema>;
export type RecoveryBlob = z.infer<typeof blobSchema>;
/** An object as a source adapter reads it: its artifact key, and the key its source store holds its bytes under. */
export type RecoverySourceObject = InventoryObject;
export type RecoverySnapshot = Pick<z.infer<typeof snapshotSchema>, 'configuration' | 'credentialsRequired'> & { uncopiedObjects?: RecoveryOmission[] };
export type RecoveryManifest = z.infer<typeof manifestSchema>;

/**
 * What a restore publishes for the fleet, and what it says about it, from the artifact's recorded configuration. A
 * recorded fleet is carried. An artifact that records none says nothing about the fleet its source ran with, and the
 * restored Deployment is published with no fleet, so dispatch applies no fleet bound. A recorded fleet that is not a
 * whole number of runtimes refuses the restore; verifying or copying the artifact reads it as it is.
 */
export function restoredFleet(configuration: Readonly<Record<string, unknown>>): { fleet: number | null; report: string } {
  const fleet = recordedFleet(configuration);
  if (fleet !== null) return { fleet, report: `Recorded fleet ${fleet} carried to the restored Deployment.` };
  return { fleet, report: 'The artifact records no fleet, so its source fleet is unknown; the restored Deployment is published without one, and dispatch applies no fleet bound.' };
}

/** The credential line an operator reads for an artifact: what it records, and what recovery needs beyond that. */
export function credentialsReport(recorded: readonly string[]): string {
  const needed = RECOVERY_CREDENTIAL_NAMES.filter((name) => !recorded.includes(name));
  if (recorded.length === 0) return `This artifact records no required credentials. Recovery needs these, kept separately: ${RECOVERY_CREDENTIAL_NAMES.join(', ')}`;
  const line = `Keep these credentials separately for recovery: ${recorded.join(', ')}`;
  return needed.length === 0 ? line : `${line}. Recovery also needs: ${needed.join(', ')}`;
}

/** Stream the same object rows that the hosted export reader inventories. */
function* snapshotObjects(db: Database, entry: RecoveryObjectInventory): Generator<InventoryObject> {
  const present = new Set(db.query<{ name: string }, [string]>('SELECT name FROM pragma_table_info(?)')
    .all(entry.table).map(column => column.name));
  if (present.size === 0 && snapshotSchemaVersion(db) < entry.sinceSchema) return;
  const { required, optional } = recoveryObjectColumns(entry);
  if (required.some(column => !present.has(column))) throw new Error(`recovery database is missing object columns in ${entry.table}`);
  const columns = [...required, ...optional.filter(column => present.has(column))];
  const predicate = objectEligibilitySql(entry);
  const where = predicate === '' ? '' : ` WHERE ${predicate}`;
  const order = entry.disposition === 'registered' ? `${entry.project}, ${entry.key}` : entry.key;
  const statement = db.prepare<Record<string, unknown>, []>(
    `SELECT ${columns.map(quoteIdentifier).join(', ')} FROM ${quoteIdentifier(entry.table)}${where} ORDER BY ${order}`);
  try {
    for (const row of statement.iterate()) {
      const object = recoveryObjectFromRow(entry, column => row[column] ?? null);
      if (object !== null) yield object;
    }
  } finally { statement.finalize(); }
}

function* registeredObjects(db: Database): Generator<RecoveryBlob & { source: string }> {
  for (const entry of RECOVERY_OBJECT_INVENTORY) {
    if (entry.disposition !== 'registered') continue;
    for (const object of snapshotObjects(db, entry)) {
      const { key, source, bytes, sha256 } = object;
      if (bytes === null || sha256 === null) throw new Error(`recovery blob lacks a fingerprint: ${key}`);
      yield { key, source, bytes, sha256 };
    }
  }
}

function directObjects(db: Database): InventoryObject[] {
  return RECOVERY_OBJECT_INVENTORY.flatMap(entry => entry.disposition === 'carry' ? [...snapshotObjects(db, entry)] : []);
}

/** Every copied bundle must resolve each logical locator before a recovery artifact is complete. */
export async function verifyCopiedBundleEntries(db: Database, store: BlobStore): Promise<void> {
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='archive_bundles'").get() === null) return;
  const physicalToArtifact = new Map([...registeredObjects(db)].map(row => [row.source,row.key]));
  const blobs: BlobStore = {
    head: key => physicalToArtifact.has(key) ? store.head(physicalToArtifact.get(key)!) : Promise.resolve(null),
    get: (key,options) => physicalToArtifact.has(key) ? store.get(physicalToArtifact.get(key)!,options) : Promise.resolve(null),
    put: () => { throw new Error('recovery verification cannot publish objects'); },
    delete: () => { throw new Error('recovery verification cannot delete objects'); },
    list: () => { throw new Error('recovery verification cannot list objects'); },
  };
  const relational = sqliteRelationalStore(db);
  const inventory = recoveryBundleInventory(db);
  try {
    const statement = db.prepare<Record<string,unknown>, []>('SELECT * FROM archive_bundles ORDER BY id');
    try {
      for (const row of statement.iterate()) {
        const project = row.project_id as string;
        const id = row.id as number;
        const proofs = db.query<Record<string,unknown>, [string,string,string]>(`SELECT * FROM registered_content_proofs
          WHERE project_id=? AND (key=? OR key=?)`).all(project,row.archive_key as string,row.receipt_key as string);
        const locators = inventory.forBundle(project,id);
        if (locators.length > Number(row.entry_count)) throw new Error('content_bundle_entry_invalid');
        await verifyBundleArtifact({db:relational,blobs},row as Parameters<typeof verifyBundleArtifact>[1],proofs,locators);
      }
    } finally { statement.finalize(); }
  } finally { inventory.close(); }
}

/** The objects the snapshot needs, including the fingerprint facts each owning row records. */
export function snapshotObjectFacts(file: string, report?: (line: string) => void): Map<string, Pick<InventoryObject, 'bytes' | 'sha256'>> {
  const db = openSnapshot(file, report);
  try {
    const facts = new Map<string, Pick<InventoryObject, 'bytes' | 'sha256'>>();
    for (const entry of RECOVERY_OBJECT_INVENTORY) {
      for (const object of snapshotObjects(db, entry)) {
        if (facts.has(object.key)) throw new Error(`recovery database has a duplicate object key: ${object.key}`);
        facts.set(object.key, { bytes: object.bytes, sha256: object.sha256 });
      }
    }
    return facts;
  } finally { db.close(); }
}

export class MissingRecoverySourceObject extends Error {}

export interface RecoveryAdapter {
  source: RecoverySource;
  /**
   * Write a closed standalone database at databasePath, using workDir for intermediate files, captured under the
   * recovery hold `holdToken` names (null for a source that keeps none).
   */
  snapshot(databasePath: string, workDir: string, holdToken?: string | null): Promise<RecoverySnapshot>;
  /** Stream an object at its source key. Calls for different keys may overlap. Null answers a confirmed absence. */
  blob(object: RecoverySourceObject, workDir: string): Promise<ReadableStream | null>;
  readConcurrency?: number;
  progressNow?: () => number;
  restoreFailed?(objectKey: string): Promise<boolean>;
  /**
   * This source's recovery hold, where the source keeps one. A backup protects every object its snapshot names by
   * opening a hold before the snapshot and releasing it when the artifact completes: while it is open, the source
   * records the deletions it decides and journals none of them, so nothing this artifact still has to copy is removed.
   * A source with no hold (an artifact copied from another artifact) leaves it out, and its objects are already fixed.
   */
  hold?: RecoveryHoldOwner;
}

/**
 * The hold one backup takes on its source, by a token this destination records before the hold exists.
 *
 * Both answers are idempotent by token: acquiring a token already open answers `open`, and releasing a token already
 * released answers `released`. So a write whose answer was lost is settled by asking again with the same token, never
 * by taking a second hold.
 *
 * Every operation answers or throws inside a window of its own, and an owner whose transport can outlive the call
 * ends it rather than abandoning it: the hosted owner gives each D1 statement `D1_STATEMENT_TIMEOUT_MS` and ends the
 * command and every process it started at that point, and the native owner takes a non-blocking volume lease and a
 * bounded `busy_timeout`. Ending a command does not cancel a statement the provider already accepted, so a thrown or
 * timed-out operation is an unknown outcome — never an absent or released hold — and it leaves the same token to ask
 * about.
 */
export interface RecoveryHoldOwner {
  /** Opens `token`, or answers what the source already holds for it. */
  acquire(token: string): Promise<RecoveryHoldReading>;
  /** What the source holds for `token`, without changing it. */
  inspect(token: string): Promise<RecoveryHoldReading>;
  /** Releases `token`: `complete` when the artifact is whole, `abandoned` when the operator gives the attempt up. */
  release(token: string, reason: 'complete' | 'abandoned'): Promise<RecoveryHoldReading>;
  /** The operator hold open on this source, whichever destination took it, or null. */
  open(): Promise<{ token: string; acquiredAt: number } | null>;
  /** The source this hold belongs to, as the destination records it, so another Deployment's hold is never adopted. */
  locator: string;
}

/**
 * What a source says about one hold token.
 *
 * `source` is the Deployment that answered, read in the same statement as the hold, and `null` when the source named
 * none. A destination captures and releases only under a reading that identifies its source; a `null` one refuses.
 */
export interface RecoveryHoldReading {
  state: 'open' | 'released' | 'absent' | 'other-holder';
  source: RecoveryHoldSource | null;
}

/** The Deployment a hold reading answers for, as a destination records it. */
export type RecoveryHoldSource = z.infer<typeof holdSourceSchema>;

/** Size and digest from the same bounded-memory read of a regular file. */
export async function fingerprintFile(file: string): Promise<z.infer<typeof fingerprintSchema>> {
  if (!fs.lstatSync(file).isFile()) throw new Error(`recovery content is not a regular file: ${file}`);
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) { hash.update(chunk); bytes += chunk.length; }
  return { sha256: hash.digest('hex'), bytes };
}

function sameFingerprint(actual: z.infer<typeof fingerprintSchema>, expected: z.infer<typeof fingerprintSchema>): boolean {
  return actual.sha256 === expected.sha256 && actual.bytes === expected.bytes;
}

function blobPath(root: string, key: string, complete: boolean): string {
  let directory = path.join(root, 'blobs');
  const parts = key.split('/');
  const filename = parts.pop()!;
  ensureContentDirectory(directory, complete);
  for (const part of parts) {
    directory = path.join(directory, part);
    ensureContentDirectory(directory, complete);
  }
  return path.join(directory, filename);
}

/** Publish only after the referenced bytes and their directory entry have been flushed. */
function syncFile(file: string): void {
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(file));
}

function writeManifest(root: string, manifest: RecoveryManifest): void {
  atomicWriteFileSync(path.join(root, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n', { mode: OWNER_FILE_MODE, durable: true });
}

function readManifest(root: string): RecoveryManifest | null {
  const file = path.join(root, MANIFEST_FILE);
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) throw new Error('recovery manifest must be a regular file');
  const held: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (typeof held === 'object' && held !== null && (held as { format?: unknown }).format === STAGING_FORMAT) {
    throw new Error(`${STAGING_FORMAT} is a staging, not a recovery artifact; materialize it first with \`myco server materialize --from <staging> --to <dir>\``);
  }
  return manifestSchema.parse(held);
}

/** Whether a backup destination already holds its database copy, so a run into it captures no snapshot. */
export function recoveryDatabaseHeld(destination: string): boolean {
  const status = readManifest(path.resolve(destination))?.status;
  return status === 'content' || status === 'complete';
}

/** Conservative snapshot acceptance boundary at the edge of the JSON safe-integer range. */
const SAFE_INTEGER_LIMIT = 9_007_199_254_740_992;

/**
 * Refuses a snapshot holding a number outside the contract Myco writes: an integer at or beyond the boundary in any
 * column, or a REAL in a column the snapshot's own schema declares with INTEGER affinity. Comparisons and counts run
 * inside SQLite, over schema-derived columns, without an absolute value.
 */
function refuseUnsafeNumbers(db: Database): void {
  const rows = <Row>(sql: string, parameter?: string): Row[] => {
    const statement = db.prepare(sql);
    try { return (parameter === undefined ? statement.all() : statement.all(parameter)) as Row[]; } finally { statement.finalize(); }
  };
  const tables = rows<{ name: string }>(
    "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT GLOB 'sqlite_stat*' ORDER BY name",
  );
  const findings: string[] = [];
  for (const { name } of tables) {
    const columns = rows<{ name: string; type: string }>('SELECT name, type FROM pragma_table_info(?)', name);
    if (columns.length === 0) continue;
    const counts = columns.map(({ name: column, type }) => {
      const held = quoteIdentifier(column);
      const unsafeInteger = `typeof(${held}) = 'integer' AND (${held} >= ${SAFE_INTEGER_LIMIT} OR ${held} <= -${SAFE_INTEGER_LIMIT})`;
      const storedReal = /INT/i.test(type) ? ` OR typeof(${held}) = 'real'` : '';
      return `COALESCE(SUM(CASE WHEN (${unsafeInteger})${storedReal} THEN 1 ELSE 0 END), 0) AS ${held}`;
    });
    const row = rows<Record<string, number>>(`SELECT ${counts.join(', ')} FROM ${quoteIdentifier(name)}`)[0]!;
    for (const { name: column } of columns) {
      const affected = row[column] ?? 0;
      if (affected > 0) findings.push(`${name}.${column} (${affected} row${affected === 1 ? '' : 's'})`);
    }
  }
  if (findings.length > 0) {
    throw new Error(`recovery snapshot holds numbers Myco does not write and a provider export cannot carry: ${findings.join(', ')}`
      + '. Investigate and correct these values at their source deliberately; capturing the snapshot again leaves them unchanged.');
  }
}

function snapshotReferences(schemaVersion: number) {
  const references = REGISTERED_BLOB_OBJECTS.blobHolders.map(ref=>({table:ref.table,sinceSchema:ref.sinceSchema,
      column:blobReferenceColumn(ref,'r'),scope:kindFilter(ref),label:referenceLabel(ref),onMissing:ref.onMissing}));
  if(schemaVersion<117)for(const field of ['blob','outputBlob'])references.push({
      table:'events',sinceSchema:75,column:eventPayloadFieldSql(field,'r.'),
      scope:" AND kind IN ('prompt','response','tool.use','tool.failure')",label:`events.payload.${field}`,onMissing:'report',
    });
  return references;
}

function openSnapshot(file: string, report?: (line: string) => void): Database {
  const db = new Database(file, { readonly: true, create: false });
  try {
    const integrity = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new Error('recovery database failed its integrity check');
    if (db.query('PRAGMA foreign_key_check').get() !== null) throw new Error('recovery database has broken foreign keys');
    refuseUnsafeNumbers(db);
    const schemaVersion = snapshotSchemaVersion(db);
    const references = snapshotReferences(schemaVersion);
    for (const ref of references) {
      if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(ref.table) === null) {
        if (schemaVersion >= ref.sinceSchema) throw new Error(`recovery database is missing reference table ${ref.table}`);
        continue;
      }
      if (ref.onMissing === 'report') continue;
      if (db.query(`SELECT 1 FROM ${ref.table} r WHERE ${ref.column} IS NOT NULL${ref.scope}
        AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.project_id = r.project_id AND b.key = ${ref.column}) LIMIT 1`).get() !== null) {
        throw new Error(`recovery database is missing a blob referenced by ${ref.label}`);
      }
    }
    if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'archive_bundles'").get() !== null) {
      if (db.query(`SELECT 1 FROM registered_content_proofs p LEFT JOIN blobs b
          ON b.project_id = p.project_id AND b.key = p.key
        WHERE b.key IS NULL OR b.generation IS NOT p.generation
          OR b.key IS NOT p.digest OR b.size IS NOT p.size OR p.durable <> 1 LIMIT 1`).get() !== null) {
        throw new Error('recovery database has a content proof inconsistent with its registered object');
      }
      if (db.query(`SELECT 1 FROM archive_bundles a WHERE a.version <> 1 OR a.digest IS NOT a.archive_key
        OR a.entry_count < 1 OR a.size < 1
        OR NOT EXISTS (SELECT 1 FROM events e WHERE e.project_id=a.project_id AND e.event_id=a.event_id
          AND e.session_id=a.session_id AND e.token_id=a.token_id AND e.envelope_hash=a.envelope_hash)
        OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p
          WHERE p.project_id=a.project_id AND p.key=a.archive_key AND p.source_kind='bundle'
            AND p.source_id=a.archive_key AND p.event_id=a.event_id AND p.envelope_hash=a.envelope_hash
            AND p.session_id=a.session_id AND p.digest=a.archive_key AND p.size=a.size AND p.durable=1)
        OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p
          WHERE p.project_id=a.project_id AND p.key=a.receipt_key AND p.source_kind='receipt'
            AND p.source_id='bundle:' || a.archive_key AND p.event_id=a.event_id
            AND p.envelope_hash=a.envelope_hash AND p.session_id=a.session_id
            AND p.digest=a.receipt_key AND p.durable=1) LIMIT 1`).get() !== null) {
        throw new Error('recovery database has an archive bundle without verified body and receipt');
      }
      const archivedEvents = db.prepare<{ payload: string; invalid_locator: number | null }, []>(`
        SELECT e.payload, (a.id IS NULL
          OR a.session_id IS NOT e.session_id OR a.token_id IS NOT e.token_id
          OR e.bundle_entry < 0 OR e.bundle_entry >= a.entry_count) AS invalid_locator
        FROM events e LEFT JOIN archive_bundles a ON a.project_id=e.project_id AND a.id=e.bundle_id
        WHERE e.payload_format='archived'`);
      try {
        for (const event of archivedEvents.iterate()) {
          if (event.invalid_locator) throw new Error('recovery database has an archived event without its source bundle');
          if (!isArchivedEventMetadata(event.payload)) throw new Error('recovery database has invalid archived event metadata');
        }
      } finally { archivedEvents.finalize(); }
      if (db.query(`SELECT 1 FROM raw_archive_refs r WHERE r.disposition = 'archived'
        AND (r.archive_key IS NULL OR r.receipt_key IS NULL OR r.digest IS NOT r.archive_key
          OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p WHERE p.project_id=r.project_id
            AND p.key=r.archive_key AND p.source_kind=r.source_kind AND p.source_id=r.source_id
            AND p.session_id=r.session_id AND p.digest=r.archive_key AND p.size=r.size AND p.durable=1)
          OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p WHERE p.project_id=r.project_id
            AND p.key=r.receipt_key AND p.source_kind='receipt'
            AND p.source_id=r.source_kind || ':' || r.source_id AND p.session_id=r.session_id
            AND p.digest=r.receipt_key AND p.durable=1)) LIMIT 1`).get() !== null) {
        throw new Error('recovery database has a raw archive without verified body and receipt');
      }

    }
    if (report !== undefined) reportRecoveryPackClosure(db, schemaVersion, report);
    return db;
  } catch (error) { db.close(); throw error; }
}

function snapshotSchemaVersion(db: Database): number {
  return Number(db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'version'").get()?.value);
}

function snapshotFacts(db: Database) {
  const deploymentId = db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'deployment_id'").get()?.value;
  const schemaVersion = snapshotSchemaVersion(db);
  if (!deploymentId || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > SERVER_SCHEMA_VERSION) {
    throw new Error('recovery database has no supported Deployment identity and schema');
  }
  const counts = db.query<{ blobCount: number; blobBytes: number }, []>('SELECT COUNT(*) AS blobCount, COALESCE(SUM(size), 0) AS blobBytes FROM blobs').get()!;
  const danglingEventBlobs = snapshotReferences(schemaVersion).flatMap(ref => {
    if (ref.onMissing !== 'report' || db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(ref.table) === null) return [];
    return db.query<{ kind: string; count: number }, []>(`SELECT r.kind,COUNT(*) count FROM ${ref.table} r
      WHERE ${ref.column} IS NOT NULL${ref.scope}
        AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.project_id=r.project_id AND b.key=${ref.column}) GROUP BY r.kind ORDER BY r.kind`).all()
      .map(row => ({ table: ref.table, column: ref.label, ...row }));
  });
  return { deploymentId, schemaVersion, ...counts, ...(danglingEventBlobs.length === 0 ? {} : { danglingEventBlobs }) };
}

function assertOwnedDirectory(root: string): void {
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true, mode: OWNER_DIRECTORY_MODE });
    syncDirectory(path.dirname(root));
  }
  if (!fs.lstatSync(root).isDirectory()) throw new Error('recovery destination must be a directory, not a symlink');
  const lock = path.join(root, LOCK_FILE);
  if (fs.existsSync(lock) && !fs.lstatSync(lock).isFile()) throw new Error('recovery lock must be a regular file');
  const holdRecords = [HOLD_FILE, HOLD_BOUND_FILE, `${HOLD_BOUND_FILE}.staging`];
  for (const name of holdRecords) {
    const record = path.join(root, name);
    if (fs.existsSync(record) && !fs.lstatSync(record).isFile()) throw new Error('recovery hold record must be a regular file');
  }
  if (!fs.existsSync(path.join(root, MANIFEST_FILE)) && fs.readdirSync(root).some((name) => name !== LOCK_FILE && !holdRecords.includes(name))) {
    throw new Error('recovery destination holds unrelated files; choose an empty directory');
  }
}

function ensureContentDirectory(directory: string, complete = false): void {
  if (!fs.existsSync(directory)) {
    if (complete) throw new Error(`completed recovery artifact is missing directory ${directory}`);
    fs.mkdirSync(directory, { mode: OWNER_DIRECTORY_MODE });
    syncDirectory(path.dirname(directory));
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new Error(`recovery content directory must not be a symlink: ${directory}`);
}

/**
 * What a destination records about the hold it took on its source.
 *
 * Two files, and neither is ever unlinked while it is the only record of a live hold:
 * - the intent, written once before the hold exists, carrying the token this destination will ever use. A crash right
 *   after it leaves a token that can be asked about; a crash right before it leaves no hold to lose.
 * - the bound receipt, written atomically once the source answered that this token is open, carrying the identity the
 *   source answered with. No snapshot is taken before it exists, so a resume always has something to compare.
 */
const holdIntentSchema = z.object({ token: z.string().uuid(), locator: z.string().min(1), createdAt: z.string().datetime() });
const holdSourceSchema = z.object({ deploymentId: z.string().min(1), schemaVersion: z.number().int().min(1) });
const holdBoundSchema = z.object({ token: z.string().uuid(), source: holdSourceSchema, boundAt: z.string().datetime() });
type RecoveryHoldIntent = z.infer<typeof holdIntentSchema>;
type RecoveryHoldBound = z.infer<typeof holdBoundSchema>;

/** Writes one new file so it survives a crash: exclusive, its bytes fsynced, then its directory. */
function durableFile(file: string, text: string): void {
  const fd = fs.openSync(file, 'wx', OWNER_FILE_MODE);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  syncDirectory(path.dirname(file));
}

/** Replaces a file in one step: a crash leaves the previous contents or the replacement in full, never a partial file. */
function durableReplace(file: string, text: string): void {
  const staged = `${file}.staging`;
  fs.rmSync(staged, { force: true });
  const fd = fs.openSync(staged, 'wx', OWNER_FILE_MODE);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(staged, file);
  syncDirectory(path.dirname(file));
}

function readHoldFile<T>(root: string, name: string, schema: { parse(value: unknown): T }): T | null {
  const file = path.join(root, name);
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) throw new Error(`recovery hold record must be a regular file: ${name}`);
  return schema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}
const readHoldIntent = (root: string): RecoveryHoldIntent | null => readHoldFile(root, HOLD_FILE, holdIntentSchema);
const readHoldBound = (root: string): RecoveryHoldBound | null => readHoldFile(root, HOLD_BOUND_FILE, holdBoundSchema);

/** How many times one step is tried, and how long to wait before each retry: `backoffMs[n]` precedes attempt n + 2. */
export interface RetryBound { attempts: number; backoffMs: readonly number[] }

/**
 * What a backup retries before it gives up.
 *
 * - `objectReads`: one object's read and store, retried only on a transient failure (`transientReadFailure`): a
 *   timeout, a reset or refused connection, or an HTTP 5xx or 429. Cloudflare pre-header connection failures and
 *   response timeouts use one elapsed network budget across this object's attempts; its exhaustion is terminal here.
 *   A missing object, a refused credential, a size or digest mismatch and a local disk error fail at once. The waits
 *   between this loop's attempts add up to a little under two minutes.
 * - `holdReads`: the reads that settle one hold question by its token, with a wait before each read after the first.
 * - `holdRounds`: how many times a hold question is asked again after its reads all went unanswered, or after the
 *   source answered a token this backup is opening absent. An opening round writes the same token again, which the
 *   source opens at most once, so a retry never takes a second hold; a resume's round only reads.
 * - `snapshots`: the whole database snapshot, captured again from an emptied work directory, only on a transient
 *   failure (`transientReadFailure`). Within one run, one count spans every step of the capture, and capturing again
 *   does not reset it; a later run starts its own count. The waits add up to a little over three minutes, so a provider
 *   API outage of a few minutes is ridden out inside one run.
 */
export interface RecoveryRetryPolicy { objectReads: RetryBound; holdReads: RetryBound; holdRounds: RetryBound; snapshots: RetryBound }
export const RECOVERY_RETRY: RecoveryRetryPolicy = {
  objectReads: { attempts: 6, backoffMs: [2_000, 5_000, 15_000, 30_000, 60_000] },
  holdReads: { attempts: 3, backoffMs: [2_000, 5_000] },
  holdRounds: { attempts: 3, backoffMs: [5_000, 15_000] },
  snapshots: { attempts: 4, backoffMs: [15_000, 60_000, 120_000] },
};

const backoff = (bound: RetryBound, attempt: number): number => bound.backoffMs[Math.min(attempt - 1, bound.backoffMs.length - 1)] ?? 0;
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** A failure's message on one line, short enough for a progress report: its start, and its end, where a cause is said. */
const briefly = (error: unknown): string => {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
  return text.length > 240 ? `${text.slice(0, 80)} ... ${text.slice(-155)}` : text;
};
const described = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** What a refusal adds when the source refused the account or its credential on the last attempt, or nothing. */
const accountRefusal = (error: unknown): string => {
  const code = refusedAccountCode(error);
  return code === null ? '' : `; the source refused this account (code ${code}), so the credential or the account may be wrong`;
};

async function retryRecoveryObject<T>(
  action: () => Promise<T>, options: { key: string; verb: 'Reading' | 'Copying'; bound: RetryBound; report: (line: string) => void; failure: (error: unknown, attempt: number) => unknown },
): Promise<T> {
  const { key, verb, bound, report, failure } = options;
  for (let attempt = 1; ; attempt += 1) {
    try { return await action(); }
    catch (error) {
      if (!transientReadFailure(error) || attempt >= bound.attempts) throw failure(error, attempt);
      const wait = backoff(bound, attempt);
      report(`${verb} ${key} failed (${briefly(error)}); trying again in ${Math.round(wait / 1000)} s (attempt ${attempt + 1} of ${bound.attempts})`);
      await pause(wait);
    }
  }
}

/**
 * How long the reads of one round may take together.
 *
 * Every owner operation answers or throws inside a window of its own — the hosted one kills its Wrangler child at
 * `D1_STATEMENT_TIMEOUT_MS`, the native one holds a bounded local read — so this bounds the sequence, not the awaits
 * inside it. Nothing here races an await it cannot stop: a mutation left running would keep opening or releasing a
 * hold no caller is waiting on.
 */
const HOLD_RECONCILE_MS = 180_000;

/** A hold question the source did not answer in any read of a round. */
class HoldUnanswered extends Error {}

/**
 * Asks the source about `token` until it answers, and answers what it says. A write whose answer was lost is exactly
 * this case: the statement may well have landed, so the token is asked about rather than replaced.
 */
async function reconcile(owner: RecoveryHoldOwner, token: string, report: (line: string) => void, reads: RetryBound): Promise<RecoveryHoldReading> {
  const deadline = Date.now() + HOLD_RECONCILE_MS;
  let last: unknown = new Error(`no attempt to read this backup's recovery hold was left inside ${Math.round(HOLD_RECONCILE_MS / 1000)} s`);
  for (let attempt = 1; attempt <= reads.attempts && Date.now() < deadline; attempt += 1) {
    if (attempt > 1) await pause(backoff(reads, attempt - 1));
    try {
      return await owner.inspect(token);
    } catch (error) {
      last = error;
      report(`The source did not answer about this backup's recovery hold (read ${attempt} of ${reads.attempts}): ${briefly(error)}`);
    }
  }
  throw new HoldUnanswered(`the source did not answer about this backup's recovery hold: ${described(last)}`, { cause: last });
}

/** The refusal for a hold question no round answered, naming how many rounds were asked. */
const unanswered = (error: unknown, rounds: number): Error => {
  const refused = accountRefusal(error);
  if (rounds === 1 && refused === '') return error as Error;
  const tries = rounds === 1 ? '' : ` after ${rounds} attempts`;
  return new Error(`the source did not answer about this backup's recovery hold${tries}: ${described((error as Error).cause ?? error)}${refused}`, { cause: error });
};

/** What the source holds for `token`, read again in later rounds while no read of a round is answered. */
async function readHold(owner: RecoveryHoldOwner, token: string, report: (line: string) => void, retry: RecoveryRetryPolicy): Promise<RecoveryHoldReading> {
  for (let round = 1; ; round += 1) {
    try {
      return await reconcile(owner, token, report, retry.holdReads);
    } catch (error) {
      if (!(error instanceof HoldUnanswered)) throw error;
      if (round >= retry.holdRounds.attempts) throw unanswered(error, round);
      const wait = backoff(retry.holdRounds, round);
      report(`Asking about this backup's recovery hold again in ${Math.round(wait / 1000)} s (attempt ${round + 1} of ${retry.holdRounds.attempts})`);
      await pause(wait);
    }
  }
}

/** The operator hold a source holds under another token, which keeps this one from opening: one observed, none, or a read that failed. */
type ConflictingHold = { state: 'observed'; token: string; acquiredAt: number } | { state: 'absent' } | { state: 'unavailable' };

/** The one read of that hold. A read that failed is its own answer, never "none". */
async function conflictingHold(owner: RecoveryHoldOwner, token: string): Promise<ConflictingHold> {
  try {
    const open = await owner.open();
    return open !== null && open.token !== token ? { state: 'observed', ...open } : { state: 'absent' };
  } catch {
    return { state: 'unavailable' };
  }
}

/**
 * Opens `token` and answers what the source holds for it, whether or not the write itself answered.
 *
 * A write that failed or answered nothing is read back by the same token. A round whose reads all went unanswered, or
 * that the source answered absent, writes the same token again, up to `holdRounds` writes: the write may not have
 * reached the source, or may land after the read, and asking for the same token again opens it at most once. An
 * absent token while another operator hold is open refuses at once and names that hold, since a source holds one at a
 * time. Any other answer is returned at once.
 */
async function openAndReconcile(
  owner: RecoveryHoldOwner, token: string, report: (line: string) => void, retry: RecoveryRetryPolicy, target: RecoverySource['target'],
): Promise<RecoveryHoldReading & { attempts: number; otherHoldUnreadable: boolean }> {
  const bound = retry.holdRounds;
  let otherHoldUnreadable = false;
  for (let attempt = 1; ; attempt += 1) {
    let answered: RecoveryHoldReading | null = null;
    try {
      answered = await owner.acquire(token);
    } catch (error) {
      report(`The recovery hold write did not answer (${briefly(error)}); reading the same token back rather than taking another hold`);
    }
    let reading: RecoveryHoldReading;
    try {
      reading = answered !== null && answered.state === 'open' ? answered : await reconcile(owner, token, report, retry.holdReads);
    } catch (error) {
      if (!(error instanceof HoldUnanswered)) throw error;
      if (attempt >= bound.attempts) throw unanswered(error, attempt);
      const wait = backoff(bound, attempt);
      report(`Asking the source to open this backup's recovery hold again, by the same token, in ${Math.round(wait / 1000)} s (attempt ${attempt + 1} of ${bound.attempts})`);
      await pause(wait);
      continue;
    }
    if (reading.state === 'absent') {
      const other = await conflictingHold(owner, token);
      otherHoldUnreadable = other.state === 'unavailable';
      if (otherHoldUnreadable) {
        report('The source did not answer whether another backup holds its recovery hold open');
      }
      if (other.state === 'observed') {
        throw new Error(`another backup's recovery hold ${other.token} has been open on the source since ${new Date(other.acquiredAt).toISOString()}, `
          + 'and a source holds one at a time; nothing was captured. Run that backup again to complete it, or give it up with '
          + `\`myco server recovery-hold --token ${other.token} --abandon --target ${target}\``);
      }
    }
    if (reading.state !== 'absent' || attempt >= bound.attempts) return { ...reading, attempts: attempt, otherHoldUnreadable };
    const wait = backoff(bound, attempt);
    report(`The source answers this backup's recovery hold absent; asking for the same token again in ${Math.round(wait / 1000)} s (attempt ${attempt + 1} of ${bound.attempts})`);
    await pause(wait);
  }
}

/** The refusal for a hold the source would not open, naming how many writes were sent. */
function notOpened(reading: RecoveryHoldReading & { attempts: number; otherHoldUnreadable: boolean }): Error {
  const tries = reading.attempts === 1 ? '' : ` after ${reading.attempts} attempts`;
  const unread = reading.otherHoldUnreadable ? '; the source did not answer whether another backup holds it open' : '';
  return new Error(`recovery hold was not opened on the source (${reading.state})${tries}; nothing was captured${unread}`);
}

/**
 * The Deployment a reading names, or a refusal.
 *
 * The one validator for every identity this file acts on: a source that answers nothing, or answers a shape this code
 * cannot read, is refused in every branch.
 */
function answeredSource(reading: RecoveryHoldReading): RecoveryHoldSource {
  const named = holdSourceSchema.safeParse(reading.source);
  if (!named.success) throw new Error('the source did not identify the Deployment its recovery hold belongs to; capture into a new directory');
  return named.data;
}

/** Binds this destination to the identity the source answered with, once, before anything is captured under it. */
function bindHold(root: string, token: string, reading: RecoveryHoldReading): RecoveryHoldBound {
  const bound: RecoveryHoldBound = { token, source: answeredSource(reading), boundAt: new Date().toISOString() };
  durableReplace(path.join(root, HOLD_BOUND_FILE), `${JSON.stringify(bound, null, 2)}\n`);
  return bound;
}

/** The identity a source answers with now, held to the one this destination bound. */
function assertBoundIdentity(bound: RecoveryHoldBound, reading: RecoveryHoldReading): void {
  const answered = answeredSource(reading);
  if (answered.deploymentId !== bound.source.deploymentId || answered.schemaVersion !== bound.source.schemaVersion) {
    throw new Error('the source is no longer the Deployment this backup was bound to; capture into a new directory');
  }
}

/**
 * The captured database is the Deployment this destination was admitted to hold, and carries this backup's hold.
 *
 * The snapshot's own hold row decides: exactly this destination's token, `holder = 'operator'`, `released_at IS NULL`,
 * alongside the Deployment and schema version the receipt bound. The row is frozen in the copy, so the same check
 * holds for the initial capture, every resume and the completed artifact. A live reading admits the hold before
 * anything is captured; it says nothing about bytes already taken.
 */
function assertSnapshotHold(db: Database, facts: { deploymentId: string; schemaVersion: number }, held: { token: string; bound: RecoveryHoldBound } | null): void {
  if (held === null) return;
  if (facts.deploymentId !== held.bound.source.deploymentId || facts.schemaVersion !== held.bound.source.schemaVersion) {
    throw new Error('this snapshot is not of the Deployment its recovery hold was bound to; capture into a new directory');
  }
  const row = db.query<{ holder: string | null; released_at: number | null }, [string]>(
    'SELECT holder, released_at FROM recovery_holds WHERE token = ?').get(held.token) ?? null;
  if (row === null) throw new Error("this snapshot carries no recovery hold of this backup's own token; capture into a new directory");
  if (row.holder !== 'operator') throw new Error("this snapshot's own recovery hold is not an operator hold; capture into a new directory");
  if (row.released_at !== null) throw new Error("this snapshot was taken after its own recovery hold was released; capture into a new directory");
}

/**
 * The hold that protects this destination's snapshot, in whatever state the destination is in:
 * - no record and no snapshot: record the intent, open the hold, read it back, and bind the identity it answered with;
 * - a record and an open hold: adopt it, once the source still answers the identity this destination bound. A hold
 *   adopted with no bound identity yet binds one now, and only while no snapshot exists;
 * - a record whose hold is absent and no snapshot yet: open the same token again, which is why the record comes first;
 * - a record whose hold is gone, released, or another holder's, with a snapshot already taken: refuse. Deletions may
 *   have run, so this snapshot cannot be completed, and a new directory is the answer. A hold is never reopened over a
 *   saved snapshot, and an identity is never bound after one;
 * - a completed artifact: nothing is captured, and the hold is only read, so the artifact can be verified as it stands.
 *
 * A receipt this destination already wrote decides before anything is opened or captured, and again on the answer the
 * source gives: whatever state the hold is in, a source that does not answer the bound identity is a different
 * Deployment, and the receipt is never rewritten to make one fit. What the capture itself is held to is the hold row
 * the snapshot carries, which is checked where the snapshot is read.
 */
async function heldForSnapshot(
  root: string, owner: RecoveryHoldOwner, snapshotTaken: boolean, complete: boolean, report: (line: string) => void,
  retry: RecoveryRetryPolicy, target: RecoverySource['target'],
): Promise<{ token: string; bound: RecoveryHoldBound } | null> {
  const recorded = readHoldIntent(root);
  if (recorded !== null && recorded.locator !== owner.locator) throw new Error('recovery destination holds a recovery hold of another Deployment');
  const bound = readHoldBound(root);
  if (bound !== null && recorded !== null && bound.token !== recorded.token) throw new Error("recovery destination's recovery hold records disagree; capture into a new directory");
  if (complete) return recorded === null || bound === null ? null : { token: recorded.token, bound };
  if (recorded === null) {
    if (snapshotTaken) throw new Error('recovery destination holds a snapshot taken with no recovery hold; capture into a new directory');
    const token = crypto.randomUUID();
    durableFile(path.join(root, HOLD_FILE), `${JSON.stringify({ token, locator: owner.locator, createdAt: new Date().toISOString() } satisfies RecoveryHoldIntent, null, 2)}\n`);
    const reading = await openAndReconcile(owner, token, report, retry, target);
    if (reading.state !== 'open') throw notOpened(reading);
    report('Holding every object this snapshot names on the source until the artifact completes');
    return { token, bound: bindHold(root, token, reading) };
  }
  const reading = await readHold(owner, recorded.token, report, retry);
  if (bound !== null) assertBoundIdentity(bound, reading);
  if (reading.state === 'open') {
    if (bound !== null) {
      report('Resuming under the recovery hold this destination already took');
      return { token: recorded.token, bound };
    }
    // The hold exists but its identity was never bound: a write whose answer was lost. Binding is only safe before a
    // snapshot, because a snapshot taken under an unbound hold cannot be held to any identity afterwards.
    if (snapshotTaken) throw new Error('this destination holds a snapshot taken before its recovery hold was bound to a source; capture into a new directory');
    return { token: recorded.token, bound: bindHold(root, recorded.token, reading) };
  }
  if (snapshotTaken) throw new Error(`the recovery hold protecting this snapshot is ${reading.state}; capture into a new directory`);
  if (reading.state !== 'absent') throw new Error(`this destination's recovery hold is ${reading.state}; capture into a new directory`);
  const reopened = await openAndReconcile(owner, recorded.token, report, retry, target);
  if (reopened.state !== 'open') throw notOpened(reopened);
  if (bound !== null) {
    assertBoundIdentity(bound, reopened);
    return { token: recorded.token, bound };
  }
  return { token: recorded.token, bound: bindHold(root, recorded.token, reopened) };
}

/** What became of the hold a completed artifact no longer needs. */
export type RecoveryHoldOutcome = { released: true } | { released: false; state: RecoveryHoldReading['state'] | 'unanswered'; reason: string };

/**
 * Releases the hold a completed artifact no longer needs. The artifact is already whole and verified by the time this
 * runs, so an unresolved release never unmakes it: it is reported as unresolved, and running the same command again, or
 * `myco server recovery-hold`, reconciles the same token.
 */
async function releaseHeld(
  owner: RecoveryHoldOwner, held: { token: string; bound: RecoveryHoldBound }, report: (line: string) => void, retry: RecoveryRetryPolicy,
): Promise<RecoveryHoldOutcome> {
  const before = await reconcile(owner, held.token, report, retry.holdReads).catch((error: unknown) => error as Error);
  if (before instanceof Error) return { released: false, state: 'unanswered', reason: before.message };
  if (before.state === 'released') return { released: true };
  if (before.state !== 'open') return { released: false, state: before.state, reason: `the source answered ${before.state} for this backup's recovery hold` };
  try {
    assertBoundIdentity(held.bound, before);
  } catch (error) {
    return { released: false, state: before.state, reason: (error as Error).message };
  }
  let answered: RecoveryHoldReading | null = null;
  try {
    answered = await owner.release(held.token, 'complete');
  } catch {
    report('The recovery hold release did not answer; reading the same token back');
  }
  const after = answered !== null && answered.state === 'released' ? answered : await reconcile(owner, held.token, report, retry.holdReads).catch((error: unknown) => error as Error);
  if (after instanceof Error) return { released: false, state: 'unanswered', reason: after.message };
  if (after.state === 'released') return { released: true };
  return { released: false, state: after.state, reason: `the source still answers ${after.state} for this backup's recovery hold` };
}

/** What the backup in `destination` holds on its source, read without changing either. */
export async function recoveryHoldOfDestination(destination: string, owner: RecoveryHoldOwner): Promise<{ token: string; state: RecoveryHoldReading['state']; bound: boolean; sourceMatchesBinding: boolean }> {
  const root = path.resolve(destination);
  const recorded = readHoldIntent(root);
  if (recorded === null) throw new Error('this recovery destination recorded no recovery hold');
  if (recorded.locator !== owner.locator) throw new Error('this recovery destination recorded a recovery hold of another Deployment');
  const bound = readHoldBound(root);
  const reading = await owner.inspect(recorded.token);
  return {
    token: recorded.token,
    state: reading.state,
    bound: bound !== null,
    sourceMatchesBinding: bound === null ? false
      : reading.source?.deploymentId === bound.source.deploymentId && reading.source.schemaVersion === bound.source.schemaVersion,
  };
}

/**
 * Gives up the hold a destination took, releasing exactly the token it recorded. A producer's hold is never released
 * here: the source refuses it, and so does this. An unanswered release is reconciled by reading the same token back.
 */
export async function abandonRecoveryHold(destination: string, owner: RecoveryHoldOwner, report: (line: string) => void = () => {}): Promise<{ token: string; state: RecoveryHoldReading['state'] }> {
  const root = path.resolve(destination);
  const recorded = readHoldIntent(root);
  if (recorded === null) throw new Error('this recovery destination recorded no recovery hold');
  if (recorded.locator !== owner.locator) throw new Error('this recovery destination recorded a recovery hold of another Deployment');
  let answered: RecoveryHoldReading | null = null;
  try {
    answered = await owner.release(recorded.token, 'abandoned');
  } catch {
    report('The recovery hold release did not answer; reading the same token back');
  }
  const after = answered !== null && answered.state === 'released' ? answered : await reconcile(owner, recorded.token, report, RECOVERY_RETRY.holdReads);
  return { token: recorded.token, state: after.state };
}

/**
 * `body`, read through a reader the copy loop keeps, so a store that fails while it holds the stream it was given can
 * still have the source's read ended: the source's request is released as soon as its bytes can no longer land.
 */
function readerKept(body: ReadableStream<Uint8Array>): { stream: ReadableStream<Uint8Array>; end(reason: unknown): Promise<void> } {
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  return { stream, end: (reason) => reader.cancel(reason).catch(() => {}) };
}

/**
 * The database snapshot, captured into `incoming` inside a work directory emptied before every attempt, so no attempt
 * reads a file an earlier one left behind. An attempt is the adapter's whole capture, so whatever it compares is read
 * inside that one attempt. A transient failure is captured again after `bound`'s wait, up to its attempts; any other
 * failure ends the capture at once.
 */
async function captureSnapshot(
  adapter: RecoveryAdapter, incoming: string, workDir: string, report: (line: string) => void, bound: RetryBound, holdToken: string | null,
): Promise<RecoverySnapshot> {
  for (let attempt = 1; ; attempt += 1) {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.mkdirSync(workDir, { mode: OWNER_DIRECTORY_MODE });
    try {
      return await adapter.snapshot(incoming, workDir, holdToken);
    } catch (error) {
      if (!transientReadFailure(error) || attempt >= bound.attempts) {
        if (attempt === 1 && accountRefusal(error) === '') throw error;
        const tries = attempt === 1 ? '' : ` after ${attempt} attempts`;
        throw new Error(`the database snapshot was not captured${tries}: ${described(error)}${accountRefusal(error)}`, { cause: error });
      }
      const wait = backoff(bound, attempt);
      report(`Capturing the database snapshot failed (${briefly(error)}); starting it again in ${Math.round(wait / 1000)} s (attempt ${attempt + 1} of ${bound.attempts})`);
      await pause(wait);
    }
  }
}

/**
 * A capture refused before it read anything, so the hold opened for it protects nothing yet: its source said no
 * snapshot may be taken now (another export holds the database, say). The hold is released as abandoned rather than
 * left open, where it would defer the source's own backups and its deletions for nothing.
 */
export class CaptureRefusedBeforeSnapshot extends Error {}

/** Whether `error`, or a failure it carries, is a capture refused before it read anything. */
function refusedBeforeSnapshot(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; depth <= 3 && current instanceof Error; current = current.cause, depth += 1) {
    if (current instanceof CaptureRefusedBeforeSnapshot) return true;
  }
  return false;
}

/**
 * Give up the hold of a capture refused before its snapshot, and say so on the refusal. Released, the destination's
 * hold records go too, so the next run opens a hold of its own; unreleased, the refusal names the command that gives
 * the hold up.
 */
async function releaseRefusedHold(root: string, owner: RecoveryHoldOwner, report: (line: string) => void, target: RecoverySource['target'], error: Error): Promise<Error> {
  const token = readHoldIntent(root)?.token ?? null;
  const released = await abandonRecoveryHold(root, owner, report).then((answered) => answered.state === 'released', () => false);
  if (released) {
    for (const name of [HOLD_FILE, HOLD_BOUND_FILE, `${HOLD_BOUND_FILE}.staging`]) fs.rmSync(path.join(root, name), { force: true });
    syncDirectory(root);
    return new Error(`${error.message}; this backup's recovery hold was released, since it protected nothing yet`, { cause: error });
  }
  return new Error(`${error.message}; this backup's recovery hold${token === null ? '' : ` ${token}`} is still open, and defers the source's own backups while it is: `
    + `give it up with \`myco server recovery-hold${token === null ? '' : ` --token ${token}`} --abandon --target ${target}\``, { cause: error });
}

function checkedCopyConcurrency(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Recovery object read concurrency must be a positive safe integer');
  return value;
}

/** Pull from one inventory, then drain the active copies before releasing it or reporting the first failure. */
async function copyRecoveryContent<T>(
  objects: Iterable<T>, total: number, copy: (object: T) => Promise<unknown>,
  report: ((processed: number) => void) | undefined, now: () => number, readConcurrency: number,
): Promise<void> {
  const cursor = objects[Symbol.iterator]();
  let processed = 0;
  let reportedAt = now();
  let failure: { error: unknown } | undefined;
  if (total > 0) report?.(0);
  const worker = async (): Promise<void> => {
    try {
      while (failure === undefined) {
        const next = cursor.next();
        if (next.done) return;
        await copy(next.value);
        processed += 1;
        if (report !== undefined) {
          const at = now();
          if (processed === total || processed % OBJECT_COPY_REPORT_INTERVAL === 0 || at - reportedAt >= RECOVERY_OBJECT_PROGRESS_INTERVAL_MS) {
            report(processed);
            reportedAt = at;
          }
        }
      }
    } catch (error) {
      failure ??= { error };
    }
  };
  // Even an empty inventory validates its source when the cursor is first advanced.
  const workers = Math.min(Math.max(total, 1), readConcurrency);
  await Promise.all(Array.from({ length: workers }, worker));
  try { cursor.return?.(); } finally { if (failure !== undefined) throw failure.error; }
}

/** One writer owns snapshot publication, content verification and the final completion manifest on both targets. */
async function writeRecoveryBundle(
  destination: string, adapter: RecoveryAdapter, report: (line: string) => void, seed?: RecoveryManifest, retry: RecoveryRetryPolicy = RECOVERY_RETRY,
): Promise<RecoveryManifest> {
  const readConcurrency = checkedCopyConcurrency(adapter.readConcurrency ?? RECOVERY_OBJECT_COPY_CONCURRENCY);
  const root = path.resolve(destination);
  assertOwnedDirectory(root);
  const held = LifecycleLock.acquire(path.join(root, LOCK_FILE), { command: 'myco server backup' });
  if (!held.acquired) throw new Error('another backup owns this recovery destination');
  try {
    assertOwnedDirectory(root);
    fs.chmodSync(root, OWNER_DIRECTORY_MODE);
    let manifest = readManifest(root);
    if (manifest !== null && (manifest.source.target !== adapter.source.target || manifest.source.locator !== adapter.source.locator)) {
      throw new Error('recovery destination belongs to another Deployment');
    }
    if (manifest !== null && manifest.source.receipt !== adapter.source.receipt) {
      throw new Error('recovery destination holds a different snapshot of this Deployment');
    }
    if (seed !== undefined && manifest?.snapshot !== undefined
      && (JSON.stringify(manifest.snapshot) !== JSON.stringify(seed.snapshot)
        || JSON.stringify(manifest.format === 'myco-recovery/2' ? manifest.backupObjects : [])
          !== JSON.stringify(seed.format === 'myco-recovery/2' ? seed.backupObjects : [])
        || (manifest.format === 'myco-recovery/2' && manifest.uncopiedObjects !== undefined
          && JSON.stringify(manifest.uncopiedObjects) !== JSON.stringify(seed.format === 'myco-recovery/2' ? seed.uncopiedObjects ?? [] : [])))) {
      throw new Error('recovery copy belongs to a different source snapshot');
    }
    if (manifest === null) {
      manifest = { format: 'myco-recovery/2', source: sourceSchema.parse(adapter.source), startedAt: new Date().toISOString(), status: 'snapshot',
        backupObjects: seed?.format === 'myco-recovery/2' ? [...seed.backupObjects] : [],
        ...(seed === undefined ? {} : { snapshot: seed.snapshot }),
        uncopiedObjects: seed?.format === 'myco-recovery/2' ? seed.uncopiedObjects : undefined };
      writeManifest(root, manifest);
    }
    const databasePath = path.join(root, DATABASE_FILE);
    const workDir = path.join(root, SNAPSHOT_DIRECTORY);
    // The source's hold comes before the snapshot: every object the snapshot names is protected from deletion until
    // this artifact holds its own copy. A destination whose hold is gone with a snapshot already taken refuses here.
    const held = adapter.hold === undefined
      ? null
      : await heldForSnapshot(root, adapter.hold, manifest.status !== 'snapshot', manifest.status === 'complete', report, retry, adapter.source.target);
    if (manifest.status === 'snapshot') {
      report('Capturing the database snapshot');
      const incoming = path.join(workDir, DATABASE_FILE);
      let captured: RecoverySnapshot;
      try {
        captured = await captureSnapshot(adapter, incoming, workDir, report, retry.snapshots, held?.token ?? null);
      } catch (error) {
        if (held !== null && adapter.hold !== undefined && error instanceof Error && refusedBeforeSnapshot(error)) {
          throw await releaseRefusedHold(root, adapter.hold, report, adapter.source.target, error);
        }
        throw error;
      }
      const db = openSnapshot(incoming);
      let facts;
      try {
        facts = snapshotFacts(db);
        assertSnapshotHold(db, facts, held);
      } finally { db.close(); }
      const snapshot = snapshotSchema.parse({ ...captured, ...facts, database: await fingerprintFile(incoming), capturedAt: seed?.snapshot?.capturedAt ?? new Date().toISOString() });
      fs.chmodSync(incoming, OWNER_FILE_MODE);
      syncFile(incoming);
      fs.renameSync(incoming, databasePath);
      syncFile(databasePath);
      manifest = manifest.format === 'myco-recovery/2'
        ? { ...manifest, status: 'content', snapshot, uncopiedObjects: captured.uncopiedObjects ?? manifest.uncopiedObjects ?? [] }
        : { ...manifest, status: 'content', snapshot };
      writeManifest(root, manifest);
    }
    const snapshot = manifest.snapshot!;
    if (!sameFingerprint(await fingerprintFile(databasePath), snapshot.database)) throw new Error('recovery database no longer matches its manifest');
    const store = diskBlobStore(path.join(root, 'blobs'));
    ensureContentDirectory(workDir);
    ensureContentDirectory(path.join(root, 'blobs'), manifest.status === 'complete');
    const db = openSnapshot(databasePath, report);
    try {
      const facts = snapshotFacts(db);
      if (facts.deploymentId !== snapshot.deploymentId || facts.schemaVersion !== snapshot.schemaVersion
        || facts.blobCount !== snapshot.blobCount || facts.blobBytes !== snapshot.blobBytes) throw new Error('recovery manifest does not describe its database');
      assertSnapshotHold(db, facts, held);
      if (facts.danglingEventBlobs !== undefined) {
        manifest = { ...manifest, snapshot: { ...snapshot, danglingEventBlobs: facts.danglingEventBlobs } };
        writeManifest(root, manifest);
        const missing = facts.danglingEventBlobs.reduce((sum, row) => sum + row.count, 0);
        report(`${missing} retained event references have missing content; their rows and reference counts are preserved in this artifact.`);
      }
      const complete = manifest.status === 'complete';
      /**
       * One object read from the source and stored, retried on a transient failure. The store publishes an object under
       * its key only once every byte arrived and its digest holds, so a failed attempt leaves nothing a retry or a later
       * resume would accept.
       */
      const readAndStore = (blob: RecoverySourceObject): Promise<{ size: number }> => retryRecoveryObject(async () => {
        let body: ReturnType<typeof readerKept> | undefined;
        try {
          const source = await adapter.blob(blob, workDir);
          if (source === null) throw new MissingRecoverySourceObject(`source Deployment is missing recovery object ${blob.key}`);
          body = readerKept(source);
          return await store.put(blob.key, body.stream, blob.sha256 === null ? undefined : { sha256: blob.sha256 });
        } catch (error) {
          await body?.end(error);
          throw error;
        }
      }, {
        key: blob.key, verb: 'Reading', bound: retry.objectReads, report,
        failure: (error, attempt) => {
          if (error instanceof MissingRecoverySourceObject) return error;
          const tries = attempt === 1 ? '' : ` after ${attempt} attempts`;
          return new Error(`recovery object ${blob.key} was not stored${tries}: ${described(error)}`, { cause: error });
        },
      });
      const copyObject = async (blob: RecoverySourceObject): Promise<RecoveryBlob> => {
        const file = blobPath(root, blob.key, complete);
        const existing = fs.lstatSync(file, { throwIfNoEntry: false });
        if (existing !== undefined) {
          if (!existing.isFile()) throw new Error(`recovery object must be a regular file: ${blob.key}`);
          const held = await fingerprintFile(file);
          if (blob.sha256 !== null && matchesInventoryObject(blob, held)) return { key: blob.key, ...held };
          if (complete) throw new Error(`completed recovery blob no longer matches its manifest: ${blob.key}`);
          await store.delete(blob.key);
        }
        if (complete) throw new Error(`completed recovery artifact is missing blob ${blob.key}`);
        const stored = await readAndStore(blob);
        if (blob.bytes !== null && stored.size !== blob.bytes) {
          await store.delete(blob.key);
          throw new Error(`recovery blob has an unexpected size: ${blob.key}`);
        }
        fs.chmodSync(file, OWNER_FILE_MODE);
        syncFile(file);
        return { key: blob.key, sha256: blob.sha256 ?? (await fingerprintFile(file)).sha256, bytes: stored.size };
      };
      const objects = directObjects(db);
      const expected = new Map(objects.map(object => [object.key, object]));
      if (expected.size !== objects.length) throw new Error('recovery object coverage has duplicate catalogued keys');
      const backups = objects.filter(object => object.key.startsWith(BACKUP_KEY_PREFIX));
      const receipts = manifest.format === 'myco-recovery/2' ? new Map(manifest.backupObjects.map(receipt => [receipt.key, receipt])) : null;
      if (receipts !== null && manifest.format === 'myco-recovery/2') {
        if (receipts.size !== manifest.backupObjects.length
          || [...receipts].some(([key, receipt]) => {
            const object = expected.get(key);
            return object === undefined || !matchesInventoryObject(object, receipt);
          })) {
          throw new Error('recovery object coverage does not match its database');
        }
        const undigested = backups.filter(object => object.sha256 === null).length;
        if (undigested > 0) {
          report(`${undigested} catalogued backup object${undigested === 1 ? ' has' : 's have'} no digest recorded at creation; ${undigested === 1 ? 'its copy is' : 'their copies are'} checked by size only`);
        }
      } else if (objects.length > 0) {
        throw new Error(`legacy artifact lacks recovery object coverage for ${objects[0]!.key}; capture a new recovery artifact`);
      }
      const progressNow = adapter.progressNow ?? (() => performance.now());
      const copyProgress = (label: string, total: number) => complete ? undefined
        : (processed: number) => report(`Copying ${label} ${processed} of ${total}`);
      /** A copy that stops leaves a destination the same command continues; its operator is told so where it stops. */
      const continuable = (copy: Promise<void>): Promise<void> => copy.catch((error: unknown) => {
        if (!complete) report(BACKUP_COPY_STOPPED_NOTICE);
        throw error;
      });
      await continuable(copyRecoveryContent(registeredObjects(db), snapshot.blobCount, copyObject,
        copyProgress('blob', snapshot.blobCount), progressNow, readConcurrency));
      await verifyCopiedBundleEntries(db,store);
      if (manifest.format === 'myco-recovery/2' && receipts !== null) {
        const catalogued = manifest;
        const omissions = new Map(recoveryOmissions(expected, new Set(receipts.keys()), catalogued.uncopiedObjects, complete)
          .map(omission => [omission.key, omission]));
        const label = backups.length === objects.length ? 'catalogued backup' : 'stored object';
        await continuable(copyRecoveryContent(objects, objects.length, async object => {
          const omitted = omissions.get(object.key);
          if (omitted !== undefined) {
            if (seed === undefined) report(reportRecoveryOmission(omitted));
            return;
          }
          const receipt = receipts.get(object.key);
          try {
            const copied = await copyObject(receipt === undefined ? object : { ...object, ...receipt });
            if (receipt === undefined) {
              catalogued.backupObjects.push(copied);
              writeManifest(root, catalogued);
            }
          } catch (error) {
            if (!(error instanceof MissingRecoverySourceObject) || receipt !== undefined) throw error;
            const reason = await classifyRecoveryAbsence(object.key, adapter.restoreFailed);
            if (reason === null) throw error;
            const omission = { key: object.key, reason };
            omissions.set(object.key, omission);
            catalogued.uncopiedObjects = [...omissions.values()];
            writeManifest(root, catalogued);
            recordMissingRecoveryObject(omission);
            report(reportRecoveryOmission(omission));
          }
        }, copyProgress(label, objects.length), progressNow, readConcurrency));
        manifest = { ...catalogued, uncopiedObjects: complete && catalogued.uncopiedObjects === undefined && omissions.size === 0
          ? undefined : [...omissions.values()] };

      }
    } finally { db.close(); }
    fs.rmSync(workDir, { recursive: true, force: true });
    await sweepPartialObjects(path.join(root, 'blobs'));
    if (manifest.status !== 'complete') {
      manifest = { ...manifest, status: 'complete', completedAt: new Date().toISOString() };
      writeManifest(root, manifest);
    }
    // The artifact is whole, so the source's objects are no longer this copy's concern. A release whose answer is lost
    // is settled by running this command again on the completed directory, or by the abandon command.
    if (adapter.hold !== undefined && held !== null) {
      const outcome = await releaseHeld(adapter.hold, held, report, retry);
      if (outcome.released) report('Released the recovery hold: every object this artifact holds is now its own copy');
      else {
        report(`This artifact is complete and verified, but its recovery hold is unresolved: ${outcome.reason}.`);
        report('Deletions on the source stay deferred until it is released; run this command again, or `myco server recovery-hold`, to reconcile it.');
      }
    }
    return manifest;
  } finally { held.lock.release(); }
}

export async function createRecoveryBundle(
  destination: string, adapter: RecoveryAdapter, report: (line: string) => void = () => {}, retry: RecoveryRetryPolicy = RECOVERY_RETRY,
): Promise<RecoveryManifest> {
  return writeRecoveryBundle(destination, adapter, report, undefined, retry);
}

/** Verify a completed artifact using its own source identity, without consulting the source Deployment. */
export async function verifyRecoveryBundle(directory: string, report: (line: string) => void = () => {}): Promise<RecoveryManifest> {
  const root = path.resolve(directory);
  const manifest = readManifest(root);
  if (manifest?.status !== 'complete') throw new Error('recovery requires a completed artifact');
  const unavailable = async (): Promise<never> => { throw new Error('completed recovery artifact requires unavailable source content'); };
  return createRecoveryBundle(root, { source: manifest.source, snapshot: unavailable, blob: unavailable }, report);
}

/** Copy or resume a verified snapshot through the same owner that captures Deployment artifacts. */
async function completeRecoverySource(source: string, report: (line: string) => void): Promise<{ manifest: RecoveryManifest; retiredNotice: string | null }> {
  const manifest = await verifyRecoveryBundle(source, report);
  const database = path.join(source, DATABASE_FILE);
  const db = openSnapshot(database);
  try {
    const releaseStatePresent = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_release_state'").get() !== null;
    const counts = Object.fromEntries([...RETIRED_BACKUP_TABLES].map(([table, kind]) => {
      const present = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
      const held = present !== null && db.query<{ n: number }, []>(`SELECT EXISTS(SELECT 1 FROM "${table}") AS n`).get()!.n !== 0;
      if (held || !releaseStatePresent) return [table, held ? 1 : 0];
      const namespaces = [table, ...(kind.namespaces ?? [])];
      const released = db.query<{ n: number }, string[]>(`SELECT EXISTS(SELECT 1 FROM knowledge_release_state WHERE namespace IN (${namespaces.map(() => '?').join(', ')})) AS n`).get(...namespaces)!.n;
      return [table, released];
    }));
    return { manifest, retiredNotice: retiredBackupNotice(counts) };
  } finally { db.close(); }
}

/** Copy or resume a verified snapshot through the same owner that captures Deployment artifacts. */
export async function copyRecoveryBundle(source: string, destination: string, report: (line: string) => void = () => {}): Promise<RecoveryManifest> {
  const { manifest, retiredNotice } = await completeRecoverySource(source, report);
  if (retiredNotice !== null) report(retiredNotice);
  const database = path.join(source, DATABASE_FILE);
  const blobs = diskBlobStore(path.join(source, 'blobs'));
  return writeRecoveryBundle(destination, {
    source: manifest.source,
    snapshot: async (file) => {
      fs.copyFileSync(database, file, fs.constants.COPYFILE_EXCL);
      if (!sameFingerprint(await fingerprintFile(file), manifest.snapshot!.database)) throw new Error('source recovery database changed during copy');
      return manifest.snapshot!;
    },
    blob: async (object) => {
      const held = await blobs.get(object.key);
      if (held === null) throw new Error(`source recovery artifact is missing object ${object.key}`);
      return held.body;
    },
  }, report, manifest);
}

export interface RecoveryObjectDestination {
  copyConcurrency?: number;
  get(key: string, scope: object): Promise<ReadableStream<Uint8Array> | null>;
  put(key: string, body: () => Blob, transfer: { sha256: string; scope: object }): Promise<void>;
}

/**
 * The stored-object key each blob of a prepared restore database registers, by logical artifact key. The prepared
 * copy decides where the destination holds each blob; a row outside the stored grammar refuses.
 */
export function preparedObjectKeys(file: string): Map<string, { objectKey: string; bytes: number }> {
  const db = new Database(file, { readonly: true, create: false });
  try {
    const keys = new Map<string, { objectKey: string; bytes: number }>();
    for (const row of registeredObjects(db)) keys.set(row.key, { objectKey: row.source, bytes: row.bytes });
    return keys;
  } finally { db.close(); }
}

/**
 * Copy missing objects and verify persisted bytes; existing different content is never overwritten. Each registered
 * blob is written under the key `objectKeys` names for it, which the prepared destination database registers; an
 * artifact blob the prepared database does not register identically refuses before any byte is written.
 */
export async function copyRecoveryObjects(
  source: string, destination: RecoveryObjectDestination, objectKeys: ReadonlyMap<string, { objectKey: string; bytes: number }>,
  report: (line: string) => void = () => {}, options: { retry?: RecoveryRetryPolicy; progressNow?: () => number } = {},
): Promise<{ copied: number; reused: number }> {
  const copyConcurrency = checkedCopyConcurrency(destination.copyConcurrency ?? 1);
  const { manifest } = await completeRecoverySource(source, report);
  const result = { copied: 0, reused: 0 };
  const matches = async (body: ReadableStream<Uint8Array>, object: RecoveryBlob): Promise<boolean> => {
    const hash = createHash('sha256');
    let bytes = 0;
    const reader = body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > object.bytes) { await reader.cancel(); return false; }
        hash.update(chunk.value);
      }
      return sameFingerprint({ bytes, sha256: hash.digest('hex') }, object);
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
  };
  const copy = async ({ object, target }: { object: RecoveryBlob; target: string }) => {
    const scope = {};
    let wasAbsent = false;
    await retryRecoveryObject(async () => {
      const existing = await destination.get(target, scope);
      if (existing !== null) {
        if (!await matches(existing, object)) {
          throw new Error(wasAbsent ? `recovery object failed persisted verification: ${object.key}`
            : `recovery destination holds different bytes for ${object.key}`);
        }
        return;
      }
      wasAbsent = true;
      const file = blobPath(source, object.key, true);
      if (!sameFingerprint(await fingerprintFile(file), object)) throw new Error('source recovery object changed during transfer');
      await destination.put(target, () => Bun.file(file), { sha256: object.sha256, scope });
      const persisted = await destination.get(target, scope);
      if (persisted === null || !await matches(persisted, object)) throw new Error(`recovery object failed persisted verification: ${object.key}`);
    }, {
      key: object.key, verb: 'Copying', bound: (options.retry ?? RECOVERY_RETRY).objectReads, report,
      failure: (error, attempt) => attempt === 1 ? error
        : new Error(`recovery object ${object.key} was not verified after ${attempt} attempts: ${described(error)}`, { cause: error }),
    });
    if (wasAbsent) result.copied++;
    else result.reused++;
  };
  const db = openSnapshot(path.join(source, DATABASE_FILE));
  try {
    const registered = [...registeredObjects(db)];
    const unmatched = registered.filter((row) => objectKeys.get(row.key)?.bytes !== row.bytes).length;
    if (unmatched > 0 || objectKeys.size !== registered.length) {
      throw new Error('prepared recovery database does not register the artifact\'s blobs; no object was written');
    }
    function* transfers() {
      for (const object of registered) yield { object, target: objectKeys.get(object.key)!.objectKey };
      if (manifest.format === 'myco-recovery/2') for (const object of manifest.backupObjects) yield { object, target: object.key };
    }
    const total = registered.length + (manifest.format === 'myco-recovery/2' ? manifest.backupObjects.length : 0);
    await copyRecoveryContent(transfers(), total, copy, processed => report(`Copying stored object ${processed} of ${total}`),
      options.progressNow ?? (() => performance.now()), copyConcurrency);
  } finally { db.close(); }
  if (!sameFingerprint(await fingerprintFile(path.join(source, DATABASE_FILE)), manifest.snapshot!.database)) {
    throw new Error('source recovery database changed during object transfer');
  }
  return result;
}
