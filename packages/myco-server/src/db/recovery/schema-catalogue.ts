/**
 * The schema facts recovery reads from a Deployment: which objects it holds, which of them an ordinary-table export
 * carries, and which virtual tables can be rebuilt. One owner for both targets; a schema read from outside a serving
 * Deployment is parsed by the one shared contract.
 */
import { recoverySchemaObjects, type RecoverySchemaObject } from '@goondocks/myco-shared/recovery-schema-contract';
import type { RelationalStore } from '../../core/adapters.js';
import { read, rows } from '../index.js';
import type { DatabaseFile } from './database-file.js';

export const SCHEMA_QUERY = `SELECT m.type, m.name, m.sql, t.type AS storage FROM sqlite_master m
  LEFT JOIN pragma_table_list t ON t.schema = 'main' AND t.name = m.name
  WHERE m.sql IS NOT NULL AND m.name NOT GLOB 'sqlite_*' AND m.name NOT GLOB '_cf_*'
    AND m.name NOT GLOB 'd1_*' AND COALESCE(t.type, '') != 'shadow'
  ORDER BY m.type, m.name`;

const catalogue = read<[], RecoverySchemaObject>({ name: 'recovery.schemaCatalogue', sql: SCHEMA_QUERY });

const schemaObject = ({ type, name, sql, storage }: RecoverySchemaObject): RecoverySchemaObject => ({ type, name, sql, storage });

/** The schema objects a Deployment holds, as one read of its own catalogue. This module issues that read. */
export async function captureSchema(db: RelationalStore): Promise<RecoverySchemaObject[]> {
  return (await rows(db, catalogue.bind())).map(schemaObject);
}

/** The same objects as a snapshot file holds them, refused where one is not a schema object recovery can name. */
export const snapshotSchema = (file: DatabaseFile): RecoverySchemaObject[] => recoverySchemaObjects.parse(file.all(catalogue.bind()));

export const quoteIdentifier = (name: string): string => '"' + name.replaceAll('"', '""') + '"';

/** The virtual tables a recovery can rebuild, or a refusal naming the one it cannot. */
export function recoverableVirtualTables(schema: readonly RecoverySchemaObject[]): RecoverySchemaObject[] {
  const virtual = schema.filter((row) => row.storage === 'virtual');
  for (const row of virtual) {
    if (/\bUSING\s+fts5vocab\s*\(/i.test(row.sql)) continue;
    if (!/\bUSING\s+fts5\s*\(/i.test(row.sql) || !/\bcontent\s*=\s*'[^']+'/i.test(row.sql)) {
      throw new Error(`recovery cannot reconstruct virtual table ${row.name}`);
    }
  }
  return virtual;
}

/** Content indexes rebuild from their ordinary tables; vocabulary tables read those indexes directly. */
export function virtualTableRebuilds(schema: readonly RecoverySchemaObject[]): string[] {
  return recoverableVirtualTables(schema).filter((row) => /\bUSING\s+fts5\s*\(/i.test(row.sql)).map((row) => {
    const name = quoteIdentifier(row.name);
    return `INSERT INTO ${name}(${name}) VALUES('rebuild')`;
  });
}

/** The ordinary tables an export of `schema` must carry, with `sqlite_sequence` where a table declares AUTOINCREMENT. */
export function exportedTables(schema: readonly RecoverySchemaObject[]): string[] {
  const tables = schema.filter((row) => row.storage === 'table').map((row) => row.name);
  if (schema.some((row) => row.storage === 'table' && /\bAUTOINCREMENT\b/i.test(row.sql))) tables.push('sqlite_sequence');
  return tables;
}
