import type { StoreShape, TableDeclaration } from '@myco-server-worker/db/table-declaration.js';
import { TABLE_DECLARATIONS } from '@myco-server-worker/db/table-declarations.js';
import type { SchemaStep } from '@myco-server-worker/db/schema-step.js';

type SchemaTable = { name: string; type: string };
type SchemaColumn = { name: string; pk: number };
export type TableDetails = { columns: readonly SchemaColumn[]; foreignParents: readonly string[] };
type TableOrder = Readonly<{ name: string; tables: readonly string[] }>;

export const TABLE_COLUMNS_SQL = 'SELECT name, pk FROM pragma_table_info(?)';

export const TABLE_CATALOGUE_SQL = `SELECT name, type FROM pragma_table_list
  WHERE schema = 'main' AND type IN ('table','virtual','shadow') AND name NOT GLOB 'sqlite_*' ORDER BY name`;

const creation = /^CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(\w+)"|`(\w+)`|\[(\w+)\]|(\w+))/i;
function tableCreatedIn(statement: string): string | undefined {
  return creation.exec(statement.trim())?.slice(1).find(name => name !== undefined);
}

export function assertTableCoverage(
  store: StoreShape, catalogue: readonly SchemaTable[], steps: readonly SchemaStep[],
  declarations: readonly TableDeclaration[] = TABLE_DECLARATIONS,
): void {
  const expected = new Map<string, string>();
  const declaredNames = new Set<string>();
  const add = (name: string, type: string, applies = true) => {
    if (declaredNames.has(name)) throw new Error(`table ${name} has more than one declaration. Keep one declaration beside its writer, or list its FTS shadow on only one root.`);
    declaredNames.add(name);
    if (applies) expected.set(name, type);
  };
  for (const { table, storage } of declarations) {
    add(table, storage?.kind === 'fts5' ? 'virtual' : 'table', storage?.kind !== 'lazy' || storage.stores.includes(store));
    if (storage?.kind === 'fts5') for (const shadow of storage.shadows) add(shadow, 'shadow');
  }

  const hostedPlatform = (name: string) => store === 'hosted' && (name === 'd1_migrations' || name.startsWith('_cf_'));
  const actual = new Map(catalogue.filter(({ name }) => !hostedPlatform(name)).map(({ name, type }) => [name, type]));
  for (const [name, type] of actual) {
    const declared = expected.get(name);
    if (declared === undefined) {
      if (declaredNames.has(name)) {
        throw new Error(`${name} exists on the ${store} store, but its declaration excludes that shape. Correct storage.stores.`);
      }
      const step = steps.find(({ statements }) => statements.some(sql => tableCreatedIn(sql) === name));
      const created = step ? ` (created by step ${step.version})` : '';
      throw new Error(`table ${name} exists in the migrated schema${created} but has no declaration. Add one to packages/myco-server/src/db/<domain>/table-declarations.ts beside the module that writes it, deciding its nature, scope and session deletion: see docs/development/contributor-rules.md "Table declarations".`);
    }
    if (declared !== type) throw new Error(`table ${name} is ${type} in the migrated schema; fix its storage declaration (it expects ${declared}).`);
  }
  for (const name of expected.keys()) {
    if (actual.has(name)) continue;
    if (store === 'hosted') {
      throw new Error(`${name} is declared on the hosted store, but is missing there. Repair its migration or declare storage: { kind: 'lazy', stores: ['native'] } if it is native only.`);
    }
    throw new Error(`the declaration of ${name} names no table in the migrated schema; if a step dropped it, remove its declaration.`);
  }
}

const actionsOf = ({ sessionDeletion }: TableDeclaration) => sessionDeletion.kind === 'actions' ? sessionDeletion.actions : [];
export const sessionActionsOf = (entry: TableDeclaration) => [
  ...actionsOf(entry), ...(entry.sessionReferences?.map(({ handled }) => handled) ?? []),
];
const childOfRun = ({ scope }: TableDeclaration) => scope.kind === 'run' && scope.retire === 'child'
  || scope.kind === 'session' && scope.runRetirement === 'child';

function assertOrder({ name, tables }: TableOrder, expected: ReadonlySet<string>, reason: { included: string; excluded: string }): Map<string, number> {
  const positions = new Map<string, number>();
  for (const [index, table] of tables.entries()) {
    if (positions.has(table)) throw new Error(`${name} lists ${table} twice. Keep it in one position.`);
    if (!expected.has(table)) throw new Error(`${name} lists ${table}, which ${reason.excluded}. Remove it from the order or fix its declaration.`);
    positions.set(table, index);
  }
  for (const table of expected) {
    if (!positions.has(table)) throw new Error(`${name} does not list ${table}, which ${reason.included}. Add it to the order.`);
  }
  return positions;
}

function assertDispositionText(entry: TableDeclaration): void {
  const { table } = entry;
  const requireText = (field: string, value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${table} has a blank ${field}. Describe the decision in its declaration.`);
  };
  for (const action of sessionActionsOf(entry)) {
    if (action.kind === 'keep') requireText('session deletion keep reason', action.reason);
    if (action.kind === 'unresolved') requireText('unresolved session deletion question', action.question);
  }
}

export function assertDeclarationConsistency(
  declarations: readonly TableDeclaration[], details: ReadonlyMap<string, TableDetails>,
  orders: { deletion: TableOrder; retirement: TableOrder },
) {
  const names = new Set(declarations.map(({ table }) => table));
  const phased = new Set<string>();
  const runChildren = new Set<string>();

  for (const declaration of declarations) {
    const { table, nature, derivation, scope } = declaration;
    assertDispositionText(declaration);
    const shape = details.get(table);
    if (shape !== undefined) assertPrimaryKey(declaration, shape.columns);
    if (nature === 'derived' && derivation === undefined) throw new Error(`${table} is derived. Add derivation with its input tables and writer.`);
    for (const input of derivation?.inputs ?? []) {
      if (!names.has(input)) throw new Error(`${table} derives from undeclared table ${input}. Name a declared input table in derivation.inputs.`);
    }
    if (actionsOf(declaration).some(action => action.kind === 'phase')) {
      if (scope.kind !== 'session') throw new Error(`${table} has a deletion phase. Declare its session scope and route.`);
      phased.add(table);
    }
    if (sessionActionsOf(declaration).some(action => action.kind === 'redactReferences' || action.kind === 'removeReferences' || action.kind === 'redactDedicatedRunReports')) phased.add(table);
    if (childOfRun(declaration)) runChildren.add(table);
  }
  assertOrder(orders.deletion, phased, { included: 'has a session deletion phase', excluded: 'has no session deletion phase' });
  const runPositions = assertOrder(orders.retirement, runChildren, { included: 'has child run retirement', excluded: 'has no child run retirement' });
  for (const { table } of declarations) {
    const foreign = details.get(table)?.foreignParents ?? [];
    for (const parent of foreign) {
      if (parent !== table && runChildren.has(table) && runChildren.has(parent) && runPositions.get(parent)! < runPositions.get(table)!) {
        throw new Error(`RUN_RETIREMENT_ORDER puts ${table} after its parent ${parent}; retire the child first.`);
      }
    }
  }
}

function assertPrimaryKey({ table, key }: TableDeclaration, columns: readonly SchemaColumn[]) {
  const pk = columns.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk).map(({ name }) => name);
  if (pk.length !== key.length || pk.some((column, index) => column !== key[index])) {
    throw new Error(`${table} declares primary key [${key}], but the migrated table has [${pk}]. Set key to the migrated primary-key columns in key order.`);
  }
}

function assertSessionColumns(
  { table, scope, sessionReferences, sessionDeletion }: TableDeclaration, schema: readonly SchemaColumn[],
) {
  const columns = new Set(schema.map(({ name }) => name));
  const references = new Set(sessionReferences?.map(({ column }) => column));
  for (const column of references) {
    if (!columns.has(column)) throw new Error(`${table} declares a session reference in ${column}, which has no column in the migrated table. Correct sessionReferences.`);
  }
  for (const column of columns) {
    const direct = column === 'session_id';
    const named = direct || column.endsWith('_session_id') || column === 'session_ref' || column === 'title_session' || references.has(column);
    const routed = direct && scope.kind === 'session' && (scope.route.kind === 'column' || scope.route.storedSessionId === true);
    if (named && (sessionDeletion.kind === 'none' || !routed && !references.has(column))) {
      throw new Error(`${table}.${column} names a session, but its declaration says nothing about session deletion; add a phase to SESSION_DELETION_ORDER, or withParent, trigger, redact or keep with a reason. Otherwise a deleted session's rows in ${table} survive and the final-empty check still passes.`);
    }
  }
}

export async function assertHostedTableCoverage(
  sql: (command: string, params?: readonly unknown[]) => Promise<Record<string, unknown>[]>,
  steps: readonly SchemaStep[],
) {
  const rows = await sql(TABLE_CATALOGUE_SQL);
  assertTableCoverage('hosted', rows.map(({ name, type }) => ({ name: String(name), type: String(type) })), steps);
  for (const declaration of TABLE_DECLARATIONS) {
    const { table, storage } = declaration;
    if (storage?.kind !== 'lazy' || storage.stores.includes('native') || !storage.stores.includes('hosted')) continue;
    const columns = (await sql(TABLE_COLUMNS_SQL, [table])).map(({ name, pk }) => ({ name: String(name), pk: Number(pk) }));
    assertPrimaryKey(declaration, columns);
    assertSessionColumns(declaration, columns);
  }
}

/** Every table that names a Project, and belongs to no session or run, says what removing the Project does to its rows. */
export function assertProjectRemoval(declarations: readonly TableDeclaration[], details: ReadonlyMap<string, TableDetails>) {
  const deleted = new Set(declarations.filter(({ projectRemoval }) => projectRemoval === 'deleted').map(({ table }) => table));
  for (const { table, scope, nature, derivation, projectRemoval } of declarations) {
    const named = details.get(table)?.columns.some(({ name }) => name === 'project_id') === true;
    if (projectRemoval !== undefined) {
      if (!named) throw new Error(`${table} declares projectRemoval, but has no project_id column. Remove it.`);
      if (typeof projectRemoval === 'object' && !projectRemoval.kept.trim()) throw new Error(`${table} keeps its rows when a Project is removed without saying why.`);
      continue;
    }
    if (!named || scope.kind === 'session' || scope.kind === 'run') continue;
    const followed = derivation?.inputs.find(input => deleted.has(input));
    if (nature === 'derived' && followed === undefined) continue;
    throw new Error(`${table} names a Project, but its declaration does not say what removing one does to its rows${followed === undefined ? '' : `, though ${followed}, which it follows, is deleted`}. Add projectRemoval: 'deleted', 'ended' or { kept: reason }.`);
  }
}

export function assertSessionReferences(
  declarations: readonly TableDeclaration[], details: ReadonlyMap<string, TableDetails>, unresolved: ReadonlySet<string>,
) {
  const pending = new Set<string>();
  for (const declaration of declarations) {
    const { table } = declaration;
    const shape = details.get(table);
    if (shape !== undefined) assertSessionColumns(declaration, shape.columns);
    if (sessionActionsOf(declaration).some(action => action.kind === 'unresolved')) {
      if (!unresolved.has(table)) throw new Error(`unresolved is for tables decided before the declaration landed; decide ${table}'s session deletion with the owner.`);
      pending.add(table);
    }
  }
  for (const table of unresolved) {
    if (!pending.has(table)) throw new Error(`remove ${table} from UNRESOLVED_DELETION; its declaration no longer uses unresolved.`);
  }
}
