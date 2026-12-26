/**
 * What holds the store's space, estimated from a fixed number of rows a table, some tables at a time.
 *
 * A table is read at `SAMPLE_ROWS` row ids spread evenly over the ids it spans, and what is found there stands for the
 * whole span: ids with no row count as no bytes, so gaps left by deletion do not inflate it. A table spanning no more
 * ids than that is read whole. A table stored by its key has no row ids to draw from: it is read whole while it is that
 * small, and left out when it is larger. A row's bytes are its columns' lengths, counted again for each full index that
 * holds the column, with a fixed cost for the row and each index entry.
 *
 * No statement's cost grows with a table: each id is one seek. Nor does it grow with the width of a row: a row's bytes
 * are worked out before rows are grouped, so no row's content is sorted.
 */
import { storageKind, type StorageKind } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { composedStatements } from '../composed-statements.js';
import { first, read, readSet, type BindValue } from '../index.js';
import { quoteIdentifier } from '../recovery/schema-catalogue.js';
import { TABLE_DECLARATIONS } from '../table-declarations.js';

/** The most rows one table is read at. */
export const SAMPLE_ROWS = 500;
/** The most tables one call samples: two span columns a table stay well within the stores' 100-column ceiling. */
export const TABLES_PER_STEP = 8;
/** Each compound SELECT stays within the stores' term ceiling. */
const TABLES_PER_SAMPLE = 4;
/** Added columns nest one expression level each; a group keeps the depth within the stores' ceiling of 100. */
const TERMS_PER_GROUP = 20;
/** Record and cell headers of one row or one index entry. */
const ENTRY_BYTES = 8;
const INTEGER_BYTES = 4;
const REAL_BYTES = 8;

/** The kind of record a table is told under, by the first entry its `owner#table` starts with; the rest are `other`. */
const OWNER_KINDS: readonly (readonly [owner: string, kind: StorageKind])[] = [
  ['db/capture/event-write.ts', storageKind.key.conversations],
  ['db/capture', storageKind.key.capture], ['db/event-references.ts', storageKind.key.capture], ['db/events', storageKind.key.capture],
  ['db/documents', storageKind.key.conversations], ['db/document-facts.ts', storageKind.key.conversations],
  ['db/sessions', storageKind.key.conversations], ['db/activity', storageKind.key.conversations], ['db/context', storageKind.key.conversations],
  ['db/storage', storageKind.key.files], ['db/raw', storageKind.key.files],
  ['db/spores', storageKind.key.knowledge], ['db/plans', storageKind.key.knowledge], ['db/learning', storageKind.key.knowledge],
  ['db/canopy', storageKind.key.knowledge], ['db/release', storageKind.key.knowledge],
  ['db/search', storageKind.key.search], ['db/embedding', storageKind.key.search], ['platform/bun/vectors.ts', storageKind.key.search],
  ['db/runs', storageKind.key.work], ['db/runners', storageKind.key.work], ['db/schema.ts#agent_', storageKind.key.work],
];
const kindOf = ({ owner, table }: { owner: string; table: string }): StorageKind =>
  OWNER_KINDS.find(([prefix]) => `${owner}#${table}`.startsWith(prefix))?.[1] ?? storageKind.key.other;
const TABLE_KINDS: ReadonlyMap<string, StorageKind> = new Map(TABLE_DECLARATIONS
  .filter(({ storage }) => storage?.kind !== 'fts5').map((declared) => [declared.table, kindOf(declared)]));
const TABLES: readonly string[] = [...TABLE_KINDS.keys()].sort();
export const kindOfTable = (table: string): StorageKind => TABLE_KINDS.get(table) ?? storageKind.key.other;
/** The next tables to sample after `after`, in name order; none once every table has been. */
export const tablesAfter = (after: string, count: number): string[] => TABLES.filter(name => name > after).slice(0, count);
/** A word index keeps its content in shadow tables, which the sample leaves out. */
export const INDEXED_KINDS: readonly StorageKind[] = TABLE_DECLARATIONS.filter(({ storage }) => storage?.kind === 'fts5').map(kindOf);

const columnsOf = read<[tables: string], { tbl: string; col: string; keyed: number }>({ name: 'maintenance.sampledColumns',
  sql: `SELECT m.name AS tbl, c.name AS col, t.wr AS keyed FROM sqlite_schema m
    CROSS JOIN pragma_table_list(m.name) t ON t.schema = 'main' CROSS JOIN pragma_table_info(m.name) c
    WHERE m.type = 'table' AND m.name IN (SELECT value FROM json_each(?1)) ORDER BY m.name, c.cid` });
const indexesOf = read<[tables: string], { tbl: string; col: string | null; held: number; leads: number }>({ name: 'maintenance.sampledIndexes',
  sql: `SELECT m.name AS tbl, i.name AS col, COUNT(*) AS held, SUM(i.seqno = 0) AS leads FROM sqlite_schema m
    CROSS JOIN pragma_table_list(m.name) t ON t.schema = 'main'
    CROSS JOIN pragma_index_list(m.name) l CROSS JOIN pragma_index_info(l.name) i
    WHERE m.type = 'table' AND m.name IN (SELECT value FROM json_each(?1)) AND l.partial = 0 AND NOT (t.wr = 1 AND l.origin = 'pk')
    GROUP BY m.name, i.name` });

const spans = composedStatements<Record<string, number | null>, 'read'>('maintenance.rowIdSpans');
const samples = composedStatements<SampleRow, 'read'>('maintenance.spaceSample');

interface SampleRow { at: number; project: string | null; found: number; bytes: number }
interface SampledTable { name: string; keyed: boolean; project: boolean; bytes: string }

/** Estimated bytes of one kind of record in one Project; `projectId` is null for records that belong to none. */
export interface SpaceShare { kind: StorageKind; projectId: string | null; bytes: number }
export interface SpaceSample {
  shares: SpaceShare[];
  /** The kinds with a table the sample leaves out, so their bytes are the least they hold. */
  partial: StorageKind[];
}

function grouped<K, T>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const held = groups.get(key);
    if (held === undefined) groups.set(key, [item]); else held.push(item);
  }
  return groups;
}

const chunks = <T,>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

/** Each table's shape and the bytes one of its rows takes, as SQL over the row `r`. */
async function sampledTables(db: RelationalStore, tables: readonly string[]): Promise<SampledTable[]> {
  const names = JSON.stringify(tables);
  const [columns, indexed] = await readSet(db, columnsOf.bind(names), indexesOf.bind(names));
  const held = new Map(indexed.map(row => [`${row.tbl}.${row.col}`, row.held]));
  const entries = new Map<string, number>();
  for (const row of indexed) entries.set(row.tbl, (entries.get(row.tbl) ?? 0) + row.leads);
  const byTable = grouped(columns, row => row.tbl);
  return [...byTable].map(([name, cols]) => {
    const terms = cols.map(({ col }) => {
      const column = `r.${quoteIdentifier(col)}`;
      return `${1 + (held.get(`${name}.${col}`) ?? 0)}*CASE typeof(${column}) WHEN 'null' THEN 0 WHEN 'integer' THEN ${INTEGER_BYTES} WHEN 'real' THEN ${REAL_BYTES} ELSE octet_length(${column}) END`;
    });
    return { name, keyed: cols[0]!.keyed === 1, project: cols.some(({ col }) => col === 'project_id'),
      bytes: `${ENTRY_BYTES * (1 + (entries.get(name) ?? 0))}+${chunks(terms, TERMS_PER_GROUP).map(group => `(${group.join('+')})`).join('+')}` };
  });
}

/** The lowest and highest row id each table holds, or null for an empty one. */
async function rowIdSpans(db: RelationalStore, tables: readonly SampledTable[]): Promise<Map<string, { low: number; high: number } | null>> {
  if (tables.length === 0) return new Map();
  const text = `SELECT ${tables.map(({ name }, i) => `(SELECT min(rowid) FROM ${quoteIdentifier(name)}) AS low${i}, (SELECT max(rowid) FROM ${quoteIdentifier(name)}) AS high${i}`).join(', ')}`;
  const row = (await first(db, spans(text, name => read<BindValue[], Record<string, number | null>>({ name, sql: text })).bind()))!;
  return new Map(tables.map(({ name }, i) => {
    const low = row[`low${i}`] ?? null;
    const high = row[`high${i}`] ?? null;
    return [name, low === null || high === null ? null : { low, high }] as const;
  }));
}

/** Row ids spread evenly over the span, one drawn at random from each equal part; every id of a span no longer than that. */
function drawnIds({ low, high }: { low: number; high: number }, random: () => number): number[] {
  const span = high - low + 1;
  if (span <= SAMPLE_ROWS) return Array.from({ length: span }, (_, i) => low + i);
  return Array.from({ length: SAMPLE_ROWS }, (_, i) => low + Math.min(span - 1, Math.floor((i + random()) * span / SAMPLE_ROWS)));
}

/**
 * One table's rows at the ids bound to `?id`, or its first rows when it is stored by key, totalled by Project. The
 * inner limit is one row past the sample, so a larger keyed table is told apart, and it keeps SQLite from folding the
 * rows' columns into the sort.
 */
const sampleTerm = ({ name, keyed, project, bytes }: SampledTable, at: number, id: number): string =>
  `SELECT ${at} AS at, project, COUNT(*) AS found, SUM(bytes) AS bytes FROM (SELECT ${project ? 'r.project_id' : 'NULL'} AS project, ${bytes} AS bytes FROM ${keyed
    ? `${quoteIdentifier(name)} r` : `json_each(?${id}) d CROSS JOIN ${quoteIdentifier(name)} r ON r.rowid = d.value`} LIMIT ${SAMPLE_ROWS + 1}) GROUP BY project`;

/** Estimated bytes the named tables hold, by kind of record and Project. At most `TABLES_PER_STEP` tables a call. */
export async function sampleTables(db: RelationalStore, names: readonly string[], random: () => number = Math.random): Promise<SpaceSample> {
  const tables = await sampledTables(db, names);
  const held = await rowIdSpans(db, tables.filter(({ keyed }) => !keyed));
  const groups = chunks(tables, TABLES_PER_SAMPLE);
  const drawn = groups.map(group => group.map(({ name, keyed }) => {
    const span = held.get(name) ?? null;
    const ids = keyed || span === null ? [] : drawnIds(span, random);
    return { ids: keyed ? null : JSON.stringify(ids), scale: keyed || span === null ? 1 : (span.high - span.low + 1) / ids.length };
  }));
  const answers = await readSet(db, ...groups.map((group, g) => {
    const binds: string[] = [];
    const text = group.map((table, at) => {
      const { ids } = drawn[g]![at]!;
      return sampleTerm(table, at, ids === null ? 0 : binds.push(ids));
    }).join(' UNION ALL ');
    return samples(text, name => read<BindValue[], SampleRow>({ name, sql: text })).bind(...binds);
  }));
  const shares: SpaceShare[] = [];
  const partial: StorageKind[] = [];
  answers.forEach((answer, g) => {
    for (const [at, found] of grouped(answer, row => row.at)) {
      const table = groups[g]![at]!;
      const kind = kindOfTable(table.name);
      if (table.keyed && found.reduce((sum, row) => sum + row.found, 0) > SAMPLE_ROWS) { partial.push(kind); continue; }
      // An empty Project id marks a record of the whole server.
      for (const { project, bytes } of found) shares.push({ kind, projectId: project || null, bytes: Math.round(bytes * drawn[g]![at]!.scale) });
    }
  });
  return { shares, partial };
}
