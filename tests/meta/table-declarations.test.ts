import { expect, it } from 'bun:test';
import { BLOB_REFERENCES } from '@myco-server-worker/core/blob-references.js';
import { RECOVERY_OBJECT_DISPOSITIONS, recoveryObjectColumns } from '@myco-server-worker/core/recovery-objects.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import type { TableDeclaration } from '@myco-server-worker/db/table-declaration.js';
import { RUN_RETIREMENT_ORDER, SESSION_DELETION_ORDER, TABLE_DECLARATIONS } from '@myco-server-worker/db/table-declarations.js';
import { sqliteVectorStore } from '@myco-server-worker/platform/bun/vectors.js';
import {
  assertDeclarationConsistency, assertProjectRemoval, assertSessionReferences, assertTableCoverage,
  TABLE_CATALOGUE_SQL, TABLE_COLUMNS_SQL, type TableDetails,
} from '../helpers/table-declaration-gates.js';
import { assertTriggerFollows, type SchemaTrigger } from '../helpers/table-trigger-follows.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';

const UNRESOLVED_DELETION: ReadonlySet<string> = new Set();

const ORDERS = {
  deletion: { name: 'SESSION_DELETION_ORDER', tables: SESSION_DELETION_ORDER },
  retirement: { name: 'RUN_RETIREMENT_ORDER', tables: RUN_RETIREMENT_ORDER },
};

const namedObjectColumn = /(?:^|_)(?:blob(?:_key)?|object_key|archive_key|receipt_key|upload_key|physical)$/;

function assertStoredObjectColumns(columnsByTable: ReadonlyMap<string, ReadonlySet<string>>) {
  const projectBlobs = new Set(BLOB_REFERENCES.map(({ table, column }) => `${table}.${column}`));
  const inventory = new Set<string>();
  const requireColumn = (table: string, column: string) => {
    if (!columnsByTable.get(table)?.has(column)) throw new Error(`Declared stored-object column ${table}.${column} is absent from the schema.`);
  };
  for (const { table, objects } of TABLE_DECLARATIONS) for (const ref of objects ?? []) {
    if ('column' in ref) projectBlobs.add(`${table}.${ref.column}`);
  }
  for (const entry of RECOVERY_OBJECT_DISPOSITIONS) {
    const label = `${entry.table}.${entry.key}`;
    if (projectBlobs.has(label)) throw new Error(`${label} has both a Project blob reference and an inventory disposition.`);
    inventory.add(label);
    requireColumn(entry.table, entry.key);
    if (entry.disposition === 'registered' || entry.disposition === 'carry') {
      const { required, optional } = recoveryObjectColumns(entry);
      for (const column of [...required, ...optional]) requireColumn(entry.table, column);
    }
  }
  for (const [table, columns] of columnsByTable) for (const column of columns) {
    const label = `${table}.${column}`;
    const sizedProjectKey = column === 'key' && columns.has('project_id') && (columns.has('size') || columns.has('generation'));
    if ((sizedProjectKey || namedObjectColumn.test(column)) && !projectBlobs.has(label) && !inventory.has(label)) {
      throw new Error(`${label} names a stored object without a declaration. Add a Project blob reference or a recovery object disposition.`);
    }
  }
  for (const label of projectBlobs) {
    const [table, column] = label.split('.');
    requireColumn(table!, column!);
  }
}

it('declares the migrated native schema, with its retirement, stored object and session deletion dispositions', async () => {
  const { sqlite } = sqliteEnv();
  try {
    for (const { table, storage } of TABLE_DECLARATIONS) {
      if (storage?.kind !== 'lazy' || !storage.stores.includes('native')) continue;
      if (table !== 'local_vectors') throw new Error(`invoke the native creator ${storage.createdBy} for ${table} here before inspecting the schema.`);
      await sqliteVectorStore(sqlite).query({ projectId: 'proj_1', modelKey: 'fixture' }, { values: [1], topK: 1 });
    }
    const catalogue = sqlite.query<{ name: string; type: string }, []>(TABLE_CATALOGUE_SQL).all();
    assertTableCoverage('native', catalogue, SCHEMA_STEPS);
    const objectColumns = sqlite.query<{ name: string }, [string]>('SELECT name FROM pragma_table_xinfo(?)');
    assertStoredObjectColumns(new Map(catalogue.map(({ name }) => [name, new Set(objectColumns.all(name).map(column => column.name))])));
    const columns = sqlite.query<{ name: string; pk: number }, [string]>(TABLE_COLUMNS_SQL);
    const foreign = sqlite.query<{ table: string }, [string]>('SELECT "table" FROM pragma_foreign_key_list(?)');
    const details = new Map(catalogue.map(({ name }) => [name, {
      columns: columns.all(name), foreignParents: foreign.all(name).map(({ table }) => table),
    }]));
    assertDeclarationConsistency(TABLE_DECLARATIONS, details, ORDERS);
    const triggers = sqlite.query<SchemaTrigger, []>("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'").all();
    assertTriggerFollows(TABLE_DECLARATIONS, new Set(details.keys()), triggers);
    assertSessionReferences(TABLE_DECLARATIONS, details, UNRESOLVED_DELETION);
    assertProjectRemoval(TABLE_DECLARATIONS, details);
  } finally { sqlite.close(); }
});

const example: TableDeclaration = {
  table: 'unregistered_table', owner: 'fixture', key: [], nature: 'primary', scope: { kind: 'project' },
  sessionDeletion: { kind: 'none' },
};
const sample = new Map<string, TableDetails>([
  [example.table, { columns: [{ name: 'session_id', pk: 0 }], foreignParents: ['parent_table'] }],
  ['parent_table', { columns: [], foreignParents: [] }],
]);
const empty: ReadonlySet<string> = new Set();
const noOrders = { deletion: { name: 'SESSION_DELETION_ORDER', tables: [] },
  retirement: { name: 'RUN_RETIREMENT_ORDER', tables: [] } };

it('tells the schema author where to declare a new table and which step created it', () => {
  const exampleStep = { version: 855, statements: ['CREATE TABLE unregistered_table (session_id TEXT)'] };
  for (const store of ['native', 'hosted'] as const) {
    expect(() => assertTableCoverage(store, [{ name: example.table, type: 'table' }], [exampleStep], []))
      .toThrow('table unregistered_table exists in the migrated schema (created by step 855) but has no declaration. Add one to packages/myco-server/src/db/<domain>/table-declarations.ts');
  }
});

it('diagnoses a table declared on both shapes when one store intentionally lacks it', () => {
  const catalogue = [{ name: 'd1_migrations', type: 'table' }];
  const lazy: TableDeclaration = { ...example, storage: { kind: 'lazy', stores: ['native'], createdBy: 'fixture' } };
  expect(() => assertTableCoverage('hosted', catalogue, [], [lazy])).not.toThrow();
  expect(() => assertTableCoverage('hosted', catalogue, [], [example]))
    .toThrow("unregistered_table is declared on the hosted store, but is missing there.");
});

it('rejects retiring parent rows of a run before the child that names them', () => {
  const child: TableDeclaration = { ...example, scope: { kind: 'run', retire: 'child' } };
  const misplaced = { ...noOrders, retirement: { name: 'RUN_RETIREMENT_ORDER', tables: ['parent_table', example.table] } };
  expect(() => assertDeclarationConsistency([child, { ...child, table: 'parent_table' }], sample, misplaced))
    .toThrow('RUN_RETIREMENT_ORDER puts unregistered_table after its parent parent_table; retire the child first.');
});

it('rejects a new session reference without a deletion disposition', () => {
  expect(() => assertSessionReferences([example], sample, empty))
    .toThrow('unregistered_table.session_id names a session, but its declaration says nothing about session deletion');
});

it('rejects a table of a Project, or one that follows a deleted table, that does not say what removing the Project does to it', () => {
  const details = new Map<string, TableDetails>([example.table, 'parent_table'].map(table => [table, { columns: [{ name: 'project_id', pk: 1 }], foreignParents: [] }]));
  const parent: TableDeclaration = { ...example, table: 'parent_table', projectRemoval: 'deleted' };
  const child: TableDeclaration = { ...example, nature: 'derived', derivation: { inputs: ['parent_table'], by: { kind: 'trigger' } } };
  expect(() => assertProjectRemoval([example], details)).toThrow('does not say what removing one does to its rows.');
  expect(() => assertProjectRemoval([parent, child], details)).toThrow('though parent_table, which it follows, is deleted');
  expect(() => assertProjectRemoval([{ ...parent, projectRemoval: { kept: 'It is a record.' } }, child], details)).not.toThrow();
});

it('ratchets unresolved deletions against the owner decision list', () => {
  const pending: TableDeclaration = { ...example, scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'unresolved', today: 'keep', question: 'Retain older rows?' }] } };
  expect(() => assertSessionReferences([pending], sample, empty))
    .toThrow("unresolved is for tables decided before the declaration landed; decide unregistered_table's session deletion with the owner.");
});

it('refuses missing, extra and nonexistent trigger sources', () => {
  const trigger = { name: 'feed_projection', tbl_name: 'parent_table',
    sql: `CREATE TRIGGER feed_projection AFTER DELETE ON parent_table WHEN OLD.session_id <> 'BEGIN DELETE'
      BEGIN SELECT 'DELETE FROM other_table;'; DELETE FROM "unregistered_table" WHERE session_id = OLD.session_id; END` };
  const tables = new Set([example.table, 'parent_table', 'other_table']);
  const check = (follows: readonly string[]) => assertTriggerFollows([
    { ...example, sessionDeletion: { kind: 'actions', actions: [{ kind: 'trigger', follows }] } },
  ], tables, [trigger]);
  expect(() => check(['parent_table'])).not.toThrow();
  expect(() => check(['other_table'])).toThrow('Missing: parent_table. Extra: other_table.');
  expect(() => check(['missing_table'])).toThrow('missing_table in trigger follows, but it is not a migrated table');
});

it('rejects blank disposition text including a deletion action on a session reference', () => {
  const check = (entry: TableDeclaration) => assertDeclarationConsistency([entry], sample, noOrders);
  expect(() => check({ ...example, sessionReferences: [{ column: 'session_id', handled: { kind: 'keep', reason: ' ' } }] }))
    .toThrow('blank session deletion keep reason');
  expect(() => check({ ...example, sessionDeletion: { kind: 'actions', actions: [{ kind: 'unresolved', today: 'keep', question: ' ' }] } }))
    .toThrow('blank unresolved session deletion question');
});
