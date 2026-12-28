import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderMigrationFiles } from '@myco-server-worker/db/migrate.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import type { SchemaStep } from '@myco-server-worker/db/schema-step.js';

const MIGRATIONS = join(import.meta.dir, '../../packages/myco-server/migrations');
const FTS_SHADOWS = ['_data', '_idx', '_docsize', '_config', '_content'];

/** Counts step 815 drops and its triggers fill again from the rows it keeps. */
const COUNTED_AGAIN = 'learning_project_counts';

/** Every table and column a step takes away without naming it in `retires`, and every table it makes anew without first copying its rows. */
function undeclaredLosses(sqlite: Database, steps: readonly SchemaStep[]): string[] {
  const standing = () => {
    const tables = new Map<string, string[]>();
    for (const [table, column] of sqlite.query("SELECT m.name, c.name FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'").values() as [string, string][]) tables.set(table, [...tables.get(table) ?? [], column]);
    return tables;
  };
  const losses: string[] = [];
  for (const step of steps) {
    // Only these statements can take a table or a column away. Step 2 predates every Deployment that holds data.
    const takes = step.version > 2 && step.statements.some((s) => /\b(?:DROP TABLE|DROP COLUMN|RENAME)\b/i.test(s));
    const before = takes ? standing() : new Map<string, string[]>();
    for (const statement of step.statements) sqlite.exec(statement);
    if (!takes) continue;
    const after = standing();
    // A name reads the same bare or quoted.
    const statements = step.statements.map((s) => s.replace(/["`\[\]]/g, ''));
    const declared = (kind: string, name: string) => step.retires?.some((r) => r.kind === kind && r.name === name) ?? false;
    const working = (table: string) => table.startsWith('_') || declared('table', table) || FTS_SHADOWS.some((s) => table.endsWith(s) && declared('table', table.slice(0, -s.length)));
    /** Follows a table's rows through renames: lost when they are dropped, or left under another name, before anything copied them. */
    const emptied = (table: string) => {
      if (table === COUNTED_AGAIN) return false;
      let rows = table;
      for (const s of statements) {
        if (new RegExp(`^\\s*(?:INSERT|CREATE TABLE)\\b[\\s\\S]*\\bFROM ${rows}\\b`, 'i').test(s)) return false;
        if (new RegExp(`^\\s*DROP TABLE (?:IF EXISTS )?${rows}\\b`, 'i').test(s)) return true;
        rows = new RegExp(`^\\s*ALTER TABLE ${rows} RENAME TO (\\w+)`, 'i').exec(s)?.[1] ?? rows;
      }
      return rows !== table;
    };
    for (const [table, columns] of before) {
      if (working(table)) continue;
      const kept = after.get(table);
      if (kept === undefined || emptied(table)) losses.push(`step ${step.version}: table ${table}`);
      else for (const column of columns) if (!kept.includes(column) && !declared('column', `${table}.${column}`)) losses.push(`step ${step.version}: column ${table}.${column}`);
    }
  }
  return losses;
}

it('takes no table or column away from a server unless the step says so', () => {
  using shipped = new Database(':memory:');
  expect(undeclaredLosses(shipped, SCHEMA_STEPS)).toEqual([]);
  const version = SCHEMA_STEPS.length + 1;
  const next = (...statements: string[]) => {
    using sqlite = Database.deserialize(shipped.serialize());
    return undeclaredLosses(sqlite, [{ version, statements }]);
  };
  expect(next('ALTER TABLE backups DROP COLUMN counts_json')).toEqual([`step ${version}: column backups.counts_json`]);
  expect(next('DROP TABLE backups', 'CREATE TABLE backups (id TEXT)')).toEqual([`step ${version}: table backups`]);
  const away = 'ALTER TABLE backups RENAME TO _former';
  expect(next(away, 'CREATE TABLE backups (id TEXT)', 'DROP TABLE _former')).toEqual([`step ${version}: table backups`]);
  expect(next(away, 'CREATE TABLE backups (id TEXT)')).toEqual([`step ${version}: table backups`]);
  expect(next('ALTER TABLE "backups" RENAME TO "_former"', 'CREATE TABLE "backups" (id TEXT)', 'DROP TABLE "_former"')).toEqual([`step ${version}: table backups`]);
});

it('gives a hosted server the same steps as every other server, in order', () => {
  expect(SCHEMA_STEPS.map((step) => step.version)).toEqual(SCHEMA_STEPS.map((_, index) => index + 1));
  const files = renderMigrationFiles();
  expect(readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()).toEqual(files.map((file) => file.name).sort());
  for (const file of files) expect(readFileSync(join(MIGRATIONS, file.name), 'utf8')).toBe(file.sql);
});
