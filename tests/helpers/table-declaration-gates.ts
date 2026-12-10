import { hasStoredSessionId, type ExportDisposition, type RetiredTableName, type StoreShape, type TableDeclaration } from '@myco-server-worker/db/table-declaration.js';
import { TABLE_DECLARATIONS } from '@myco-server-worker/db/table-declarations.js';
import type { SchemaStep } from '@myco-server-worker/db/schema-step.js';
import type { RoundTripCase } from '../myco-server/round-trip/cases.js';

type SchemaTable = { name: string; type: string };
type SchemaColumn = { name: string; pk: number };
export type TableDetails = { columns: readonly SchemaColumn[]; foreignParents: readonly string[] };
type TableOrder = Readonly<{ name: string; tables: readonly string[] }>;

export const TABLE_COLUMNS_SQL = 'SELECT name, pk FROM pragma_table_info(?)';

export const TABLE_CATALOGUE_SQL = `SELECT name, type FROM pragma_table_list
  WHERE schema = 'main' AND type IN ('table','virtual','shadow') AND name NOT GLOB 'sqlite_*' ORDER BY name`;

const creation = /^CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(\w+)"|`(\w+)`|\[(\w+)\]|(\w+))/i;
const drop = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:"(\w+)"|`(\w+)`|\[(\w+)\]|(\w+))/i;
function tableIn(statement: string, operation: RegExp): string | undefined {
  return operation.exec(statement.trim())?.slice(1).find(name => name !== undefined);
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
      const step = steps.find(({ statements }) => statements.some(sql => tableIn(sql, creation) === name));
      const created = step ? ` (created by step ${step.version})` : '';
      throw new Error(`table ${name} exists in the migrated schema${created} but has no declaration. Add one to packages/myco-server/src/db/<domain>/table-declarations.ts beside the module that writes it, deciding its nature, scope, export and session deletion: see docs/development/contributor-rules.md "Table declarations".`);
    }
    if (declared !== type) throw new Error(`table ${name} is ${type} in the migrated schema; fix its storage declaration (it expects ${declared}).`);
  }
  for (const name of expected.keys()) {
    if (actual.has(name)) continue;
    if (store === 'hosted') {
      throw new Error(`${name} is declared on the hosted store, but is missing there. Repair its migration or declare storage: { kind: 'lazy', stores: ['native'] } if it is native only.`);
    }
    throw new Error(`the declaration of ${name} names no table in the migrated schema; if a step dropped it, move it to RETIRED_TABLE_NAMES with that step's version.`);
  }
}

export function assertRetiredTables(
  retired: readonly RetiredTableName[], historicalSkips: ReadonlySet<string>,
  details: ReadonlyMap<string, TableDetails>, steps: readonly SchemaStep[],
) {
  const dropped = new Map(steps.flatMap(({ version, statements }) => statements.flatMap(sql => {
    const table = tableIn(sql, drop);
    return table === undefined ? [] : [[table, version] as const];
  })));
  const check = (table: string, retiredAt: number | undefined) => {
    if (details.has(table)) throw new Error(`retired table ${table} still exists in the migrated schema. Give it a live declaration or correct the retirement step.`);
    if (retiredAt === undefined) throw new Error(`no schema step drops ${table}. Remove its retired artifact name or declare its drop.`);
  };
  const seen = new Set<string>();
  for (const { table, retiredAt } of retired) {
    check(table, dropped.get(table));
    if (seen.has(table)) throw new Error(`retired table ${table} is named twice. Keep one retirement entry.`);
    seen.add(table);
    if (dropped.get(table) !== retiredAt) throw new Error(`step ${retiredAt} does not retire ${table}. Set retiredAt to the step that drops it.`);
  }
  for (const table of historicalSkips) {
    check(table, dropped.get(table) ?? dropped.get(table.replace(/_(data|idx|docsize|config)$/, '')));
    if (seen.has(table)) throw new Error(`retired table ${table} already has an artifact disposition. Keep one retirement entry.`);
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
  const { table, export: disposition } = entry;
  const requireText = (field: string, value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${table} has a blank ${field}. Describe the decision in its declaration.`);
  };
  if (disposition.kind === 'destination') requireText('export reason', disposition.reason);
  if (disposition.kind === 'notCarried' || (disposition.kind === 'destination' && disposition.loss !== undefined)
    || (disposition.kind === 'approximate' && disposition.loss !== null)) requireText('export loss', disposition.loss);
  for (const action of sessionActionsOf(entry)) {
    if (action.kind === 'keep') requireText('session deletion keep reason', action.reason);
    if (action.kind === 'unresolved') requireText('unresolved session deletion question', action.question);
  }
}

export function assertDeclarationConsistency(
  declarations: readonly TableDeclaration[], details: ReadonlyMap<string, TableDetails>,
  orders: { exports: TableOrder; deletion: TableOrder; retirement: TableOrder },
  allowances: { approximate: ReadonlySet<string>; derivedOmissions: ReadonlySet<string>; unresolved: ReadonlySet<string> },
) {
  const names = new Set(declarations.map(({ table }) => table));
  const carried = new Set<string>();
  const phased = new Set<string>();
  const runChildren = new Set<string>();
  const derivedOmissions = new Set<string>();

  for (const declaration of declarations) {
    const { table, nature, derivation, scope, export: disposition } = declaration;
    assertDispositionText(declaration);
    const shape = details.get(table);
    if (shape !== undefined) assertPrimaryKey(declaration, shape.columns);
    if (nature === 'derived' && derivation === undefined) throw new Error(`${table} is derived. Add derivation with its input tables and writer.`);
    for (const input of derivation?.inputs ?? []) {
      if (!names.has(input)) throw new Error(`${table} derives from undeclared table ${input}. Name a declared input table in derivation.inputs.`);
    }
    if (nature === 'primary' && (disposition.kind === 'destination' || disposition.kind === 'rebuild'
      || disposition.kind === 'approximate' && !disposition.loss?.trim())) {
      throw new Error(`${table} holds primary data. Carry it or describe the loss in its export disposition.`);
    }
    if (nature === 'derived' && (disposition.kind === 'destination' || disposition.kind === 'notCarried')) {
      if (!allowances.derivedOmissions.has(table)) {
        throw new Error(`${table} is derived and its ${disposition.kind} disposition has no omission allowance. Carry it, declare a rebuild, or record the approved exception in DERIVED_OMISSION_ALLOWANCE.`);
      }
      derivedOmissions.add(table);
    }
    if (nature === 'local' && disposition.kind !== 'destination' && !allowances.unresolved.has(table)) {
      throw new Error(`${table} is store-local. Declare export destination and explain which destination writer supplies it.`);
    }
    if (disposition.kind === 'carry') carried.add(table);
    if (actionsOf(declaration).some(action => action.kind === 'phase')) {
      if (scope.kind !== 'session') throw new Error(`${table} has a deletion phase. Declare its session scope and route.`);
      phased.add(table);
    }
    if (sessionActionsOf(declaration).some(action => action.kind === 'redactReferences' || action.kind === 'removeReferences' || action.kind === 'redactDedicatedRunReports')) phased.add(table);
    if (childOfRun(declaration)) runChildren.add(table);
    if (disposition.kind === 'approximate' && !allowances.approximate.has(table)) {
      throw new Error(`${table} is not on the approximate allowance; a new derived table proves its rebuild: declare rebuild with a case in tests/myco-server/round-trip/cases.ts, or carry it.`);
    }
  }
  const exportPositions = assertOrder(orders.exports, carried, { included: 'the export carries', excluded: 'the export omits' });
  assertOrder(orders.deletion, phased, { included: 'has a session deletion phase', excluded: 'has no session deletion phase' });
  const runPositions = assertOrder(orders.retirement, runChildren, { included: 'has child run retirement', excluded: 'has no child run retirement' });
  for (const { table, parents, scope } of declarations) {
    const foreign = details.get(table)?.foreignParents ?? [];
    const routed = scope.kind === 'session' && scope.route.kind === 'through' ? [scope.route.parent] : [];
    for (const parent of new Set([...foreign, ...routed, ...(parents ?? []).map(edge => edge.parent)])) {
      // Self-references order rows inside a table. The table order can only order distinct tables.
      if (parent !== table && carried.has(table) && carried.has(parent) && exportPositions.get(parent)! > exportPositions.get(table)!) {
        throw new Error(`EXPORT_ORDER puts ${table} before its parent ${parent}; a restore applies tables in this order.`);
      }
    }
    for (const parent of foreign) {
      if (parent !== table && runChildren.has(table) && runChildren.has(parent) && runPositions.get(parent)! < runPositions.get(table)!) {
        throw new Error(`RUN_RETIREMENT_ORDER puts ${table} after its parent ${parent}; retire the child first.`);
      }
    }
  }
  for (const table of allowances.derivedOmissions) {
    if (!derivedOmissions.has(table)) throw new Error(`remove ${table} from DERIVED_OMISSION_ALLOWANCE; its declaration no longer uses destination or notCarried for derived data.`);
  }
  for (const table of allowances.approximate) {
    if (declarations.find(entry => entry.table === table)?.export.kind !== 'approximate') {
      throw new Error(`remove ${table} from APPROXIMATE_ALLOWANCE; its declaration no longer uses approximate.`);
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
    const routed = direct && hasStoredSessionId(scope);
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

export function assertRoundTripCases(
  declarations: readonly { table: string; export: ExportDisposition<string> }[],
  cases: Readonly<Record<string, RoundTripCase>>,
) {
  for (const { table, export: disposition } of declarations) {
    const name = disposition.kind === 'rebuild' ? disposition.roundTrip : disposition.kind === 'approximate' ? disposition.evidence : undefined;
    if (name === undefined) continue;
    const fixture = Object.hasOwn(cases, name) ? cases[name] : undefined;
    if (fixture === undefined) throw new Error(`${table} names round-trip case ${name}, which tests/myco-server/round-trip/cases.ts does not register.`);
    if (!fixture.tables.includes(table)) throw new Error(`round-trip case ${name} does not compare ${table}. Add it to the case's tables and view.`);
    if (disposition.kind === 'rebuild' && fixture.expected[table]?.length) {
      throw new Error(`${table} declares rebuild, but round-trip case ${name} expects differences. Make the rebuild equal or declare the loss.`);
    }
  }
}
