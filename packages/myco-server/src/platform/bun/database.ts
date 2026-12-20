/**
 * Opening the self-hosted database.
 *
 * SQLite's own switches live here rather than in the entry point: they are this
 * platform's mechanism, and an entry point is wiring.
 */
import { Database } from 'bun:sqlite';
import type { RelationalStore } from '../../core/adapters.js';
import { SERVER_SCHEMA_VERSION } from '../../constants.js';
import { needsPlacement } from '../../db/identity/placement-guard.js';
import { readSchemaVersion } from '../../db/migrate.js';
import { placeUnderOwnClaim } from '../../db/identity/project-memberships.js';
import { sqliteRelationalStore } from './sqlite.js';
import { configureSqliteLibrary } from './sqlite-library.js';
import type { NativeSqlite } from './native.js';

/** Admit an existing mounted database without changing its connection or journal policy. */
export function openExistingDatabase(databasePath: string, native?: NativeSqlite): Database {
  configureSqliteLibrary(native);
  if (!databasePath) throw new Error('a self-hosted deployment requires a database path on its mounted volume');
  // `create: false`: a mistyped or unmounted path must surface as a missing
  // database, not as a running server on an empty one it silently made.
  return new Database(databasePath, { create: false, readwrite: true });
}

/**
 * How an operator command opens a volume it does not serve: `read` changes nothing, `write` waits out a serving
 * process's lock, and `transaction` commits all of the work or none of it.
 */
type NativeStoreMode = 'read' | 'write' | 'transaction';

/** Runs one operator command's work over an existing volume and closes it. The caller holds the volume's lease. */
export async function withNativeStore<T>(databasePath: string, options: { mode: NativeStoreMode; native?: NativeSqlite }, work: (db: RelationalStore) => Promise<T>): Promise<T> {
  configureSqliteLibrary(options.native);
  const sqlite = options.mode === 'read' ? new Database(databasePath, { readonly: true }) : new Database(databasePath, { readwrite: true, create: false });
  try {
    if (options.mode === 'write') sqlite.exec('PRAGMA busy_timeout = 5000');
    if (options.mode !== 'transaction') return await work(sqliteRelationalStore(sqlite));
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = await work(sqliteRelationalStore(sqlite));
      sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      if (sqlite.inTransaction) sqlite.exec('ROLLBACK');
      throw error;
    }
  } finally { sqlite.close(); }
}

/**
 * Reads a database file no Deployment serves, such as a restore's artifact, with the runtime's own SQLite. Nothing here
 * needs an extension, so a machine holding no extension-enabled library can still resume a restore.
 */
export async function readDatabaseFile<T>(file: string, read: (db: RelationalStore) => Promise<T>): Promise<T> {
  const sqlite = new Database(file, { readonly: true, create: false });
  try { return await read(sqliteRelationalStore(sqlite)); } finally { sqlite.close(); }
}

/** Writes a consistent copy of a volume to `file`, which must not exist, while its Deployment keeps serving. */
export function copyNativeDatabase(databasePath: string, file: string): void {
  const sqlite = new Database(databasePath, { readonly: true, create: false });
  try { sqlite.query('VACUUM INTO ?').run(file); } finally { sqlite.close(); }
}

/** Opens the database on the mounted volume with foreign keys enforced and write-ahead logging on. */
export function openDatabase(databasePath: string, native?: NativeSqlite): Database {
  const sqlite = openExistingDatabase(databasePath, native);
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec('PRAGMA journal_mode = WAL');
  return sqlite;
}

/**
 * Verifies the open database carries the schema this build serves, throwing by
 * name when it does not. A server that answered requests against an unmigrated
 * volume would refuse every member with a 503 that named nothing; this fails at
 * startup instead, where an operator sees it.
 */
export async function assertSchemaCurrent(sqlite: Database): Promise<void> {
  let found: number;
  try {
    found = await readSchemaVersion(sqliteRelationalStore(sqlite));
  } catch (err) {
    throw new Error(`the database has no readable Myco schema; apply migrations before serving (${(err as Error).message})`);
  }
  if (found !== SERVER_SCHEMA_VERSION) {
    throw new Error(`the database is at schema version ${found}, and this build serves ${SERVER_SCHEMA_VERSION}; apply migrations before serving`);
  }
}

/** Places the people of a volume nothing serves, where an update still has to. The caller holds the volume's lease. */
export async function placePeople(databasePath: string, native?: NativeSqlite): Promise<void> {
  const sqlite = openExistingDatabase(databasePath, native);
  try {
    sqlite.exec('PRAGMA foreign_keys = ON');
    await placeUnderOwnClaim(sqliteRelationalStore(sqlite), Date.now());
  } finally { sqlite.close(); }
}

/** Refuses a volume whose people an update has still to place: serving it would turn them away from their own projects. */
export async function assertPeoplePlaced(sqlite: Database): Promise<void> {
  if (await needsPlacement(sqliteRelationalStore(sqlite))) {
    throw new Error(`the database is at schema version ${SERVER_SCHEMA_VERSION}, and its people are not yet placed in projects; apply migrations before serving`);
  }
}
