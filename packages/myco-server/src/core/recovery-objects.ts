import { PROJECT_ID_SEGMENT } from '@goondocks/myco-shared/member-protocol';
import { NEXT_S8C } from '../db/schema-vNEXT-s8c.js';
import { isProjectId } from '../db/project-id.js';
import { BLOB_KEY_GRAMMAR } from '../ingest/kinds.js';
import { blobArtifactKey, GENERATION_GRAMMAR, snapshotBlobObject } from './blob-objects.js';
import { sha256Hex } from '../hash.js';
import type { BlobStore } from './adapters.js';
import { emit } from '../telemetry.js';
import { REGISTERED_BLOB_OBJECTS } from './blob-references.js';

export const BACKUP_KEY_PREFIX = 'backups/';
export const RESTORE_UPLOAD_PREFIX = 'restores/';
export const RESTORE_UPLOAD_SUFFIX = '.jsonl';
export const LEGACY_CONTACT_EXPORT_PREFIX = 'exports/legacy-worker-contacts/';
export const VECTOR_PAGE_PREFIX = 'vector-pages/';
/** The one object a storing check writes and removes again. No row names it, so recovery copies nothing of it. */
export const STORING_CHECK_KEY = 'checks/storing';
const BLOBS_SCHEMA = 2;
const BACKUP_CATALOGUE_SCHEMA = 13;
const LEGACY_CONTACT_EXPORT_SCHEMA = 772;
const contactName = /^[0-9a-f]{64}\.json$/;
const vectorName = new RegExp(`^(?![.]{1,2}/)(${PROJECT_ID_SEGMENT})/${GENERATION_GRAMMAR.source.slice(1)}`);
export const vectorPageProject = (key: string): string | null =>
  key.startsWith(VECTOR_PAGE_PREFIX) ? vectorName.exec(key.slice(VECTOR_PAGE_PREFIX.length))?.[1] ?? null : null;

export const RECOVERY_OMISSION_REASONS = ['source_missing', 'restore_ended', 'legacy_unrecorded'] as const;
export interface RecoveryOmission { key: string; reason: typeof RECOVERY_OMISSION_REASONS[number] }
type LiveOmission = Exclude<RecoveryOmission['reason'], 'legacy_unrecorded'>;

const runningUpload = { key: 'upload_key', only: { column: 'state', value: 'running' } } as const;
export const objectEligibilitySql = ({ key, only }: { key: string; only?: { column: string; value: string } }): string =>
  only === undefined ? '' : `${only.column}='${only.value}' AND ${key} IS NOT NULL`;

type DirectObject = {
  table: string; key: string; sinceSchema: number;
  size?: string; digest: string; optionalDigest?: true;
  only?: { column: string; value: string };
  prefix: string;
  name: RegExp;
  legacy?: true;
  onAbsent?: LiveOmission;
  journaledByOwner?: true;
  digestInName?: true;
};

const jsonlName = /^[A-Za-z0-9_-]+\.jsonl$/;

export const RECOVERY_OBJECT_DISPOSITIONS = [
  { ...REGISTERED_BLOB_OBJECTS, sinceSchema: BLOBS_SCHEMA, disposition: 'registered' },
  { table: 'backups', key: 'key', sinceSchema: BACKUP_CATALOGUE_SCHEMA, disposition: 'carry', size: 'size_bytes', digest: 'sha256', optionalDigest: true,
    prefix: BACKUP_KEY_PREFIX, name: jsonlName },
  // A terminal restore retains its upload key for history. Its input belongs to the release journal.
  { table: 'restore_jobs', ...runningUpload, sinceSchema: NEXT_S8C, disposition: 'carry', size: 'upload_size', digest: 'artifact_sha256',
    prefix: RESTORE_UPLOAD_PREFIX, name: jsonlName, legacy: true, onAbsent: 'restore_ended', journaledByOwner: true },
  // Contact exports record a digest and row count. The copy measures size.
  { table: 'legacy_contact_exports', key: 'object_key', sinceSchema: LEGACY_CONTACT_EXPORT_SCHEMA, disposition: 'carry', digest: 'sha256',
    prefix: LEGACY_CONTACT_EXPORT_PREFIX, name: contactName, legacy: true, onAbsent: 'source_missing', digestInName: true },
  { table: 'embedding_vector_pages', key: 'object_key', disposition: 'rebuild', prefix: VECTOR_PAGE_PREFIX, name: vectorName,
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
  | { table: string; key: string; disposition: 'discard'; reason: string }
  | { table: string; key: string; disposition: 'rebuild'; reason: string; prefix: string; name: RegExp }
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
  if (typeof key !== 'string' || !inNamespace(entry, key) || (entry.digestInName && key !== `${entry.prefix}${sha256}.json`)) throw new Error(`a ${entry.table} row has an invalid object key`);
  return { key, source: key, bytes, sha256 };
}

export const matchesInventoryObject = (expected: Pick<InventoryObject, 'bytes' | 'sha256'>, actual: { bytes: number; sha256: string }): boolean =>
  (expected.bytes === null || expected.bytes === actual.bytes) && (expected.sha256 === null || expected.sha256 === actual.sha256);

const inNamespace = (entry: { prefix: string; name: RegExp }, key: string): boolean =>
  key.startsWith(entry.prefix) && entry.name.test(key.slice(entry.prefix.length));

const directFamily = (key: string): Carried | undefined =>
  RECOVERY_OBJECT_INVENTORY.find((entry): entry is Carried => entry.disposition === 'carry' && inNamespace(entry, key));

export const heldJournalNamespaces = RECOVERY_OBJECT_DISPOSITIONS.flatMap(entry =>
  entry.disposition === 'carry' && 'journaledByOwner' in entry ? [entry.prefix] : []);

/** Project IDs can share names with declared families. Writers and inventory readers own the shape within a namespace. */
export function guardDeploymentBlobWrites(store: BlobStore): BlobStore {
  return {
    ...store,
    async put(key, body, options) {
      const separator = key.indexOf('/');
      const projectContent = separator > 0 && separator < key.length - 1 && isProjectId(key.slice(0, separator));
      const declared = projectContent || RECOVERY_OBJECT_DISPOSITIONS.some(entry =>
        'prefix' in entry && key.length > entry.prefix.length && key.startsWith(entry.prefix));
      if (!declared) throw new Error(`undeclared stored-object namespace for ${key}; declare it in core/recovery-objects.ts`);
      return store.put(key, body, options);
    },
  };
}

/** The declaration an attempt must share with the build advancing it. */
export const recoveryInventoryIdentity = (): Promise<string> => sha256Hex(JSON.stringify(RECOVERY_OBJECT_INVENTORY.map(entry => ({
  ...entry, ...recoveryObjectColumns(entry), ...(entry.disposition === 'carry' ? { name: entry.name.source } : {}),
}))));

export async function classifyRecoveryAbsence(key: string, importUnfinished?: (key: string) => Promise<boolean>): Promise<LiveOmission | null> {
  const policy = directFamily(key)?.onAbsent;
  if (policy === 'source_missing') return policy;
  if (policy === 'restore_ended' && await importUnfinished?.(key)) return policy;
  return null;
}

export function recordMissingRecoveryObject(omission: RecoveryOmission): void {
  if (omission.reason === 'source_missing') emit({ kind: 'recovery_contact_export_missing', object_key: omission.key });
}

export function reportRecoveryOmission({ key, reason }: RecoveryOmission): string {
  const causes = {
    source_missing: 'the contact export was absent from the source store',
    restore_ended: 'the import it was uploaded for never finished, and its upload is no longer stored',
    legacy_unrecorded: 'the older receipt did not cover this object family',
  };
  return `Uncopied recovery object ${key} (${reason}): ${causes[reason]}.`;
}

/** Older receipts omitted whole off-register families. Current receipts explicitly record each allowed absence. */
export function recoveryOmissions(
  expected: ReadonlyMap<string, unknown>, copied: ReadonlySet<string>, declared: readonly RecoveryOmission[] | undefined, complete: boolean,
): RecoveryOmission[] {
  const omissions = [...(declared ?? [])];
  const keys = new Set<string>();
  const copiedFamilies = new Set([...copied].map(key => directFamily(key)?.table));
  const legacyFamilies = new Set(omissions.filter(object => object.reason === 'legacy_unrecorded').map(object => directFamily(object.key)?.table));
  for (const omission of omissions) {
    const family = directFamily(omission.key);
    if (keys.has(omission.key) || copied.has(omission.key) || !expected.has(omission.key)
      || (omission.reason === 'legacy_unrecorded' ? !family?.legacy || copiedFamilies.has(family.table)
        : family?.onAbsent !== omission.reason || legacyFamilies.has(family?.table))) {
      throw new Error(`invalid uncopied recovery object: ${omission.key}`);
    }
    keys.add(omission.key);
  }
  for (const key of expected.keys()) {
    if (legacyFamilies.has(directFamily(key)?.table) && !keys.has(key)) throw new Error(`invalid legacy recovery coverage: ${key}`);
  }
  if (!complete) return omissions;
  for (const key of expected.keys()) {
    if (copied.has(key) || keys.has(key)) continue;
    const family = directFamily(key);
    if (declared !== undefined || !family?.legacy || copiedFamilies.has(family.table)) {
      throw new Error(`recovery object coverage does not match its database: missing ${key}`);
    }
    omissions.push({ key, reason: 'legacy_unrecorded' });
  }
  return omissions;
}
