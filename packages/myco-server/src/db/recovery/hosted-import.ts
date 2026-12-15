/**
 * The import that rebuilds a recovery snapshot in an empty hosted database: the statements of its numbered parts, and
 * the text that asks a destination how far an import got. The caller keeps the files and sends them.
 */
import { composedStatements } from '../composed-statements.js';
import { read } from '../index.js';
import type { RecoverySchemaObject } from '@goondocks/myco-shared/recovery-schema-contract';
import type { DatabaseFile } from './database-file.js';
import { quoteIdentifier as identifier, recoverableVirtualTables, snapshotSchema, virtualTableRebuilds } from './schema-catalogue.js';

const MAX_STATEMENT_BYTES = 90_000;
const VALUE_CHUNK_BYTES = 16_000;
const VALUE_TABLE = '__myco_recovery_value';
const FINGERPRINT_KEY = 'recovery_snapshot_sha256';
/** One row per committed part: `part` is its number, `source` the snapshot fingerprint, `sha256` the part's own text. */
const PART_TABLE = '__myco_recovery_part';
/**
 * Data rows roll into a new part once a part reaches this size, a tenth of the provider's import file limit. A part
 * takes about half a minute to upload and under a minute of SQL at the rate a 4.9 GB import was measured at, so a failed
 * part is cheap to repeat, and D1 names large imports as a cause of its CPU-limit reset. One row can carry a part past
 * this by at most the row's own encoded size, which D1's 2 MB row limit keeps far below the limit.
 */
const PART_BYTES = 500_000_000;

/** The tables a destination holds, its own migration ledger among them. */
export const IMPORT_TABLES_SQL = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'";
export const IMPORT_IDENTITY_SQL = `SELECT key,value FROM schema_meta WHERE key IN ('version','${FINGERPRINT_KEY}')`;
export const IMPORT_PARTS_SQL = `SELECT part,source,sha256 FROM ${PART_TABLE} ORDER BY part`;

/** Whether a destination holding these tables is one an import is still filling; its part rows say which parts committed. */
export const importUnderway = (tables: readonly string[]): boolean => tables.includes(PART_TABLE);

/** Which snapshot a completed import came from, and the schema version the destination stands at now. */
export function importIdentityOf(rows: readonly { key: string; value: string }[]): { fingerprint: string | undefined; version: number } {
  const value = (key: string) => rows.find((row) => row.key === key)?.value;
  return { fingerprint: value(FINGERPRINT_KEY), version: Number(value('version')) };
}

/** Where the parts go: one open at a time, in order. */
export interface ImportParts {
  open(part: number): void;
  write(bytes: Uint8Array): void;
  /** The digest of everything written to the open part so far. */
  digest(): string;
  close(): void;
}

export interface HostedImportOptions {
  /** The snapshot's own digest, recorded with every part and on completion. */
  sourceFingerprint?: string;
  partBytes?: number;
}

/** Refuses options no import could use. The caller asks before it touches a file. */
export function checkHostedImportOptions({ sourceFingerprint, partBytes }: HostedImportOptions): void {
  if (sourceFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(sourceFingerprint)) throw new Error('invalid recovery source fingerprint');
  if (partBytes !== undefined && (!Number.isSafeInteger(partBytes) || partBytes < 1)) throw new Error('invalid recovery part size');
}

export interface HostedImport {
  tables: number;
  rows: number;
  statements: number;
  bytes: number;
  parts: { part: number; bytes: number; sha256: string }[];
}

const foreignKeys = read<[table: string], { table: string; on_delete: string }>({ name: 'recovery.importForeignKeys',
  sql: 'SELECT "table",on_delete FROM pragma_foreign_key_list(?1)' });
const storedColumns = read<[table: string], { name: string }>({ name: 'recovery.importColumns',
  sql: 'SELECT name FROM pragma_table_xinfo(?1) WHERE hidden=0 ORDER BY cid' });
const hasRowid = read<[table: string], { ok: number }>({ name: 'recovery.importHasRowid',
  sql: "SELECT 1 AS ok FROM pragma_table_list WHERE schema='main' AND name=?1 AND wr=0" });
const hasSequences = read<[], { ok: number }>({ name: 'recovery.importHasSequences', sql: "SELECT 1 AS ok FROM sqlite_master WHERE name='sqlite_sequence'" });
const tableRows = composedStatements<Record<string, unknown>, 'read'>('recovery.importRows');
const everyRow = (sql: string) => tableRows(sql, (name) => read({ name, sql })).bind();

/**
 * Parent tables precede their children; self-references retain the source's row order. Resending a part replaces
 * parent rows, and a delete action then removes child rows, so every child row must sit at or after its parent: in a
 * later table, or in a self-referencing table only when that reference takes no delete action.
 */
function tableOrder(source: DatabaseFile, schema: readonly RecoverySchemaObject[]): { tables: RecoverySchemaObject[]; selfReferencing: Set<string> } {
  const remaining = new Map(schema.filter((row) => row.storage === 'table').map((row) => [row.name, row]));
  const keys = new Map([...remaining.keys()].map((name) => [name, source.all(foreignKeys.bind(name))]));
  const parents = new Map([...keys].map(([name, rows]) => [name, rows.map((row) => row.table)]));
  const selfReferencing = new Set([...parents].filter(([name, tables]) => tables.includes(name)).map(([name]) => name));
  for (const [name, rows] of keys) {
    if (rows.some((row) => row.table === name && !['NO ACTION', 'RESTRICT'].includes(row.on_delete.toUpperCase()))) {
      throw new Error('hosted recovery cannot resend a table whose rows delete or change each other on replacement');
    }
  }
  const result: RecoverySchemaObject[] = [];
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
 * Writes `source`, a closed snapshot read with exact integers, as a bounded import in numbered parts. Every statement
 * converges when its part is sent again, whether or not a failed send left rows behind. Each part opens by withdrawing
 * the records of itself and every later part, because replacing a parent row removes the child rows a later part wrote,
 * and by dropping any trigger, so no trigger sees a resent row. The records therefore always name a prefix of parts
 * whose rows are all present. Each part but the last ends by recording itself in the part table; the last part creates
 * indexes, views and triggers, rebuilds search indexes, writes the completion fingerprint, and drops the part table. No
 * part but the last creates any trigger, and the last holds no table row.
 */
export function writeHostedImport(source: DatabaseFile, hex: (bytes: Uint8Array) => string, out: ImportParts, options: HostedImportOptions): HostedImport {
  const { sourceFingerprint, partBytes = PART_BYTES } = options;
  const encoder = new TextEncoder();
  const schema = snapshotSchema(source);
  if (schema.some((row) => row.name === VALUE_TABLE || row.name === PART_TABLE)) throw new Error('recovery snapshot uses a reserved recovery table');
  const virtual = recoverableVirtualTables(schema);
  const { tables, selfReferencing } = tableOrder(source, schema);
  if (tables.length === 0) throw new Error('recovery snapshot has no ordinary tables');
  const result: HostedImport = { tables: tables.length, rows: 0, statements: 0, bytes: 0, parts: [] };
  let written = 0;
  const emit = (sql: string) => {
    const bytes = encoder.encode(sql + ';\n');
    if (bytes.length > MAX_STATEMENT_BYTES) throw new Error('recovery SQL statement exceeds the hosted import limit');
    out.write(bytes);
    written += bytes.length;
    result.statements++;
    result.bytes += bytes.length;
  };
  const open = () => {
    const part = result.parts.length + 1;
    out.open(part);
    written = 0;
    emit('PRAGMA defer_foreign_keys=ON');
    emit(`CREATE TABLE IF NOT EXISTS ${PART_TABLE}(part INTEGER PRIMARY KEY,source TEXT NOT NULL,sha256 TEXT NOT NULL)`);
    emit(`DELETE FROM ${PART_TABLE} WHERE part>=${part}`);
    for (const row of schema) if (row.type === 'trigger') emit(`DROP TRIGGER IF EXISTS ${identifier(row.name)}`);
    emit(`CREATE TABLE IF NOT EXISTS ${VALUE_TABLE}(slot INTEGER PRIMARY KEY,value BLOB)`);
  };
  const close = (last: boolean) => {
    const part = result.parts.length + 1;
    const sha256 = out.digest();
    if (!last) emit(`INSERT OR REPLACE INTO ${PART_TABLE}(part,source,sha256) VALUES(${part},'${sourceFingerprint ?? ''}','${sha256}')`);
    out.close();
    result.parts.push({ part, bytes: written, sha256 });
  };
  const value = (input: unknown, slot: number, staged = false, preview = false): string => {
    if (input === null) return 'NULL';
    if (typeof input === 'bigint') return String(input);
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) throw new Error('hosted recovery cannot encode a non-finite number');
      return Number.isInteger(input) ? input.toFixed(1) : String(input);
    }
    if (typeof input !== 'string' && !(input instanceof Uint8Array)) throw new Error('unsupported recovery SQL value');
    const bytes = typeof input === 'string' ? encoder.encode(input) : input;
    let expression: string;
    if (!staged && bytes.length <= VALUE_CHUNK_BYTES) expression = `X'${hex(bytes)}'`;
    else {
      if (!preview) emit(`INSERT OR REPLACE INTO ${VALUE_TABLE} VALUES(${slot},X'')`);
      for (let offset = 0; !preview && offset < bytes.length; offset += VALUE_CHUNK_BYTES) {
        emit(`UPDATE ${VALUE_TABLE} SET value=CAST(value||X'${hex(bytes.subarray(offset, offset + VALUE_CHUNK_BYTES))}' AS BLOB) WHERE slot=${slot}`);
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
    const columns = source.all(storedColumns.bind(table.name)).map((row) => row.name);
    if (source.first(hasRowid.bind(table.name)) !== null) {
      const declared = new Set(columns.map((name) => name.toLowerCase()));
      const rowid = ['rowid', '_rowid_', 'oid'].find((name) => !declared.has(name));
      if (rowid === undefined) throw new Error('hosted recovery cannot address the source rowid');
      columns.unshift(rowid);
    }
    const names = columns.map(identifier).join(',');
    const selected = columns.map((name) => `${identifier(name)} AS ${identifier(name)}`).join(',');
    // A self-referencing table stays in one part, so no part commits a row whose referenced row is in a later part.
    const divisible = !selfReferencing.has(table.name);
    const prefix = `INSERT OR REPLACE INTO ${identifier(table.name)}(${names}) VALUES(`;
    for (const row of source.each(everyRow(`SELECT ${selected} FROM ${identifier(table.name)}`))) {
      if (divisible && written >= partBytes) { close(false); open(); }
      const inline = columns.map((name, slot) => value(row[name], slot, false, true));
      const staged = encoder.encode(prefix + inline.join(',') + ');\n').length > MAX_STATEMENT_BYTES;
      emit(prefix + columns.map((name, slot) => value(row[name], slot, staged)).join(',') + ')');
      result.rows++;
    }
  }
  close(false);
  open();
  if (source.first(hasSequences.bind()) !== null) {
    emit('DELETE FROM sqlite_sequence');
    for (const row of source.each(everyRow('SELECT name,seq FROM sqlite_sequence'))) emit(`INSERT INTO sqlite_sequence VALUES(${value(row.name, 0)},${row.seq})`);
  }
  emit(`DROP TABLE IF EXISTS ${VALUE_TABLE}`);
  for (const row of virtual) emit(ifNotExists(row.sql));
  for (const type of ['index', 'view', 'trigger']) {
    for (const row of schema) if (row.type === type && !unique.has(row.name)) emit(ifNotExists(row.sql));
  }
  for (const sql of virtualTableRebuilds(schema)) emit(sql);
  if (sourceFingerprint !== undefined) {
    emit(`INSERT OR REPLACE INTO schema_meta(key,value) VALUES('${FINGERPRINT_KEY}','${sourceFingerprint}')`);
  }
  emit(`DROP TABLE IF EXISTS ${PART_TABLE}`);
  close(true);
  return result;
}
