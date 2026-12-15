/** The stored objects a recovery snapshot names, read from its own rows. */
import { RECOVERY_OBJECT_INVENTORY, objectEligibilitySql, recoveryObjectColumns, recoveryObjectFromRow, type InventoryObject,
  type RecoveryObjectInventory } from '../../core/recovery-objects.js';
import { composedStatements } from '../composed-statements.js';
import { read } from '../index.js';
import { storedVersion } from '../meta/deployment.js';
import type { DatabaseFile } from './database-file.js';
import { quoteIdentifier } from './schema-catalogue.js';

/** An object the snapshot's blob register holds, with the fingerprint a copy of it must match. */
export interface RegisteredObject { key: string; source: string; bytes: number; sha256: string }

const columnsOf = read<[table: string], { name: string }>({ name: 'snapshotFile.columns', sql: 'SELECT name FROM pragma_table_info(?1)' });
const objectRows = composedStatements<Record<string, unknown>, 'read'>('snapshotFile.objects');

/** The snapshot's schema stamp, or NaN where it carries none. */
export const snapshotVersion = (file: DatabaseFile): number => Number(file.first(storedVersion.bind())?.value);

function* snapshotObjects(file: DatabaseFile, entry: RecoveryObjectInventory): Generator<InventoryObject> {
  const present = new Set(file.all(columnsOf.bind(entry.table)).map(column => column.name));
  if (present.size === 0 && snapshotVersion(file) < entry.sinceSchema) return;
  const { required, optional } = recoveryObjectColumns(entry);
  if (required.some(column => !present.has(column))) throw new Error(`recovery database is missing object columns in ${entry.table}`);
  const columns = [...required, ...optional.filter(column => present.has(column))];
  const predicate = objectEligibilitySql(entry);
  const order = entry.disposition === 'registered' ? `${entry.project}, ${entry.key}` : entry.key;
  const sql = `SELECT ${columns.map(quoteIdentifier).join(', ')} FROM ${quoteIdentifier(entry.table)}${
    predicate === '' ? '' : ` WHERE ${predicate}`} ORDER BY ${order}`;
  for (const row of file.each(objectRows(sql, name => read({ name, sql })).bind())) {
    const object = recoveryObjectFromRow(entry, column => row[column] ?? null);
    if (object !== null) yield object;
  }
}

/** Streams every object the snapshot names, in the order the hosted export reader inventories them. */
export function* inventoryObjects(file: DatabaseFile): Generator<InventoryObject> {
  for (const entry of RECOVERY_OBJECT_INVENTORY) yield* snapshotObjects(file, entry);
}

export function* registeredObjects(file: DatabaseFile): Generator<RegisteredObject> {
  for (const entry of RECOVERY_OBJECT_INVENTORY) {
    if (entry.disposition !== 'registered') continue;
    for (const { key, source, bytes, sha256 } of snapshotObjects(file, entry)) {
      if (bytes === null || sha256 === null) throw new Error(`recovery blob lacks a fingerprint: ${key}`);
      yield { key, source, bytes, sha256 };
    }
  }
}

/** The objects stored outside the blob register, each named by the row that owns it. */
export const directObjects = (file: DatabaseFile): InventoryObject[] =>
  RECOVERY_OBJECT_INVENTORY.flatMap(entry => entry.disposition === 'carry' ? [...snapshotObjects(file, entry)] : []);
