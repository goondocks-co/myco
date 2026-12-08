import fs from 'node:fs';
import { createHash, type Hash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { syncDirectoryForDurability } from '@myco/utils/atomic-write.js';
import { schemaObjects, SCHEMA_QUERY, quoteIdentifier as identifier, recoverableVirtualTables, virtualTableRebuilds } from './recovery-schema.js';
import path from 'node:path';

const MAX_STATEMENT_BYTES = 90_000;
const VALUE_CHUNK_BYTES = 16_000;
const VALUE_TABLE = '__myco_recovery_value';
export const RECOVERY_FINGERPRINT_KEY = 'recovery_snapshot_sha256';
/** One row per committed part: `part` is its number, `source` the snapshot fingerprint, `sha256` the part's own text. */
export const RECOVERY_PART_TABLE = '__myco_recovery_part';
/**
 * D1 refuses an import file over 5 GB (D1 limits, "Maximum file import (d1 execute) size"); a part over this is refused
 * before the first upload.
 */
export const D1_IMPORT_FILE_BYTES = 5_000_000_000;
/**
 * Data rows roll into a new part once a part reaches this size, a tenth of the import cap. A part takes about half a
 * minute to upload and under a minute of SQL at the rate a 4.9 GB import was measured at, so a failed part is cheap to
 * repeat, and D1 names large imports as a cause of its CPU-limit reset. One row can carry a part past this by at most
 * the row's own encoded size, which D1's 2 MB row limit keeps far below the cap.
 */
export const RECOVERY_PART_BYTES = 500_000_000;

export interface RecoveryPart { part: number; file: string; bytes: number; sha256: string }
export interface RecoverySql { tables: number; rows: number; statements: number; bytes: number; parts: RecoveryPart[] }

type SchemaObject = ReturnType<typeof schemaObjects.parse>[number];

/**
 * Parent tables precede their children; self-references retain the source's row order. Resending a part replaces
 * parent rows, and a delete action then removes child rows, so every child row must sit at or after its parent: in a
 * later table, or in a self-referencing table only when that reference takes no delete action.
 */
function tableOrder(db: Database, schema: SchemaObject[]): { tables: SchemaObject[]; selfReferencing: Set<string> } {
  const remaining = new Map(schema.filter((row) => row.storage === 'table').map((row) => [row.name, row]));
  const keys = new Map([...remaining.keys()].map((name) => [name,
    db.query<{ table: string; on_delete: string }, []>(`PRAGMA foreign_key_list(${identifier(name)})`).all(),
  ]));
  const parents = new Map([...keys].map(([name, rows]) => [name, rows.map((row) => row.table)]));
  const selfReferencing = new Set([...parents].filter(([name, tables]) => tables.includes(name)).map(([name]) => name));
  for (const [name, rows] of keys) {
    if (rows.some((row) => row.table === name && !['NO ACTION', 'RESTRICT'].includes(row.on_delete.toUpperCase()))) {
      throw new Error('hosted recovery cannot resend a table whose rows delete or change each other on replacement');
    }
  }
  const result: SchemaObject[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.values()].filter((row) => parents.get(row.name)!.every((name) => name === row.name || !remaining.has(name)));
    if (ready.length === 0) throw new Error('hosted recovery cannot order cyclic table dependencies');
    for (const row of ready) { result.push(row); remaining.delete(row.name); }
  }
  return { tables: result, selfReferencing };
}

/** A stored CREATE statement that leaves an object already present in place; SQLite stores the text without the clause. */
function ifNotExists(sql: string): string {
  const rewritten = sql.replace(/^CREATE (UNIQUE INDEX|INDEX|TABLE|VIEW|TRIGGER|VIRTUAL TABLE) /, 'CREATE $1 IF NOT EXISTS ');
  if (rewritten === sql) throw new Error('recovery snapshot holds a schema statement Myco cannot make repeatable');
  return rewritten;
}

/**
 * Emit a private, bounded D1 import from a closed SQLite recovery snapshot, as numbered part files in `destination`.
 * Every statement converges when its part is sent again, whether or not a failed send left rows behind. Each part
 * opens by withdrawing the records of itself and every later part, because replacing a parent row removes the child
 * rows a later part wrote, and by dropping any trigger, so no trigger sees a resent row. The records therefore always
 * name a prefix of parts whose rows are all present. Each part but the last ends by recording itself in the part
 * table; the last part creates indexes, views and triggers,
 * rebuilds search indexes, writes the completion fingerprint, and drops the part table. No part but the last creates
 * any trigger, and the last holds no table row.
 */
export function writeRecoverySql(databasePath: string, destination: string, sourceFingerprint?: string, partBytes = RECOVERY_PART_BYTES): RecoverySql {
  if (sourceFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(sourceFingerprint)) throw new Error('invalid recovery source fingerprint');
  if (!Number.isSafeInteger(partBytes) || partBytes < 1) throw new Error('invalid recovery part size');
  if (fs.existsSync(destination)) throw new Error('recovery SQL destination already exists');
  const db = new Database(databasePath, { readonly: true, safeIntegers: true });
  const partial = destination + '.partial';
  let current: { fd: number; part: number; file: string; bytes: number; hash: Hash } | undefined;
  let ownsPartial = false;
  const result: RecoverySql = { tables: 0, rows: 0, statements: 0, bytes: 0, parts: [] };
  try {
    db.exec('BEGIN');
    const schema = schemaObjects.parse(db.query(SCHEMA_QUERY).all());
    if (schema.some((row) => row.name === VALUE_TABLE || row.name === RECOVERY_PART_TABLE)) throw new Error('recovery snapshot uses a reserved recovery table');
    const virtual = recoverableVirtualTables(schema);
    const { tables, selfReferencing } = tableOrder(db, schema);
    result.tables = tables.length;
    if (tables.length === 0) throw new Error('recovery snapshot has no ordinary tables');
    fs.mkdirSync(partial, { mode: 0o700 });
    ownsPartial = true;
    const write = (sql: string, hashed: boolean) => {
      const bytes = Buffer.from(sql + ';\n');
      if (bytes.length > MAX_STATEMENT_BYTES) throw new Error('recovery SQL statement exceeds the hosted import limit');
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(current!.fd, bytes, offset, bytes.length - offset);
        if (written === 0) throw new Error('recovery SQL write made no progress');
        offset += written;
      }
      if (hashed) current!.hash.update(bytes);
      current!.bytes += bytes.length;
      result.statements++;
      result.bytes += bytes.length;
    };
    const emit = (sql: string) => write(sql, true);
    const open = () => {
      const part = result.parts.length + 1;
      const file = path.join(partial, `snapshot-${String(part).padStart(4, '0')}.sql`);
      current = { fd: fs.openSync(file, 'wx', 0o600), part, file, bytes: 0, hash: createHash('sha256') };
      emit('PRAGMA defer_foreign_keys=ON');
      emit(`CREATE TABLE IF NOT EXISTS ${RECOVERY_PART_TABLE}(part INTEGER PRIMARY KEY,source TEXT NOT NULL,sha256 TEXT NOT NULL)`);
      emit(`DELETE FROM ${RECOVERY_PART_TABLE} WHERE part>=${part}`);
      for (const row of schema) if (row.type === 'trigger') emit(`DROP TRIGGER IF EXISTS ${identifier(row.name)}`);
      emit(`CREATE TABLE IF NOT EXISTS ${VALUE_TABLE}(slot INTEGER PRIMARY KEY,value BLOB)`);
    };
    const close = (last: boolean) => {
      const { fd, part, file } = current!;
      const sha256 = current!.hash.digest('hex');
      if (!last) write(`INSERT OR REPLACE INTO ${RECOVERY_PART_TABLE}(part,source,sha256) VALUES(${part},'${sourceFingerprint ?? ''}','${sha256}')`, false);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      result.parts.push({ part, file: path.join(destination, path.basename(file)), bytes: current!.bytes, sha256 });
      current = undefined;
    };
    const value = (input: unknown, slot: number, staged = false, preview = false): string => {
      if (input === null) return 'NULL';
      if (typeof input === 'bigint') return String(input);
      if (typeof input === 'number') {
        if (!Number.isFinite(input)) throw new Error('hosted recovery cannot encode a non-finite number');
        return Number.isInteger(input) ? input.toFixed(1) : String(input);
      }
      if (typeof input !== 'string' && !(input instanceof Uint8Array)) throw new Error('unsupported recovery SQL value');
      const bytes = Buffer.from(input);
      let expression: string;
      if (!staged && bytes.length <= VALUE_CHUNK_BYTES) expression = `X'${bytes.toString('hex')}'`;
      else {
        if (!preview) emit(`INSERT OR REPLACE INTO ${VALUE_TABLE} VALUES(${slot},X'')`);
        for (let offset = 0; !preview && offset < bytes.length; offset += VALUE_CHUNK_BYTES) {
          emit(`UPDATE ${VALUE_TABLE} SET value=CAST(value||X'${bytes.subarray(offset, offset + VALUE_CHUNK_BYTES).toString('hex')}' AS BLOB) WHERE slot=${slot}`);
        }
        expression = `(SELECT value FROM ${VALUE_TABLE} WHERE slot=${slot})`;
      }
      return typeof input === 'string' ? `CAST(${expression} AS TEXT)` : expression;
    };
    open();
    for (const table of tables) emit(ifNotExists(table.sql));
    const unique = new Set(schema.filter((row) => row.type === 'index' && /\bCREATE\s+UNIQUE\s+INDEX\b/i.test(row.sql)).map((row) => row.name));
    for (const row of schema) if (unique.has(row.name)) emit(ifNotExists(row.sql));
    for (const table of tables) {
      const columns = db.query<{ name: string; hidden: bigint }, []>(`PRAGMA table_xinfo(${identifier(table.name)})`).all()
        .filter((row) => row.hidden === 0n).map((row) => row.name);
      const withoutRowid = db.query<{ wr: bigint }, [string]>('SELECT wr FROM pragma_table_list WHERE schema=\'main\' AND name=?').get(table.name)!.wr;
      if (withoutRowid === 0n) {
        const declared = new Set(columns.map((name) => name.toLowerCase()));
        const rowid = ['rowid', '_rowid_', 'oid'].find((name) => !declared.has(name));
        if (rowid === undefined) throw new Error('hosted recovery cannot address the source rowid');
        columns.unshift(rowid);
      }
      const names = columns.map(identifier).join(',');
      const selected = columns.map((name) => `${identifier(name)} AS ${identifier(name)}`).join(',');
      // A self-referencing table stays in one part, so no part commits a row whose referenced row is in a later part.
      const divisible = !selfReferencing.has(table.name);
      for (const row of db.query<Record<string, unknown>, []>(`SELECT ${selected} FROM ${identifier(table.name)}`).iterate()) {
        if (divisible && current!.bytes >= partBytes) { close(false); open(); }
        const prefix = `INSERT OR REPLACE INTO ${identifier(table.name)}(${names}) VALUES(`;
        const inline = columns.map((name, slot) => value(row[name], slot, false, true));
        const staged = Buffer.byteLength(prefix + inline.join(',') + ');\n') > MAX_STATEMENT_BYTES;
        emit(prefix + columns.map((name, slot) => value(row[name], slot, staged)).join(',') + ')');
        result.rows++;
      }
    }
    close(false);
    open();
    if (db.query("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").get() !== null) {
      emit('DELETE FROM sqlite_sequence');
      for (const row of db.query<{ name: string; seq: bigint }, []>('SELECT name,seq FROM sqlite_sequence').iterate()) {
        emit(`INSERT INTO sqlite_sequence VALUES(${value(row.name, 0)},${row.seq})`);
      }
    }
    emit(`DROP TABLE IF EXISTS ${VALUE_TABLE}`);
    for (const row of virtual) emit(ifNotExists(row.sql));
    for (const type of ['index', 'view', 'trigger']) {
      for (const row of schema) if (row.type === type && !unique.has(row.name)) emit(ifNotExists(row.sql));
    }
    for (const sql of virtualTableRebuilds(schema)) emit(sql);
    if (sourceFingerprint !== undefined) {
      emit(`INSERT OR REPLACE INTO schema_meta(key,value) VALUES('${RECOVERY_FINGERPRINT_KEY}','${sourceFingerprint}')`);
    }
    emit(`DROP TABLE IF EXISTS ${RECOVERY_PART_TABLE}`);
    close(true);
    syncDirectoryForDurability(partial);
    fs.renameSync(partial, destination);
    ownsPartial = false;
    syncDirectoryForDurability(path.dirname(destination));
    return result;
  } finally {
    if (current !== undefined) fs.closeSync(current.fd);
    if (ownsPartial) fs.rmSync(partial, { recursive: true, force: true });
    db.close();
  }
}
