import { expect, it } from 'bun:test';
import { EMPTY_ONLY_TABLES, RETIRED_INPUT_TABLES, RETIRED_TABLES } from '@myco-server-worker/core/backup.js';
import { BLOB_REFERENCES } from '@myco-server-worker/core/blob-references.js';
import { RECOVERY_OBJECT_DISPOSITIONS, recoveryObjectColumns } from '@myco-server-worker/core/recovery-objects.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import type { TableDeclaration } from '@myco-server-worker/db/table-declaration.js';
import { EXPORT_ORDER, RETIRED_TABLE_NAMES, RUN_RETIREMENT_ORDER, SESSION_DELETION_ORDER, TABLE_DECLARATIONS } from '@myco-server-worker/db/table-declarations.js';
import { sqliteVectorStore } from '@myco-server-worker/platform/bun/vectors.js';
import {
  assertDeclarationConsistency, assertRetiredTables, assertRoundTripCases, assertSessionReferences, assertTableCoverage,
  TABLE_CATALOGUE_SQL, TABLE_COLUMNS_SQL, type TableDetails,
} from '../helpers/table-declaration-gates.js';
import { assertTriggerFollows, type SchemaTrigger } from '../helpers/table-trigger-follows.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { ROUND_TRIP_CASES } from '../myco-server/round-trip/cases.js';

const UNRESOLVED_DELETION: ReadonlySet<string> = new Set([
  'agent_runs', 'knowledge_git_provenance', 'knowledge_release_state', 'raw_resources',
  'run_output_membership', 'transcript_reread_jobs', 'work_run_contribution', 'work_window_sessions',
]);

const APPROXIMATE_ALLOWANCE: ReadonlySet<string> = new Set([
  'active_project_count', 'admission_contribution', 'attempt_head', 'attempt_spend',
  'backup_week_heads', 'budget_totals', 'context_placement_days', 'context_placements',
  'credential_lineages', 'document_continuations', 'document_difference_totals', 'document_due',
  'document_failure_contributions', 'document_failure_head', 'document_failure_totals', 'document_group_pins',
  'document_metadata_ready', 'document_owners', 'document_pin_totals', 'document_plan_keys',
  'document_publication_contributions', 'document_publication_facts', 'document_publication_ready', 'document_publication_totals',
  'document_status_totals', 'document_transcript_pins', 'embedding_calibration_population', 'embedding_calibration_state',
  'embedding_due', 'embedding_eligible_sources', 'embedding_hubness_commits', 'embedding_hubness_members',
  'embedding_hubness_revision', 'embedding_model_totals', 'embedding_models', 'embedding_passed_over',
  'embedding_receipts', 'embedding_source_failures', 'embedding_source_state', 'embedding_vector_pages',
  'embedding_versions', 'embedding_work_attention', 'embedding_work_state', 'kpi_daily',
  'kpi_fact', 'kpi_lineage', 'learning_project_counts', 'learning_ready_projects',
  'local_vectors', 'machine_capture_heads', 'myco_tool_calls', 'plan_count_facts',
  'plan_counts', 'plan_metadata', 'project_activity', 'project_session_counts',
  'project_session_days', 'publication_dependencies', 'publication_dependency_totals', 'release_check_due',
  'release_propagation_due', 'release_work_due', 'run_finished', 'run_head',
  'run_hour', 'run_live', 'run_output_membership', 'search_blob_refs',
  'search_blobs', 'search_documents', 'search_documents_fts', 'search_index_status',
  'session_attachment_counts', 'session_edit_paths', 'session_lifecycle_facts', 'session_pack_totals',
  'session_pages', 'session_paths', 'session_prompts', 'session_read_facts',
  'session_sealed_records', 'session_served_items', 'session_statistics', 'session_temperature_totals',
  'session_title_work', 'session_title_work_counts', 'session_turn_entries', 'session_turn_totals',
  'session_user_prompt_firsts', 'spore_count_facts', 'spore_counts', 'spore_curation_coverage',
  'spore_daily', 'spore_origin_counts', 'spore_origin_facts', 'spore_resolution_edges',
  'spore_session_counts', 'storage_usage', 'task_due', 'task_runtime',
  'work_daily', 'work_run_contribution', 'work_window_sessions', 'work_window_totals',
]);

const DERIVED_OMISSION_ALLOWANCE: ReadonlySet<string> = new Set();

const orders = (exports: readonly string[]) => ({
  exports: { name: 'EXPORT_ORDER', tables: exports },
  deletion: { name: 'SESSION_DELETION_ORDER', tables: SESSION_DELETION_ORDER },
  retirement: { name: 'RUN_RETIREMENT_ORDER', tables: RUN_RETIREMENT_ORDER },
});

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

it('declares the migrated native schema, with its export, retirement, stored object and session deletion dispositions', async () => {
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
    assertRetiredTables([
      ...RETIRED_TABLE_NAMES,
      ...[...RETIRED_TABLES].map(([table, retiredAt]) => ({ table, retiredAt, artifact: 'report' as const })),
    ], RETIRED_INPUT_TABLES, details, SCHEMA_STEPS);
    assertDeclarationConsistency(TABLE_DECLARATIONS, details, orders(EXPORT_ORDER), {
      approximate: APPROXIMATE_ALLOWANCE, derivedOmissions: DERIVED_OMISSION_ALLOWANCE, unresolved: UNRESOLVED_DELETION,
    });
    const triggers = sqlite.query<SchemaTrigger, []>("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'").all();
    assertTriggerFollows(TABLE_DECLARATIONS, new Set(details.keys()), triggers);
    assertSessionReferences(TABLE_DECLARATIONS, details, UNRESOLVED_DELETION);
    assertRoundTripCases(TABLE_DECLARATIONS, ROUND_TRIP_CASES);
    for (const table of EMPTY_ONLY_TABLES) {
      if (!EXPORT_ORDER.includes(table)) throw new Error(`the empty-only restore for ${table} requires it to be carried. Fix its export disposition or remove its restore route.`);
    }
  } finally { sqlite.close(); }
});

const example: TableDeclaration = {
  table: 'unregistered_table', owner: 'fixture', key: [], nature: 'primary', scope: { kind: 'project' },
  export: { kind: 'carry', apply: { write: 'insert' } }, sessionDeletion: { kind: 'none' },
};
const sample = new Map<string, TableDetails>([
  [example.table, { columns: [{ name: 'session_id', pk: 0 }], foreignParents: ['parent_table'] }],
  ['parent_table', { columns: [], foreignParents: [] }],
]);
const empty: ReadonlySet<string> = new Set();
const noAllowances = { approximate: empty, derivedOmissions: empty, unresolved: empty };
const noOrders = { exports: { name: 'EXPORT_ORDER', tables: [] }, deletion: { name: 'SESSION_DELETION_ORDER', tables: [] },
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

it('rejects carrying a child before its migrated foreign-key parent', () => {
  const declarations = [example, { ...example, table: 'parent_table' }];
  const misplaced = { ...noOrders, exports: { name: 'EXPORT_ORDER', tables: [example.table, 'parent_table'] } };
  expect(() => assertDeclarationConsistency(declarations, sample, misplaced, noAllowances))
    .toThrow('EXPORT_ORDER puts unregistered_table before its parent parent_table; a restore applies tables in this order.');
});

it('rejects a new session reference without a deletion disposition', () => {
  expect(() => assertSessionReferences([example], sample, empty))
    .toThrow('unregistered_table.session_id names a session, but its declaration says nothing about session deletion');
});

it('ratchets unresolved deletions against the owner decision list', () => {
  const pending: TableDeclaration = { ...example, scope: { kind: 'session', route: { kind: 'column' } },
    sessionDeletion: { kind: 'actions', actions: [{ kind: 'unresolved', today: 'keep', question: 'Retain older rows?' }] } };
  expect(() => assertSessionReferences([pending], sample, empty))
    .toThrow("unresolved is for tables decided before the declaration landed; decide unregistered_table's session deletion with the owner.");
});

it('rejects a rebuild named for a case the registry does not hold', () => {
  expect(() => assertRoundTripCases([{ table: example.table, export: { kind: 'rebuild', roundTrip: 'missing' } }], ROUND_TRIP_CASES))
    .toThrow('unregistered_table names round-trip case missing, which tests/myco-server/round-trip/cases.ts does not register.');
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

it('requires an explicit allowance for either omission of derived data', () => {
  const derived: TableDeclaration = { ...example, nature: 'derived', derivation: { inputs: [], by: { kind: 'trigger' } } };
  for (const disposition of [{ kind: 'destination', reason: 'Fixture reason' }, { kind: 'notCarried', loss: 'Fixture loss' }] as const) {
    const declarations = [{ ...derived, export: disposition }];
    expect(() => assertDeclarationConsistency(declarations, sample, noOrders, noAllowances)).toThrow('has no omission allowance');
    expect(() => assertDeclarationConsistency(declarations, sample, noOrders, {
      ...noAllowances, derivedOmissions: new Set([example.table]),
    })).not.toThrow();
  }
});

it('rejects blank disposition text including a deletion action on a session reference', () => {
  const check = (entry: TableDeclaration) => assertDeclarationConsistency([entry], sample, noOrders, noAllowances);
  expect(() => check({ ...example, nature: 'local', export: { kind: 'destination', reason: ' ' } })).toThrow('blank export reason');
  expect(() => check({ ...example, export: { kind: 'notCarried', loss: ' ' } })).toThrow('blank export loss');
  expect(() => check({ ...example, sessionReferences: [{ column: 'session_id', handled: { kind: 'keep', reason: ' ' } }] }))
    .toThrow('blank session deletion keep reason');
  expect(() => check({ ...example, sessionDeletion: { kind: 'actions', actions: [{ kind: 'unresolved', today: 'keep', question: ' ' }] } }))
    .toThrow('blank unresolved session deletion question');
});
