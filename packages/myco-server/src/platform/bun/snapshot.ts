/**
 * SQLite files recovery works on outside any Deployment, opened with the runtime's own library: nothing here needs an
 * extension. What the rows mean belongs to `db/recovery`.
 */
import { Database } from 'bun:sqlite';
import type { BindValue, Bound } from '../../db/index.js';
import { boundStatement } from '../../db/kernel/statement.js';
import type { DatabaseFile } from '../../db/recovery/database-file.js';
import { writeHostedImport, type HostedImport, type HostedImportOptions, type ImportParts } from '../../db/recovery/hosted-import.js';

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
  };
}

/** Writes the hosted import of the closed snapshot at `file`, in one read of it, with every integer exact. */
export function writeSnapshotImport(file: string, out: ImportParts, options: HostedImportOptions = {}): HostedImport {
  const sqlite = new Database(file, { readonly: true, create: false, safeIntegers: true });
  try {
    sqlite.exec('BEGIN');
    return writeHostedImport(nativeDatabaseFile(sqlite), (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex'), out, options);
  } finally { sqlite.close(); }
}
