import { DASHBOARD_BACKUP_LIMITS, EXPORT_TOO_LARGE_WORDS } from '@goondocks/myco-shared/backup-words';
import { isArchivedEventMetadata } from '../db/document-tables.js';
import type { ContentStore, RelationalStore } from './adapters.js';
import { bundleContentEnv, readBundleEntry } from './archive-bundle.js';
import { snapshotAdmission, snapshotColumns, snapshotLines, snapshotRowCount, type SnapshotAdmission } from '../db/recovery/relational-snapshot.js';
import { TABLE_DECLARATIONS } from '../db/table-declarations.js';
import type { LogicalParent } from '../db/table-declaration.js';
import { isSessionPackProof } from './session-pack-snapshot.js';

type Row = Record<string, unknown>;

export class RelationalSnapshotError extends Error {}
export class RelationalSnapshotTooLargeError extends RelationalSnapshotError {
  constructor(readonly bytes: number) { super(`the relational snapshot needs ${bytes} bytes`); }
}

const MAX_RELATIONAL_SNAPSHOT_ROWS = DASHBOARD_BACKUP_LIMITS.rows;
const MAX_RELATIONAL_SNAPSHOT_BYTES = DASHBOARD_BACKUP_LIMITS.bytes;

export class RelationalSnapshotAdmissionError extends RelationalSnapshotError {
  constructor(readonly rows: number, readonly conservativeBytes: number | null, serializedBytes?: number) {
    const size = serializedBytes !== undefined ? ` and ${serializedBytes} bytes once written`
      : conservativeBytes === null ? '' : ` and up to ${conservativeBytes} bytes by Myco’s cautious estimate`;
    super(`${EXPORT_TOO_LARGE_WORDS} This export would hold ${rows} records${size}.`);
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Conservative admission precedes payload reads. The committed view holds to the row and exact serialized byte limits. */
export async function relationalSnapshot(db: RelationalStore, tables: readonly string[], maxBytes: number): Promise<ReadonlyMap<string, readonly Row[]>> {
  if (tables.length === 0 || !tables.every((table) => IDENTIFIER.test(table))) throw new RelationalSnapshotError('snapshot tables must be store identifiers');
  const count = await snapshotRowCount(db, tables);
  if (typeof count !== 'number') throw new RelationalSnapshotError('the snapshot returned no admission count');
  if (count > MAX_RELATIONAL_SNAPSHOT_ROWS) throw new RelationalSnapshotAdmissionError(count, null);
  const columns = await snapshotColumns(db, tables);
  const names = tables.map((table, index) => {
    const fields = columns[index]!.map(field => field.name);
    if (fields.length === 0 || !fields.every((name) => IDENTIFIER.test(name))) throw new RelationalSnapshotError(`the snapshot table ${table} has no readable schema`);
    return fields;
  });
  const byteLimit = Math.min(maxBytes, MAX_RELATIONAL_SNAPSHOT_BYTES);
  const admit = (receipt: SnapshotAdmission | undefined) => {
    if (receipt === undefined || typeof receipt.admission_count !== 'number') throw new RelationalSnapshotError('the snapshot returned no admission receipt');
    if (receipt.admission_count > MAX_RELATIONAL_SNAPSHOT_ROWS) throw new RelationalSnapshotAdmissionError(receipt.admission_count, null);
    if (typeof receipt.admission_bytes !== 'number') throw new RelationalSnapshotError('the snapshot returned no admission size');
    if (receipt.admission_bytes > MAX_RELATIONAL_SNAPSHOT_BYTES) throw new RelationalSnapshotAdmissionError(receipt.admission_count, receipt.admission_bytes);
    if (receipt.admission_bytes > maxBytes) throw new RelationalSnapshotTooLargeError(receipt.admission_bytes);
  };
  admit(await snapshotAdmission(db, tables, names, MAX_RELATIONAL_SNAPSHOT_ROWS));
  const rows = await snapshotLines(db, tables, columns, MAX_RELATIONAL_SNAPSHOT_ROWS, byteLimit);
  const measured = rows[0];
  if (measured === undefined || typeof measured.admission_count !== 'number' || typeof measured.snapshot_bytes !== 'number') {
    throw new RelationalSnapshotError('the snapshot returned no completeness receipt; no artifact was published');
  }
  if (measured.admission_count > MAX_RELATIONAL_SNAPSHOT_ROWS) throw new RelationalSnapshotAdmissionError(measured.admission_count, null);
  if (measured.snapshot_bytes > MAX_RELATIONAL_SNAPSHOT_BYTES) throw new RelationalSnapshotAdmissionError(measured.admission_count, null, measured.snapshot_bytes);
  if (measured.snapshot_bytes > maxBytes) throw new RelationalSnapshotTooLargeError(measured.snapshot_bytes);
  const lines = rows.filter((row) => row.line !== null);
  if (measured.admission_count !== measured.snapshot_count || measured.snapshot_count !== lines.length) {
    throw new RelationalSnapshotError('the snapshot is incomplete; no artifact was published');
  }
  const snapshot = new Map<string, Row[]>(tables.map((table) => [table, []]));
  for (const row of lines) {
    const parsed = JSON.parse(row.line!) as { t: string; r: Row };
    snapshot.get(parsed.t)!.push(parsed.r);
  }
  return snapshot;
}

const identity = (row: Row, key: string) => JSON.stringify([row.project_id, row[key]]);

/** A snapshot must carry the registered bytes and evidence for every archived event. */
export function assertArchivedContentClosure(snapshot: ReadonlyMap<string, readonly Row[]>): void {
  const eventRows = snapshot.get('events') ?? [];
  const events = new Map(eventRows.map((row) => [identity(row, 'event_id'), row]));
  if (events.size !== eventRows.length) {
    throw new RelationalSnapshotError('the snapshot repeats an archived content identity; no artifact was published');
  }
  const bundleRows = snapshot.get('archive_bundles') ?? [];
  const bundles = new Map(bundleRows.map(row => [identity(row, 'id'), row]));
  if (bundles.size !== bundleRows.length) throw new RelationalSnapshotError('the snapshot repeats an archive bundle identity; no artifact was published');
  const blobs = new Map((snapshot.get('blobs') ?? []).map((row) => [identity(row, 'key'), row]));
  const proofs = snapshot.get('registered_content_proofs') ?? [];
  const bundleOf = (row: Row, bundleId: unknown, entry: unknown): Row => {
    const bundle = bundles.get(JSON.stringify([row.project_id, bundleId]));
    if (bundle === undefined || bundle.session_id !== row.session_id || bundle.token_id !== row.token_id
      || !Number.isSafeInteger(entry) || (entry as number) < 0 || (entry as number) >= (bundle.entry_count as number)) {
      throw new RelationalSnapshotError('the snapshot has a content locator outside its source bundle; no artifact was published');
    }
    return bundle;
  };
  for (const event of events.values()) {
    if (event.payload_format === 'archived') {
      if (!isArchivedEventMetadata(event.payload) || !Number.isSafeInteger(event.bundle_id)) {
        throw new RelationalSnapshotError('the snapshot of events lacks an archived content locator; no artifact was published');
      }
      bundleOf(event, event.bundle_id, event.bundle_entry);
    }
  }
  for (const bundle of bundleRows) {
    if (bundle.version !== 1 || bundle.digest !== bundle.archive_key || !Number.isSafeInteger(bundle.size)
      || !Number.isSafeInteger(bundle.entry_count) || (bundle.entry_count as number) < 1) {
      throw new RelationalSnapshotError('the snapshot has an invalid archive bundle; no artifact was published');
    }
    const anchor = events.get(JSON.stringify([bundle.project_id,bundle.event_id]));
    if (anchor === undefined || anchor.session_id !== bundle.session_id || anchor.token_id !== bundle.token_id
      || anchor.envelope_hash !== bundle.envelope_hash) {
      throw new RelationalSnapshotError('the snapshot of archive_bundles lacks its source event; no artifact was published');
    }
    for (const key of [bundle.archive_key, bundle.receipt_key]) {
      if (typeof key !== 'string' || !blobs.has(JSON.stringify([bundle.project_id, key]))) {
        throw new RelationalSnapshotError('the snapshot of archive_bundles lacks a registered object; no artifact was published');
      }
      if (!proofs.some((proof) => proof.project_id === bundle.project_id && proof.key === key
        && proof.event_id === bundle.event_id && proof.session_id === bundle.session_id
        && proof.envelope_hash === bundle.envelope_hash && proof.digest === key && proof.durable === 1
        && (key === bundle.archive_key
          ? proof.source_kind === 'bundle' && proof.source_id === bundle.archive_key
          : proof.source_kind === 'receipt' && proof.source_id === `bundle:${String(bundle.archive_key)}`)
        && (key !== bundle.archive_key || proof.size === bundle.size))) {
        throw new RelationalSnapshotError('the snapshot of archive_bundles lacks a verified body or receipt proof; no artifact was published');
      }
    }
  }
  for (const proof of proofs) {
    if (isSessionPackProof(proof)) continue;
    const blob = blobs.get(JSON.stringify([proof.project_id, proof.key]));
    if (blob === undefined || blob.generation !== proof.generation || blob.key !== proof.digest || blob.size !== proof.size) {
      throw new RelationalSnapshotError('the snapshot of registered_content_proofs disagrees with its blob; no artifact was published');
    }
  }
  for (const ref of snapshot.get('raw_archive_refs') ?? []) {
    if (ref.disposition !== 'archived') continue;
    if (ref.digest !== ref.archive_key) {
      throw new RelationalSnapshotError('the snapshot of raw_archive_refs disagrees with its archive digest; no artifact was published');
    }
    for (const key of [ref.archive_key, ref.receipt_key]) {
      if (typeof key !== 'string' || !blobs.has(JSON.stringify([ref.project_id, key]))) {
        throw new RelationalSnapshotError('the snapshot of raw_archive_refs lacks a registered object; no artifact was published');
      }
    }
    const body = proofs.some(proof => proof.project_id === ref.project_id && proof.key === ref.archive_key
      && proof.source_kind === ref.source_kind && proof.source_id === ref.source_id
      && proof.session_id === ref.session_id && proof.digest === ref.archive_key && proof.size === ref.size && proof.durable === 1);
    const receipt = proofs.some(proof => proof.project_id === ref.project_id && proof.key === ref.receipt_key
      && proof.source_kind === 'receipt' && proof.source_id === `${ref.source_kind}:${ref.source_id}`
      && proof.session_id === ref.session_id && proof.digest === ref.receipt_key && proof.durable === 1);
    if (!body || !receipt) {
      throw new RelationalSnapshotError('the snapshot of raw_archive_refs lacks verified body or receipt; no artifact was published');
    }
  }
}

/** A relationally closed snapshot must also resolve each exact entry in its proved objects. */
export async function assertBundleObjectClosure(env: ContentStore, snapshot: ReadonlyMap<string, readonly Row[]>): Promise<void> {
  const reader = bundleContentEnv(env);
  for (const event of snapshot.get('events') ?? []) {
    if (event.payload_format !== 'archived') continue;
    await readBundleEntry(reader,{projectId:event.project_id as string,bundleId:event.bundle_id as number,
      entry:event.bundle_entry as number,kind:'event',resourceId:event.event_id as string,
      eventId:event.event_id as string,envelopeHash:event.envelope_hash as string,tokenId:event.token_id as string});
  }
}

const CAPTURE_PARENTS = TABLE_DECLARATIONS.flatMap(({ table, parents }) =>
  (parents ?? []).flatMap(edge => edge.capture === undefined ? [] : [{
    table, parent: edge.parent, order: edge.capture, childColumns: Object.keys(edge.join),
    parentColumns: Object.values(edge.join), where: Object.entries(edge.where ?? {}),
  }]),
).sort((left, right) => left.order - right.order);

const CAPTURE_PARENT_LABELS = {
  sessions: 'session',
  transcripts: 'transcript',
} satisfies Record<Extract<LogicalParent, { capture: number }>['parent'], string>;

/** Every capture row requires the parent through which the Deployment reads it. */
export function assertCaptureClosure(snapshot: ReadonlyMap<string, readonly Row[]>): void {
  const parentKeys = new Map<string, ReadonlySet<string>>();
  for (const { table, parent, childColumns, parentColumns, where } of CAPTURE_PARENTS) {
    const children = snapshot.get(table);
    if (!children?.length) continue;
    const index = JSON.stringify([parent, parentColumns]);
    let keys = parentKeys.get(index);
    if (!keys) {
      keys = new Set((snapshot.get(parent) ?? []).map(row => JSON.stringify(parentColumns.map(column => row[column]))));
      parentKeys.set(index, keys);
    }
    if (children.some(row => where.every(([column, value]) => row[column] === value)
      && !keys.has(JSON.stringify(childColumns.map(column => row[column]))))) {
      throw new RelationalSnapshotError(`the snapshot of ${table} names a missing ${CAPTURE_PARENT_LABELS[parent]}; no artifact was published`);
    }
  }
  assertArchivedContentClosure(snapshot);
}
