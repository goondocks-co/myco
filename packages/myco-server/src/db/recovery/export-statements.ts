/**
 * What an untrusted export may say: the statement forms a provider's ordinary-table export carries, and a captured
 * schema object that declares exactly what it is recorded as. Everything else is refused before SQLite reads it.
 */
import type { RecoverySchemaObject } from '@goondocks/myco-shared/recovery-schema-contract';
import { identifierAt, significantStatement } from '../sql-statements.js';

const TABLE_FORM = /^(?:CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|INSERT\s+INTO\s+)/i;
const SEQUENCE_RESET = /^DELETE\s+FROM\s+(?:"sqlite_sequence"|sqlite_sequence)\s*;?\s*$/i;
const DEFER_FOREIGN_KEYS = /^PRAGMA\s+defer_foreign_keys\s*=\s*(?:TRUE|ON|1)\s*;?\s*$/i;

/**
 * Holds one statement to the provider export contract, answering whether it says anything to run: the
 * deferred-foreign-key pragma, a table definition, a row insert, or the sequence reset, each naming an unqualified table
 * in the database being built. Any other form, including ATTACH, transaction control and other pragmas, is refused.
 */
export function admitExportStatement(statement: string): boolean {
  const sql = significantStatement(statement);
  if (sql.replace(/;\s*$/, '').trim() === '') return false;
  if (DEFER_FOREIGN_KEYS.test(sql) || SEQUENCE_RESET.test(sql)) return true;
  const form = TABLE_FORM.exec(sql);
  if (form === null) {
    const token = /^[A-Za-z_]+/.exec(sql)?.[0] ?? sql.slice(0, 16);
    throw new Error(`recovery SQL import refuses ${token.toUpperCase()} in an ordinary-table export, which carries only table definitions, rows and the sequence reset`);
  }
  const target = identifierAt(sql, form[0].length);
  if (target === null) throw new Error('recovery SQL import refuses a statement without a table name');
  if (target.qualified) throw new Error(`recovery SQL import refuses a statement naming another schema: ${target.name}`);
  return true;
}

const EXISTS = '(?:IF\\s+NOT\\s+EXISTS\\s+)?';
const CREATE_FORM: Record<RecoverySchemaObject['type'], RegExp> = {
  index: new RegExp(`^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+${EXISTS}`, 'i'),
  view: new RegExp(`^CREATE\\s+VIEW\\s+${EXISTS}`, 'i'),
  trigger: new RegExp(`^CREATE\\s+TRIGGER\\s+${EXISTS}`, 'i'),
  table: new RegExp(`^CREATE\\s+(?:VIRTUAL\\s+)?TABLE\\s+${EXISTS}`, 'i'),
};

/** Holds one captured schema object to its declared kind, storage and name. */
export function assertDeclaredSchemaObject(row: RecoverySchemaObject): void {
  const sql = significantStatement(row.sql);
  const form = CREATE_FORM[row.type].exec(sql);
  if (form === null) throw new Error(`recovery schema object ${row.name} does not declare a ${row.type}`);
  if ((row.storage === 'virtual') !== /^CREATE\s+VIRTUAL\s/i.test(sql)) {
    throw new Error(`recovery schema object ${row.name} disagrees with its storage`);
  }
  const named = identifierAt(sql, form[0].length);
  if (named === null || named.qualified || named.name !== row.name) {
    throw new Error(`recovery schema object ${row.name} names ${named?.name ?? 'nothing'}`);
  }
}
