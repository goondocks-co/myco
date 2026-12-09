import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { Database } from 'bun:sqlite';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { migrationFileName } from '@myco-server-worker/db/migrate.js';
import { decimalBytes } from '@myco/utils/quantities.js';
import { D1_STATEMENT_TIMEOUT_MS, importCloudflareDatabase, queryCloudflareDatabase, type CloudflareOptions, type DeploymentRecord } from './cloudflare.js';
import { applyCloudflareSchema } from './cloudflare-schema.js';
import { D1_IMPORT_FILE_BYTES, RECOVERY_FINGERPRINT_KEY, RECOVERY_PART_TABLE, writeRecoverySql } from './recovery-sql.js';

const rows = z.array(z.object({ key: z.string(), value: z.string() }));
const tables = z.array(z.object({ name: z.string() }));
const committedParts = z.array(z.object({ part: z.number().int().positive(), source: z.string(), sha256: z.string() }));

/**
 * Import into an owned empty database part by part, or continue an import from the parts the destination records as
 * committed, or resume after an import bearing the same completion fingerprint.
 */
export async function restoreCloudflareDatabase(options: CloudflareOptions & {
  mycoHome?: string; record: DeploymentRecord; persist: (record: DeploymentRecord) => void;
  databaseName: string; databasePath: string; sourceFingerprint: string; report?: (line: string) => void; partBytes?: number;
}): Promise<{ schemaVersion: number; imported: boolean }> {
  if (options.databaseName !== options.record.databaseName) throw new Error('recovery database does not match the operation record');
  if (!/^[a-f0-9]{64}$/.test(options.sourceFingerprint)) throw new Error('invalid recovery source fingerprint');
  const source = new Database(options.databasePath, { readonly: true, create: false });
  let sourceVersion: number;
  try {
    sourceVersion = Number(source.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='version'").get()?.value);
  } finally { source.close(); }
  if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1 || sourceVersion > SERVER_SCHEMA_VERSION) {
    throw new Error('recovery database has no supported schema version');
  }
  const query = (sql: string) => queryCloudflareDatabase({ ...options, sql, timeoutMs: D1_STATEMENT_TIMEOUT_MS });
  const names = tables.parse(await query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'"));
  const readIdentity = async () => {
    const metadata = rows.parse(await query(`SELECT key,value FROM schema_meta WHERE key IN ('version','${RECOVERY_FINGERPRINT_KEY}')`));
    const fingerprint = metadata.find((row) => row.key === RECOVERY_FINGERPRINT_KEY)?.value;
    const version = Number(metadata.find((row) => row.key === 'version')?.value);
    if (fingerprint !== options.sourceFingerprint) throw new Error('destination database has no matching completed recovery import; its data was not changed');
    if (!Number.isSafeInteger(version) || version < sourceVersion || version > SERVER_SCHEMA_VERSION) {
      throw new Error('destination recovery schema is outside the supported migration window');
    }
    return version;
  };
  // A destination holding the part table is an import in progress; its rows say which parts committed.
  let committed: Map<number, string> | undefined;
  if (names.some((row) => row.name === RECOVERY_PART_TABLE)) {
    const facts = committedParts.parse(await query(`SELECT part,source,sha256 FROM ${RECOVERY_PART_TABLE} ORDER BY part`));
    if (facts.some((fact) => fact.source !== options.sourceFingerprint)) {
      throw new Error('destination database holds a partial recovery import of another snapshot; its data was not changed');
    }
    committed = new Map(facts.map((fact) => [fact.part, fact.sha256]));
  } else if (names.length > 0) {
    if (!names.some((row) => row.name === 'schema_meta')) throw new Error('recovery requires an empty destination database; its data was not changed');
    await readIdentity();
  }
  const temporary = fs.mkdtempSync(path.join(options.configDir, '.recovery-import-'));
  fs.chmodSync(temporary, 0o700);
  try {
    if (names.length === 0 || committed !== undefined) {
      const generated = writeRecoverySql(options.databasePath, path.join(temporary, 'snapshot'), options.sourceFingerprint, options.partBytes);
      const count = generated.parts.length;
      const largest = Math.max(...generated.parts.map((part) => part.bytes));
      if (largest > D1_IMPORT_FILE_BYTES) {
        throw new Error(`recovery import part of ${decimalBytes(largest)} exceeds Cloudflare's ${decimalBytes(D1_IMPORT_FILE_BYTES)} import file limit; nothing was sent`);
      }
      options.report?.(`Importing ${generated.tables} tables and ${generated.rows} rows into the replacement database: `
        + `${decimalBytes(generated.bytes)} of SQL in ${count} parts, the largest ${decimalBytes(largest)} (Cloudflare accepts up to ${decimalBytes(D1_IMPORT_FILE_BYTES)} a part)`);
      // Parts go in order from the first one the destination does not record. A part withdraws its own record and
      // every later one before it writes, so the records name only parts whose rows are all present.
      const first = generated.parts.findIndex((part) => committed?.get(part.part) !== part.sha256);
      if (first > 0) options.report?.(`The replacement database already holds parts 1 to ${first} of ${count}; sending parts ${first + 1} to ${count}`);
      for (const part of generated.parts.slice(first)) {
        options.report?.(`Importing part ${part.part} of ${count} (${decimalBytes(part.bytes)})`);
        await importCloudflareDatabase({ ...options, file: part.file });
      }
      await readIdentity();
    }
    await applyCloudflareSchema({ ...options, prepare: async (admitted) => {
      const ledgerFile = path.join(temporary, 'ledger.sql');
      const knownNames = SCHEMA_STEPS.map(migrationFileName);
      if (names.some((row) => row.name === 'd1_migrations')) {
        const existing = tables.parse(await query('SELECT name FROM d1_migrations'));
        if (existing.some((row) => !knownNames.includes(row.name))) throw new Error('destination has an unknown migration ledger entry');
      }
      const ledger = [
        'CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
        ...SCHEMA_STEPS.filter((step) => step.version <= sourceVersion)
          .map((step) => `INSERT OR IGNORE INTO d1_migrations(name) VALUES('${migrationFileName(step)}')`),
      ];
      fs.writeFileSync(ledgerFile, ledger.join(';\n') + ';\n', { mode: 0o600 });
      await importCloudflareDatabase({ ...options, file: ledgerFile });
      return admitted;
    } });
    const schemaVersion = await readIdentity();
    if (schemaVersion !== SERVER_SCHEMA_VERSION) throw new Error('replacement database did not reach the bundled schema version');
    return { schemaVersion, imported: names.length === 0 };
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
