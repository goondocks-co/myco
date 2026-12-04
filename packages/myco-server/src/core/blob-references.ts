/**
 * The blob reference catalogue and the held check every cleanup makes.
 *
 * A blob leaves the store only once no surviving row names it. The rows that
 * may name one include projected blob columns, raw event keys and retained
 * event payload references. Transcript segments release their blob keys when
 * the raw retention window expires.
 *
 * Read by the orphan sweep, transcript retention, session deletion and the
 * recovery snapshot check; the held check itself is `db/storage/blob-held.ts`.
 */
import { KINDS, blobFields } from '../ingest/kinds.js';
import { TABLE_DECLARATIONS } from '../db/table-declarations.js';

export interface BlobReference {
  table: string;
  column: string;
  /** First snapshot schema version that must contain this table. */
  sinceSchema: number;
  /** For the raw event log: the kinds whose retained event independently holds its blob. Absent on a projected column. */
  kinds?: readonly string[];
  /** Missing retained capture is reported during recovery; reference writers still require registered content. */
  onMissing?: 'report';
}

type ReferenceColumns = Omit<BlobReference, 'sinceSchema'>;
const rowHolders = TABLE_DECLARATIONS.flatMap(({ table, objects }) => (objects ?? []).flatMap(ref =>
  ref.held === 'row' ? [{ table, ...ref }] : []));
const captureProjections = new Map(rowHolders.flatMap(ref => ref.source === 'captureProjection' ? [[ref.table, ref]] : []));
const projectionsWithoutBlobHolders = ['raw', 'prompt_batches', 'responses', 'tool_calls'];
const captureBlobKinds = KINDS.map(kind => ({ kind, fields: blobFields(kind) })).filter(({ fields }) => fields.length > 0);
const retainedKinds = captureBlobKinds.map(({ kind }) => kind.name);

const projectedReferences = [...new Map(captureBlobKinds.flatMap(({ kind, fields }) => {
  const table = kind.projection;
  if (projectionsWithoutBlobHolders.includes(table)) return [];
  return fields.flatMap(field => {
    const column = kind.fields[field]!.column;
    if (column === undefined) return [];
    const declaration = captureProjections.get(table);
    if (!declaration) throw new Error(`${table}.${column} names a capture blob. Declare its captureProjection object beside the table's writer.`);
    return [[`${table}.${column}`, { table, column, sinceSchema: declaration.sinceSchema }] as const];
  });
})).values()];

/** Projected holders follow capture kind order. Remaining holders follow recovery diagnostic order. */
export const BLOB_REFERENCES: readonly BlobReference[] = [
  ...projectedReferences,
  ...rowHolders
    .filter(ref => ref.source !== 'captureProjection')
    .sort((left, right) => left.order - right.order)
    .flatMap(({ table, column, source, onMissing, sinceSchema }) => {
      if (source === 'captureLog' && retainedKinds.length === 0) return [];
      return [{ table, column, ...(source === 'captureLog' ? { kinds: retainedKinds } : {}),
        ...(onMissing === undefined ? {} : { onMissing }), sinceSchema }];
    }),
];

/** Physical rows that retain an archive bundle in their Project. */
export const BUNDLE_REFERENCES: readonly ReferenceColumns[] = [
  { table: 'events', column: 'bundle_id' },
];

/** Registered objects carry their current generation. Their holders name the logical key or its bundle. */
export const REGISTERED_BLOB_OBJECTS = {
  table: 'blobs', key: 'key', project: 'project_id', size: 'size', generation: 'generation',
  blobHolders: BLOB_REFERENCES, bundleHolders: BUNDLE_REFERENCES,
} as const;

/** The stored key selected by one declared reference. */
export function blobReferenceColumn(ref: ReferenceColumns, alias?: string): string {
  const column=alias===undefined?ref.column:`${alias}.${ref.column}`;
  return column;
}
export function referencedBlobValue(ref: ReferenceColumns, row: Readonly<Record<string,unknown>>): unknown {
  const value=row[ref.column];
  return value;
}

/** The reference as a message names it: `table.column`, with the kinds a raw-log reference is limited to. */
export const referenceLabel = (ref: BlobReference): string =>
  `${ref.table}.${ref.column}${ref.kinds ? ` (${ref.kinds.join(', ')})` : ''}`;

const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** The SQL narrowing a reference's rows to the kinds it covers; empty for a projected column. Kind names are catalogue constants, written as SQL literals. */
export const kindFilter = (ref: ReferenceColumns): string =>
  ref.kinds ? ` AND kind IN (${ref.kinds.map(literal).join(', ')})` : '';

export interface BlobRef { projectId: string; key: string }
