/**
 * Database files recovery works on outside any Deployment: building a snapshot from an export, checking and reading
 * one, and writing its hosted import. They open with the runtime's own library, since nothing here needs an extension.
 * What the rows mean belongs to `db/recovery`.
 */
import { Database } from 'bun:sqlite';
import { closeSync, openSync, rmSync } from 'node:fs';
import type { RecoverySchemaObject } from '@goondocks/myco-shared/recovery-schema-contract';
import type { BlobStore } from '../../core/adapters.js';
import type { InventoryObject } from '../../core/recovery-objects.js';
import { verifySnapshotBundles } from '../../core/snapshot-bundles.js';
import type { BindValue, Bound } from '../../db/index.js';
import { boundStatement } from '../../db/kernel/statement.js';
import type { DatabaseFile } from '../../db/recovery/database-file.js';
import { admitExportStatement, assertDeclaredSchemaObject } from '../../db/recovery/export-statements.js';
import { checkHostedImportOptions, writeHostedImport, type HostedImport, type HostedImportOptions, type ImportParts } from '../../db/recovery/hosted-import.js';
import { recoverableVirtualTables, snapshotSchema, virtualTableRebuilds } from '../../db/recovery/schema-catalogue.js';
import { checkSnapshot, retiredTablesHeld, snapshotFacts, snapshotHold, type SnapshotFacts, type SnapshotHold } from '../../db/recovery/snapshot-check.js';
import { directObjects, inventoryObjects, registeredObjects, type RegisteredObject } from '../../db/recovery/snapshot-objects.js';
import { reportSnapshotPacks } from '../../db/recovery/snapshot-packs.js';
import { endStatements, feedStatements, newStatementScan } from '../../db/sql-statements.js';
import { sqliteRelationalStore } from './sqlite.js';

/** Reads an open file for the recovery families. */
export function nativeDatabaseFile(sqlite: Database): DatabaseFile {
  return {
    all<Row>(statement: Bound<Row, 'read'>) {
      const { sql, values } = boundStatement(statement);
      return sqlite.query<Row, BindValue[]>(sql).all(...values);
    },
    first<Row>(statement: Bound<Row, 'read'>) {
      const { sql, values } = boundStatement(statement);
      return sqlite.query<Row, BindValue[]>(sql).get(...values) ?? null;
    },
    *each<Row>(statement: Bound<Row, 'read'>) {
      const { sql, values } = boundStatement(statement);
      const streamed = sqlite.prepare<Row, BindValue[]>(sql);
      try { yield* streamed.iterate(...values); } finally { streamed.finalize(); }
    },
    run(statement) {
      const { sql, values } = boundStatement(statement);
      sqlite.query<never, BindValue[]>(sql).run(...values);
    },
    together: (work) => sqlite.transaction(work)(),
  };
}

/** A snapshot that passed its checks, read in place until it is closed. */
export interface RecoverySnapshotFile {
  facts(): SnapshotFacts;
  /** The recovery hold the snapshot carries for `token`, as it stood at capture. */
  hold(token: string): SnapshotHold | null;
  /** Every object it names, streamed in inventory order. */
  objects(): Iterable<InventoryObject>;
  /** The objects its blob register holds, streamed. */
  registeredObjects(): Iterable<RegisteredObject>;
  /** The objects stored outside the register. */
  directObjects(): InventoryObject[];
  /** Holds every archive bundle to the objects `artifact` keeps under their artifact keys. */
  verifyBundles(artifact: BlobStore): Promise<void>;
  /** For each retired backup table, 1 where the snapshot still holds its data. */
  retiredTables(): Record<string, number>;
  close(): void;
}

/** Opens a snapshot once its file is whole and its rows agree; `report` hears what recovery can continue past. */
export function openRecoverySnapshot(file: string, report?: (line: string) => void): RecoverySnapshotFile {
  const sqlite = new Database(file, { readonly: true, create: false });
  const held = nativeDatabaseFile(sqlite);
  try {
    const integrity = sqlite.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') throw new Error('recovery database failed its integrity check');
    if (sqlite.query('PRAGMA foreign_key_check').get() !== null) throw new Error('recovery database has broken foreign keys');
    checkSnapshot(held);
    if (report !== undefined) reportSnapshotPacks(held, report);
  } catch (error) { sqlite.close(); throw error; }
  return {
    facts: () => snapshotFacts(held),
    hold: (token) => snapshotHold(held, token),
    objects: () => inventoryObjects(held),
    registeredObjects: () => registeredObjects(held),
    directObjects: () => directObjects(held),
    verifyBundles: (artifact) => verifySnapshotBundles(held, sqliteRelationalStore(sqlite), artifact),
    retiredTables: () => retiredTablesHeld(held),
    close: () => sqlite.close(),
  };
}

/** Streams the objects a prepared restore database registers, read without the checks its artifact already passed. */
export function* preparedObjects(file: string): Generator<RegisteredObject> {
  const sqlite = new Database(file, { readonly: true, create: false });
  try { yield* registeredObjects(nativeDatabaseFile(sqlite)); } finally { sqlite.close(); }
}

/** Runs one statement, and only one: SQLite compiles the first statement, so text after it never executes. */
function runOneStatement(sqlite: Database, sql: string): void {
  const prepared = sqlite.prepare(sql);
  try { prepared.run(); } finally { prepared.finalize(); }
}

/** Runs an ordinary-table export as it arrives, each statement admitted and then run alone. */
export async function importExportedTables(sqlite: Database, text: AsyncIterable<string>): Promise<void> {
  const scan = newStatementScan();
  const execute = (sql: string): void => { if (admitExportStatement(sql)) runOneStatement(sqlite, sql); };
  for await (const chunk of text) feedStatements(scan, chunk, 'all', execute);
  endStatements(scan, 'all', execute);
}

/**
 * Builds the snapshot at `file` from an export's text, then creates every non-table object `schema` declares and
 * refuses a result whose own schema differs from it. `file` must not exist: what it already held would pass the schema
 * comparison. A refusal removes the file this call created and no other.
 */
export async function buildRecoverySnapshot(file: string, text: AsyncIterable<string>, schema: readonly RecoverySchemaObject[]): Promise<void> {
  const virtual = recoverableVirtualTables(schema);
  closeSync(openSync(file, 'wx', 0o600));
  try { await fillSnapshot(file, text, schema, virtual); } catch (error) { rmSync(file, { force: true }); throw error; }
}

async function fillSnapshot(
  file: string, text: AsyncIterable<string>, schema: readonly RecoverySchemaObject[], virtual: readonly RecoverySchemaObject[],
): Promise<void> {
  const sqlite = new Database(file, { readwrite: true, create: false });
  const create = (row: RecoverySchemaObject): void => { assertDeclaredSchemaObject(row); runOneStatement(sqlite, row.sql); };
  try {
    sqlite.exec('BEGIN');
    await importExportedTables(sqlite, text);
    for (const row of virtual) create(row);
    for (const type of ['index', 'view', 'trigger'] as const) {
      for (const row of schema) if (row.type === type) create(row);
    }
    for (const sql of virtualTableRebuilds(schema)) runOneStatement(sqlite, sql);
    if (JSON.stringify(schema) !== JSON.stringify(snapshotSchema(nativeDatabaseFile(sqlite)))) throw new Error('exported database schema does not match its source');
    sqlite.exec('COMMIT');
  } finally { sqlite.close(); }
}

/** Writes the hosted import of the closed snapshot at `file`, in one read of it, with every integer exact. */
export function writeSnapshotImport(file: string, out: ImportParts, options: HostedImportOptions = {}): HostedImport {
  checkHostedImportOptions(options);
  const sqlite = new Database(file, { readonly: true, create: false, safeIntegers: true });
  try {
    sqlite.exec('BEGIN');
    return writeHostedImport(nativeDatabaseFile(sqlite), (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex'), out, options);
  } finally { sqlite.close(); }
}
