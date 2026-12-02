import { NEXT_S1C } from '../db/schema-vNEXT-s1c.js';
import { NEXT_S8C } from '../db/schema-vNEXT-s8c.js';
import { BLOB_KEY_GRAMMAR } from '../ingest/kinds.js';
import { blobArtifactKey, snapshotBlobObject } from './blob-objects.js';
import { REGISTERED_BLOB_OBJECTS } from './blob-references.js';

export const BACKUP_KEY_PREFIX = 'backups/';
export const RESTORE_UPLOAD_PREFIX = 'restores/';
export const LEGACY_CONTACT_EXPORT_PREFIX = 'exports/legacy-worker-contacts/';

const runningUpload = { key: 'upload_key', only: { column: 'state', value: 'running' } } as const;
export const objectEligibilitySql = ({ key, only }: { key: string; only?: { column: string; value: string } }): string =>
  only === undefined ? '' : `${only.column}='${only.value}' AND ${key} IS NOT NULL`;
export const RUNNING_RESTORE_UPLOAD = objectEligibilitySql(runningUpload);

type DirectObject = {
  table: string; key: string; sinceSchema: number;
  size?: string; digest: string; optionalDigest?: true;
  only?: { column: string; value: string };
  accepts: (key: string, digest: string | null) => boolean;
};

const jsonlKey = (prefix: string, key: string): boolean =>
  key.startsWith(prefix) && /^[A-Za-z0-9_-]+\.jsonl$/.test(key.slice(prefix.length));

export const RECOVERY_OBJECT_DISPOSITIONS = [
  { ...REGISTERED_BLOB_OBJECTS, sinceSchema: 2, disposition: 'registered' },
  { table: 'backups', key: 'key', sinceSchema: 13, disposition: 'carry', size: 'size_bytes', digest: 'sha256', optionalDigest: true,
    accepts: (key) => jsonlKey(BACKUP_KEY_PREFIX, key) },
  // A terminal restore retains its upload key for history. Its input belongs to the release journal.
  { table: 'restore_jobs', ...runningUpload, sinceSchema: NEXT_S8C, disposition: 'carry', size: 'upload_size', digest: 'artifact_sha256',
    accepts: (key) => jsonlKey(RESTORE_UPLOAD_PREFIX, key) },
  // Contact exports record a digest and row count. The copy measures size.
  { table: 'legacy_contact_exports', key: 'object_key', sinceSchema: NEXT_S1C, disposition: 'carry', digest: 'sha256',
    accepts: (key, digest) => key === `${LEGACY_CONTACT_EXPORT_PREFIX}${digest}.json` },
  { table: 'embedding_vector_pages', key: 'object_key', disposition: 'rebuild',
    reason: 'Recovery rebuilds the semantic search data from the stored source content.' },
  { table: 'backup_publications', key: 'key', disposition: 'discard',
    reason: 'In-flight backup publication authority is cleared on recovery. Published bytes belong to backups.' },
  { table: 'blob_reservations', key: 'reservation_id', disposition: 'discard',
    reason: 'A reservation names an unpublished blob generation. Recovery clears upload authorities.' },
  { table: 'object_settlement_intents', key: 'physical', disposition: 'discard',
    reason: 'Unsettled writes are cleared on recovery. Settled bytes belong to their registered owner.' },
  { table: 'object_releases', key: 'physical', disposition: 'discard',
    reason: 'Terminal owners hand their bytes to the deletion journal. Recovery clears the journal.' },
  { table: 'object_reconciliation_cursor', key: 'physical', disposition: 'discard',
    reason: 'This key is a walk position. Recovery starts the walk at the beginning.' },
  { table: 'object_store_reconciliation', key: 'after_key', disposition: 'discard',
    reason: 'This key is a store listing position. Recovery starts the walk at the beginning.' },
] as const satisfies readonly (
  | (typeof REGISTERED_BLOB_OBJECTS & { sinceSchema: number; disposition: 'registered' })
  | (DirectObject & { disposition: 'carry' })
  | { table: string; key: string; disposition: 'rebuild' | 'discard'; reason: string }
)[];

type Registered = typeof REGISTERED_BLOB_OBJECTS & { sinceSchema: number; disposition: 'registered' };
type Carried = DirectObject & { disposition: 'carry' };
export type RecoveryObjectInventory = Registered | Carried;
export const RECOVERY_OBJECT_INVENTORY: readonly RecoveryObjectInventory[] =
  RECOVERY_OBJECT_DISPOSITIONS.filter(entry => entry.disposition === 'registered' || entry.disposition === 'carry');

/** The expected source fingerprint. Some catalogues record only the size or only the digest. */
export interface InventoryObject { key: string; source: string; bytes: number | null; sha256: string | null }

export function recoveryObjectColumns(entry: RecoveryObjectInventory) {
  return entry.disposition === 'registered'
    ? { required: [entry.project, entry.key, entry.size], optional: [entry.generation] }
    : { required: [entry.key, ...(entry.size ? [entry.size] : []), ...(entry.only ? [entry.only.column] : []),
      ...(entry.optionalDigest ? [] : [entry.digest])], optional: entry.optionalDigest ? [entry.digest] : [] };
}

export function recoveryObjectFromRow(entry: RecoveryObjectInventory, at: (column: string) => unknown): InventoryObject | null {
  const key = at(entry.key);
  const size = entry.size === undefined ? null : at(entry.size);
  if (entry.disposition === 'carry' && entry.only && (at(entry.only.column) !== entry.only.value || key === null)) return null;
  if (entry.size !== undefined && (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)) {
    throw new Error(`a ${entry.table} row has an invalid object size`);
  }
  const bytes = size as number | null;
  if (entry.disposition === 'registered') {
    const blob = snapshotBlobObject({ project_id: at(entry.project), key, generation: at(entry.generation) });
    return { key: blobArtifactKey(blob.projectId, blob.key), source: blob.objectKey, bytes, sha256: blob.key };
  }
  const digest = at(entry.digest);
  if (digest === null ? !entry.optionalDigest : typeof digest !== 'string' || !BLOB_KEY_GRAMMAR.test(digest)) {
    throw new Error(`a ${entry.table} row has an invalid object digest`);
  }
  const sha256 = typeof digest === 'string' ? digest : null;
  if (typeof key !== 'string' || !entry.accepts(key, sha256)) throw new Error(`a ${entry.table} row has an invalid object key`);
  return { key, source: key, bytes, sha256 };
}

export const matchesInventoryObject = (expected: Pick<InventoryObject, 'bytes' | 'sha256'>, actual: { bytes: number; sha256: string }): boolean =>
  (expected.bytes === null || expected.bytes === actual.bytes) && (expected.sha256 === null || expected.sha256 === actual.sha256);
