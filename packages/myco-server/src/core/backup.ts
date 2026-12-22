import { membershipRestore, upgradeProjectMemberships, MEMBERSHIP_RESTORE_CONFLICT, COUNTER_MISMATCH } from '../db/identity/project-memberships.js';
import { MembershipRestoreAhead, MembershipRestoreConflict } from '../db/identity/membership-restore.js';
import { carriedProjectRemoteNames, heldProjectRemoteCount, restoreProjectRemote } from '../db/storage/project-remote-restore.js';
import type { ExportApply, OwnedRestorerName } from '../db/table-declaration.js';
import {
  EXCLUDED_TABLES, EXPORT_ORDER, RETIRED_FORMAT_TABLES, RETIRED_INPUT_TABLES, RETIRED_TABLES, EXPORT_APPLY,
} from '../db/table-declarations.js';
import { BACKUP_KEY_PREFIX } from './recovery-objects.js';
import { initializeCurationHistory } from '../db/spores/curation-history.js';
import { ContentLimitReached } from './content-budget.js';
import { classify, emit } from '../telemetry.js';
import { pinBackup } from '../db/storage/backup-pin.js';
import { readBackupRow, type BackupVerification, type BackupVerificationDetail } from '../db/storage/backup-list.js';
import { recordBackupVerification } from '../db/storage/backup-verification.js';
import { reservedRestoreOffset } from '../db/raw/restore-revisions.js';
import { resetProjectionCatchup } from '../db/projections/catchup.js';
import { restoreRunBodyStatement } from '../db/runs/body-restore.js';
import {
  clearArchivedTranscriptRanges,
  restoreTranscriptSegmentStatement,
} from '../db/documents/ranges.js';
import { excludeDeletedRestoreRows, excludeDeletedSnapshotRows, excludeRetiredRuns, restoreBlobReferences } from './restore-rows.js';
import { eventReferenceStatement } from '../db/event-references.js';
import { archivedEventMetadata } from '../db/document-tables.js';
import { estimateInvalidationStatements } from '../db/meta/budget-estimates.js';
import { storedDeploymentId, storedSchemaVersion } from '../db/meta/deployment.js';
import { restoreAttemptStatement,restoreAgentStateStatement,attemptRestoreComparison,portableAttemptRow } from './attempt-accounting.js';
import { LAST_RELEASE_RESTORING_RETIRED_FORMAT } from './retired-format-release.js';
import { nextPackHolderTally, restorePackPage, type PackHolderTally } from './session-pack-restore.js';
import { portableSnapshotPacks, isSessionPackProof, snapshotPackReader } from './session-pack-snapshot.js';
import { EXPORT_TOO_LARGE_WORDS, retiredBackupNotice, retiredBackupTable, type ImportSessionNote } from '@goondocks/myco-shared/backup-words';
import { expireCarriedDeviceRequest } from '../auth/device.js';
import { judgeImportedAgents } from './imported-agents.js';
import { currentRecords } from './retired-records.js';
import { endUnpurposed, originalMembers, requirePlaced, restoredEvidence, saysWhoIsWhere, takenUnplaced } from './restored-placement.js';
import { restoreGuard } from '../db/identity/placement-guard.js';
import { ownAgents } from '../db/runs/state.js';
import type { RestoredEvidence } from '../db/identity/membership-evidence.js';
import { endPendingExchanges } from './pending-exchanges.js';
import { FOREIGN_LINEAGE_REVOKER, HARNESS_MEMBER_ID } from '../constants.js';
import { restoreAuthorityReceipt, restoreSelectsOwner } from '../db/identity/restored-authority.js';
import { commit, commitNamed, refused, refusedByStore, type BindValue, type Bound } from '../db/index.js';
import { boundWriteGuardStore } from '../db/kernel/guarded-store.js';
import { readRestorePublication, recordRestorePublication, restoreJobAt, RESTORE_JOB_MOVED } from '../db/recovery/restore-jobs.js';
import { restoreOwnership, restoreSetupCompletion } from '../db/identity/ownership.js';
import { restoreTableKey } from '../db/recovery/restore-keys.js';
import { reserveRawRestore } from './raw-claims.js';
import { heldTables } from '../db/backup/reads.js';
import { claimRestoreTable, readRestoreProgress, restoredRowsHeld, restoredRowsDiffer, restoredRowsDisagree, advanceRestoreProgress } from '../db/recovery/restore-progress.js';
import { restoredRow, restoredRawResource, restoredOrderedRow, restoredBundle, restoredTranscript, restoredContentProof, referencedEventHeld, type RestoreOwner } from '../db/recovery/restore-inserts.js';
import { heldByKeyCount, heldBundleByObject, unusedBundleRemoval } from '../db/recovery/restore-held.js';
import { restoreTranscriptReference } from '../db/recovery/transcript-reference.js';
import { hasRunRetirementConflict, restoreRunRetirement, RUN_RETIREMENT_CONFLICT } from '../db/runs/retention.js';
/**
 * Deployment backup and restore.
 *
 * A backup is one text artifact in the object store: a header line naming the
 * Deployment, the stamped schema version, and per-table row counts, then one
 * JSON line per row. Restore rebuilds parameterized `INSERT OR IGNORE`
 * statements from each line's own keys and applies them in bounded batches —
 * additive, never overwriting, idempotent under a re-run. The store's rows are
 * the whole artifact; object-store bytes (attachments, transcript segments)
 * live in the bucket already and are not duplicated into it.
 */
import type { BlobStore, RelationalStore } from './adapters.js';
import { sha256Hex, sha256HexOf, utf8 } from '../hash.js';
import { readStoredObject } from './stored-object.js';
import {
  publishBackupObject,
  referencedBlobsOf,
  releaseBlobs,
} from './object-release.js';
import {
  registeredBlobsWrite,
  unregisteredAmong,
  recordBlobCandidates,
} from '../db/storage/release-queue.js';
import { assertArchivedContentClosure, assertBundleObjectClosure, assertCaptureClosure, relationalSnapshot, RelationalSnapshotTooLargeError } from './relational-snapshot.js';
import { verifyBundleArtifact, type BundleEntryIdentity } from './archive-bundle.js';
import { queueDocumentEvent } from '../db/capture/event-write.js';
import { archivedEventRestore } from '../db/events/archived-event-restore.js';
import { clearDeletedParentsStatement } from '../db/sessions/tombstones.js';
import { restoreExtractionAck } from '../db/learning/extraction-ack-restore.js';
import { admitRestoredArtifacts, ArtifactRestoreRefused, restoreSessionArtifactStatement } from './session-artifacts.js';
import { restoredPin, restoreSchemeDecisions, restoreRecordSchemeDecisions } from '../db/documents/restore-pins.js';
import type { PromptIdScheme } from '@goondocks/myco-shared/prompt-identity';
import { authorizeRestore, RestoreAuthorizationError, type RestoreAuthorization } from './restore-authorization.js';

export const BACKUP_FORMAT = 'myco-backup/1';
/** The largest artifact the create path assembles; past this, a backup is refused loudly, never truncated. */
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
/** The largest request body the upload-restore route admits; sized past the artifact bound so a JSON-escaped artifact still fits. */
export const MAX_UPLOAD_BODY_BYTES = 80 * 1024 * 1024;
/** The only shape a restored column name may take; anything else in an artifact is refused before it reaches a statement. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Rows per applied batch on restore; one statement per row keeps every statement under the bind-count bound. */
const RESTORE_CHUNK_ROWS = 20;

function tablesWithApply(matches: (apply: ExportApply) => boolean): string[] {
  return EXPORT_ORDER.filter((table) => {
    const apply = EXPORT_APPLY.get(table);
    return apply !== undefined && matches(apply);
  });
}

/**
 * Append-only tables whose integer id IS the insertion order. Their ids are
 * per-database, so an additive merge into a populated table would drop rows
 * that collide on id while looking idempotent. A restore claims an empty
 * table and resumes only the same artifact; unclaimed history is skipped.
 */
export const EMPTY_ONLY_TABLES: ReadonlySet<string> = new Set(tablesWithApply(({ write }) => write === 'emptyOnly'));

/**
 * Carried tables whose rows let someone act here: a bearer secret's hash, which presenting the secret proves, or a
 * member's linked GitHub account, which a dashboard sign-in proves. An artifact from another Deployment inserts every
 * row of these already revoked, by `FOREIGN_LINEAGE_REVOKER`, so the rows keep the attribution its history names and
 * none of them authenticates here. A member row so held stays listed until the owner re-admits it by assigning a
 * role; a credential, key or grant so revoked never authenticates again. The Deployment's own runtime member, and
 * every row the destination already holds, are untouched. A same-lineage restore inserts them as they are.
 */
export const FOREIGN_AUTHORITY_TABLES: readonly string[] = tablesWithApply(({ foreignAuthority }) => foreignAuthority === true);
/** What a foreign-lineage preview tells the owner about the people and access the artifact carries. */
export const FOREIGN_AUTHORITY_NOTICE = 'People from the other server are listed here but cannot sign in until the owner re-admits them on the People page. Its machine sign-ins, runner credentials, enrollment and account-link keys, and external agent grants arrive revoked and cannot be used here: enroll machines, register runners and issue agent grants again on this server. This server keeps its own owner.';

interface ForeignAuthorityExclusion {
  /** The `FOREIGN_AUTHORITY_TABLES` this artifact holds rows for. */
  tables: string[];
  notice: string;
}

export interface BackupHeader {
  format: string;
  deploymentId: string;
  schemaVersion: number;
  createdAt: number;
  producer: string;
  counts: Record<string, number>;
}

export interface BackupIndexRow {
  id: string;
  key: string;
  created_at: number;
  size_bytes: number;
  counts_json: string;
  schema_version: number;
  producer: string;
  pinned: number;
  /** SHA-256 of the stored artifact bytes, recorded with the row by the backup writer; null for a row that carries no recorded digest. */
  sha256: string | null;
}

export class BackupApplyError extends Error {
  /** `cause` is the store error a write met, when the refusal wraps one rather than naming a rule of the restore. */
  constructor(readonly table: string, detail: string, cause?: unknown) {
    super(`the artifact could not be applied at ${table}: ${detail}; committed chunks are preserved; retry the same artifact after resolving the error`, cause === undefined ? undefined : { cause });
    this.name = 'BackupApplyError';
  }
}
export class BackupMembershipAheadError extends BackupApplyError {
  readonly code;
  constructor(table: string, refusal: MembershipRestoreAhead) {
    super(table, refusal.message, refusal);
    this.name = 'BackupMembershipAheadError';
    this.message = refusal.message;
    this.code = refusal.code;
  }
}
/**
 * A backup holding content in the format before session documents. Nothing is restored from it: a backup taken after
 * the format change restores, or a complete recovery artifact, which carries the stored bytes.
 */
export class BackupFormatRetiredError extends Error {
  readonly code = 'artifact_format_retired';
  /** The release that still restores this backup, or null while no release has shipped without it. */
  readonly restoresOn = LAST_RELEASE_RESTORING_RETIRED_FORMAT;
  constructor(readonly counts: Readonly<Record<string, number>>) {
    const held = Object.entries(counts).map(([table, rows]) => `${rows} ${table}`).join(', ');
    super(`artifact_format_retired: this backup holds content in the format before session documents (${held} rows), which this release does not restore, so nothing was restored from it. Restore a backup taken after the format change, or recover the Deployment from a complete recovery artifact with \`myco server restore --from <directory>\`, which carries the stored bytes`);
    this.name = 'BackupFormatRetiredError';
  }
}
/**
 * An additive restore whose rows need blobs this Deployment does not register. The artifact carries rows alone, never
 * object bytes, so a row naming an absent blob would register or reference bytes that do not exist.
 */
export class BackupObjectsMissingError extends Error {
  constructor(readonly missing: number) {
    super(`the export needs ${missing} stored file${missing === 1 ? '' : 's'} this server does not hold; an export carries no stored files, so nothing was imported from it. To move a whole server, recover it from a complete recovery copy with \`myco server restore\` instead`);
    this.name = 'BackupObjectsMissingError';
  }
}
export class BackupTooLargeError extends Error {
  constructor(bytes: number) {
    super(`${EXPORT_TOO_LARGE_WORDS} This export would take ${bytes} bytes; an export file holds at most ${MAX_BACKUP_BYTES}.`);
    this.name = 'BackupTooLargeError';
  }
}

const encoder = new TextEncoder();

/** Enforce the artifact limit in the encoding written to the object store. */
export function assertBackupSize(text: string, previousBytes = 0): number {
  const bytes = previousBytes + encoder.encode(text).byteLength;
  if (bytes > MAX_BACKUP_BYTES) throw new BackupTooLargeError(bytes);
  return bytes;
}
export class BackupIntegrityError extends Error {
  constructor(readonly id: string, evidence: 'size' | 'sha256') {
    super(`the stored export ${id} does not match the ${evidence === 'sha256' ? 'SHA-256 digest' : 'size'} recorded when it was created; it was not previewed, imported or downloaded`);
    this.name = 'BackupIntegrityError';
  }
}
export class BackupLineageError extends Error {
  constructor(readonly dumpId: string, readonly liveId: string) {
    super('the export comes from another server; importing it must be asked for explicitly');
    this.name = 'BackupLineageError';
  }
}
export class BackupSchemaError extends Error {
  constructor(readonly dumpVersion: number, readonly liveVersion: number) {
    super(`the export carries schema version ${dumpVersion} and this server is at ${liveVersion}; update this server first`);
    this.name = 'BackupSchemaError';
  }
}

/** The lineage id the v13 migration seeded. A store this reads on predates nothing: the migration runs first on both targets. */
export async function deploymentId(db: RelationalStore): Promise<string> {
  const value = await storedDeploymentId(db);
  if (value === null) throw new Error('this store carries no deployment_id; its migrations have not run');
  return value;
}

const MACHINE_REPORT_COLUMNS = new Set(['settings_cached_revision', 'settings_cached_values', 'settings_report_order', 'settings_contract_supported']);

/** Portable machine identities carry no confirmation of the attached member's current cache. */
function portableRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  if(table==='agent_run_attempts')return portableAttemptRow(row);
  return table === 'machine_claims' ? Object.fromEntries(Object.entries(row).filter(([column]) => !MACHINE_REPORT_COLUMNS.has(column))) : row;
}

/** Encodes the tables held by one schema snapshot without publishing an artifact. */
export async function backupSnapshot(
  db: RelationalStore, blobs: BlobStore, opts: { producer: string; now: number },
): Promise<{ header: BackupHeader; bytes: Uint8Array<ArrayBuffer> }> {
  // A store at an older schema carries the tables its schema holds; its header names that schema.
  const present = await heldTables(db, EXPORT_ORDER);
  const captured = await relationalSnapshot(db, ['schema_meta', ...EXPORT_ORDER.filter((table) => present.has(table))], MAX_BACKUP_BYTES).catch((error: unknown) => {
    if (error instanceof RelationalSnapshotTooLargeError) throw new BackupTooLargeError(error.bytes);
    throw error;
  });
  const liveRows = await excludeDeletedSnapshotRows(captured, blobs);
  assertCaptureClosure(liveRows);
  await assertBundleObjectClosure({db,blobs},liveRows);
  const snapshot = await portableSnapshotPacks(db, liveRows, opts.now);
  const meta = new Map(snapshot.get('schema_meta')!.map((row) => [row.key, row.value]));
  const lineage = meta.get('deployment_id');
  if (typeof lineage !== 'string') throw new Error('this store carries no deployment_id; its migrations have not run');
  const stamped = Number(meta.get('version'));
  const counts: Record<string, number> = {};
  const lines: string[] = [];
  let bytes = 0;
  for (const table of EXPORT_ORDER) {
    counts[table] = 0;
    for (const columns of snapshot.get(table) ?? []) {
      const line = JSON.stringify({ t: table, r: portableRow(table, columns) });
      bytes = assertBackupSize(`${line}\n`, bytes);
      lines.push(line);
      counts[table] = counts[table]! + 1;
    }
  }

  const header: BackupHeader = {
    format: BACKUP_FORMAT, deploymentId: lineage, schemaVersion: stamped,
    createdAt: opts.now, producer: opts.producer, counts,
  };
  const headerLine = JSON.stringify(header);
  assertBackupSize(`${headerLine}\n`, bytes);

  return { header, bytes: utf8([headerLine, ...lines].join('\n') + '\n') };
}

/** Create one backup artifact and its index row; answers the index row written. */
export async function createBackup(db: RelationalStore, blobs: BlobStore, opts: { producer: string; now: number }): Promise<BackupIndexRow> {
  const { header, bytes: artifact } = await backupSnapshot(db,blobs,opts);
  const { deploymentId: lineage, schemaVersion: stamped, counts } = header;
  const id = `bk_${crypto.randomUUID()}`;
  const key = `${BACKUP_KEY_PREFIX}${lineage}__${opts.now}__${id}.jsonl`;
  const sha256 = await sha256HexOf(artifact);
  return publishBackupObject(db, blobs, key,
    () => blobs.put(key, new Response(artifact).body, { sha256, httpMetadata: { contentType: 'application/jsonl' } }),
    size => {
      const row: BackupIndexRow = {
        id, key, created_at: opts.now, size_bytes: size,
        counts_json: JSON.stringify(counts), schema_version: stamped, producer: opts.producer, pinned: 0, sha256,
      };
      return row;
    });
}


const decoder = new TextDecoder();

type StoredArtifactCheck = { detail: null; bytes: Uint8Array<ArrayBuffer> } | { detail: BackupVerificationDetail };

/** One stored artifact against the size and digest its row recorded. A row with no digest is held to its size alone. */
async function checkStoredArtifact(blobs: BlobStore, row: BackupIndexRow): Promise<StoredArtifactCheck> {
  const stored = await readStoredObject(blobs, row.key, row.size_bytes);
  if (stored.kind === 'absent') return { detail: 'absent' };
  if (stored.kind === 'size_mismatch') return { detail: 'size' };
  if (row.sha256 !== null && await sha256HexOf(stored.bytes) !== row.sha256) return { detail: 'sha256' };
  return { detail: null, bytes: stored.bytes };
}

/** A read that found a bad artifact says so on its row; the read's own refusal stands whether or not this write lands. */
async function recordFailedCheck(db: RelationalStore, row: BackupIndexRow, detail: BackupVerificationDetail): Promise<void> {
  try { await recordBackupVerification(db, { id: row.id, key: row.key, state: 'failed', checkedAt: Date.now(), detail }); }
  catch (error) { emit({ kind: 'backup_verification_record_failed', error_class: classify(error) }); }
}

/**
 * One stored artifact, held to the evidence its row recorded before any caller
 * reads it. A recorded size past the artifact bound is refused unread. The
 * stored object must hold exactly the recorded size, read no further than it
 * (`readStoredObject`). A row that recorded a digest must match it; a row with
 * no recorded digest is held to its size alone.
 */
const readArtifact = async (db: RelationalStore, blobs: BlobStore, id: string): Promise<{ row: BackupIndexRow; text: string } | null> => {
  const row = await readBackupRow(db, id);
  if (row === null) return null;
  if (row.size_bytes > MAX_BACKUP_BYTES) throw new BackupTooLargeError(row.size_bytes);
  const checked = await checkStoredArtifact(blobs, row);
  if (checked.detail !== null) {
    await recordFailedCheck(db, row, checked.detail);
    if (checked.detail === 'absent') return null;
    throw new BackupIntegrityError(row.id, checked.detail);
  }
  return { row, text: decoder.decode(checked.bytes) };
};

/** Admit every table named by the artifact before any restore write. */
function artifactTable(table: string): void {
  if (!EXPORT_ORDER.includes(table) && !RETIRED_FORMAT_TABLES.includes(table) && !EXCLUDED_TABLES.has(table) && !RETIRED_INPUT_TABLES.has(table) && !RETIRED_TABLES.has(table)) {
    throw new BackupApplyError(table, 'unknown artifact table');
  }
}

/** Rows admitted for restore, and explicit retirement outcomes shared by preview and apply. */
function restoreRows(lines: Iterable<string>, header: BackupHeader): {
  rows: Array<{ t: string; r: Record<string, unknown> }>;
  tables: RestoreOutcome['tables'];
  retiredNotice?: string;
} {
  for (const table of Object.keys(header.counts ?? {})) artifactTable(table);
  const rows: Array<{ t: string; r: Record<string, unknown> }> = [];
  const tables: RestoreOutcome['tables'] = {};
  const retiredCounts: Record<string, number> = {};
  const retiredFormat: Record<string, number> = {};
  for (const line of lines) {
    if (line.length === 0) continue;
    const row = JSON.parse(line) as { t: string; r: Record<string, unknown> };
    artifactTable(row.t);
    if (RETIRED_FORMAT_TABLES.includes(row.t)) { retiredFormat[row.t] = (retiredFormat[row.t] ?? 0) + 1; continue; }
    if (EXCLUDED_TABLES.has(row.t) || RETIRED_INPUT_TABLES.has(row.t)) continue;
    const namespace = row.t === 'knowledge_release_state' ? row.r.namespace : undefined;
    const retiredTable = retiredBackupTable(row.t) ?? retiredBackupTable(namespace);
    if (retiredTable !== undefined) {
      retiredCounts[retiredTable] = (retiredCounts[retiredTable] ?? 0) + 1;
      const previous = tables[row.t]?.rows ?? 0;
      tables[row.t] = { rows: previous + 1, inserted: 0, skipped: 'retired' };
    } else rows.push(row);
  }
  if (Object.keys(retiredFormat).length > 0) throw new BackupFormatRetiredError(retiredFormat);
  const notice = retiredBackupNotice(retiredCounts, 'export');
  return { rows, tables, ...(notice === null ? {} : { retiredNotice: notice }) };
}

/** The admitted rows by table as they land at `at`: portable, and with the exchanges the artifact may not keep open ended. */
function arrivingRows(rows: Iterable<{ t: string; r: Row }>, header: BackupHeader, at: number, current: boolean): Map<string, Row[]> {
  const byTable = new Map<string, Row[]>();
  for (const { t, r } of rows) {
    const held = byTable.get(t) ?? [];
    held.push(t === 'device_requests' ? expireCarriedDeviceRequest(portableRow(t, r), at) : portableRow(t, r));
    byTable.set(t, held);
  }
  endPendingExchanges(byTable, header.schemaVersion, at);
  judgeImportedAgents(byTable, header.schemaVersion);
  if (current) currentRecords(byTable);
  return byTable;
}

/** What a restore at `now` would touch, answered from a verified artifact without executing its rows. */
export async function previewRestore(
  db: RelationalStore, blobs: BlobStore, id: string, documents?: Pick<RestoreDocuments, 'plan'>, now = Date.now(),
): Promise<{ header: BackupHeader; foreignLineage: boolean; authorityExcluded: ForeignAuthorityExclusion | null; tableKeys: string[]; tables: RestoreOutcome['tables']; retiredNotice?: string; documents?: DocumentRestoreSummary } | null> {
  const artifact = await readArtifact(db, blobs, id);
  if (artifact === null) return null;
  const newline = artifact.text.indexOf('\n');
  if (newline === -1) return null;
  const header = JSON.parse(artifact.text.slice(0, newline)) as BackupHeader;
  const tableKeys = new Set<string>();
  const admitted = restoreRows(artifact.text.slice(newline + 1).split('\n'), header);
  for (const row of admitted.rows) tableKeys.add(row.t);
  const foreignLineage = header.deploymentId !== (await deploymentId(db));
  const authorityExcluded = foreignLineage
    ? { tables: FOREIGN_AUTHORITY_TABLES.filter((table) => tableKeys.has(table)), notice: FOREIGN_AUTHORITY_NOTICE }
    : null;
  const planned = documents === undefined ? undefined : (await documents.plan(arrivingRows(admitted.rows, header, now, true))).summary;
  return { header, foreignLineage, authorityExcluded, tableKeys: [...tableKeys], tables: admitted.tables, ...(admitted.retiredNotice === undefined ? {} : { retiredNotice: admitted.retiredNotice }),
    ...(planned === undefined ? {} : { documents: planned }) };
}

/**
 * Another Deployment's authority lands revoked. A live member is held for re-admission; a member its source already
 * revoked keeps that revocation. Every credential, key and grant names `FOREIGN_LINEAGE_REVOKER`, keeping its own
 * instant when it already had one, so no exception that reads `revoked_by` admits it.
 */
function revokeForeignAuthority(byTable: ReadonlyMap<string, Record<string, unknown>[]>, now: number): void {
  for (const table of FOREIGN_AUTHORITY_TABLES) {
    for (const row of byTable.get(table) ?? []) {
      if (table === 'members') {
        if (row.id === HARNESS_MEMBER_ID || typeof row.revoked_at === 'number') continue;
        row.revoked_at = now;
      } else {
        row.revoked_at = typeof row.revoked_at === 'number' ? row.revoked_at : now;
      }
      row.revoked_by = FOREIGN_LINEAGE_REVOKER;
    }
  }
}

/** What a restore does to session documents, decided before any write: sessions converted and merged. */
interface DocumentRestoreSummary { convert: number; merge: number }
/**
 * The document side of a restore: a plan read before any write, then each session's documents restored and published
 * on their own once the rows are restored, a page of sessions at a time in key order.
 */
export interface RestoreDocuments {
  /** Every session the artifact holds document content for, by key, in the order a restore applies them. */
  sessions(byTable: ReadonlyMap<string, readonly Record<string, unknown>[]>): string[];
  /** What the restore will do to each session, decided over the destination before the restore writes anything. */
  plan(byTable: ReadonlyMap<string, readonly Record<string, unknown>[]>): Promise<{ summary: DocumentRestoreSummary; decisions: [string, string][] }>;
  /**
   * Restores the sessions after `after`, at most `limit`, as the plan before any write decided them: how many it
   * walked, and the last, or null once none remain.
   */
  apply(byTable: ReadonlyMap<string, readonly Record<string, unknown>[]>, page: { after: string | null; limit: number; now: number; decisions: readonly [string, string][] }): Promise<{
    sessions: number; last: string | null; notes: ImportSessionNote[];
  }>;
}

export interface RestoreOutcome {
  /** Publication entries created by the import's event inserts. */
  publicationRequeued?: number;
  danglingEventBlobs?: { table: string; projectId: string; eventId: string; key: string }[];
  retiredNotice?: string;
  /** Runs in the artifact that retention removed here, left out with their evidence. */
  retiredRunsExcluded?: number;
  documents?: DocumentRestoreSummary;
  /** What the import counted for each session it placed. */
  sessionNotes?: ImportSessionNote[];
  /** `reused` counts `blobs` rows this Deployment already registers, kept as they stand. */
  tables: Record<string, { rows: number; inserted: number; skipped?: string; reused?: number }>;
}

async function restoredCaptureReferences(db: RelationalStore, table: string, row: Readonly<Record<string, unknown>>, outcome: RestoreOutcome): Promise<Bound[]> {
  const missing = await unregisteredAmong(db, referencedBlobsOf(table, row, 'report'));
  if (missing.length > 0) {
    outcome.danglingEventBlobs ??= [];
    outcome.danglingEventBlobs.push(...missing.map(ref => ({ table, ...ref, eventId: String(row.event_id) })));
  }
  const absent = new Set(missing.map(ref => ref.key));
  const references = [...referencedBlobsOf(table, row, 'required'), ...referencedBlobsOf(table, row, 'report').filter(ref => !absent.has(ref.key))];
  return references.length === 0 ? [] : [registeredBlobsWrite(references)];
}

type ArtifactRow = Record<string, unknown>;
/** Artifact evidence that owned writes and key counts read during a pass. */
interface RestoreDecisions {
  parents: ReadonlyMap<string, ArtifactRow>;
  schemes: ReadonlyMap<string, PromptIdScheme | null>;
  projectRemoteNames?: ReadonlyMap<string, string>;
}
interface OwnedRowRestorer {
  decide?: (rows: readonly ArtifactRow[], schemaVersion: number) => Partial<RestoreDecisions>;
  write: (row: ArtifactRow, decided: RestoreDecisions) => Bound<unknown, 'write'>;
  heldCount?: (db: RelationalStore, rows: readonly ArtifactRow[], decided: RestoreDecisions) => Promise<number> | undefined;
}

/** Owned state restores through the capability that admits its writes. */
const OWNED_ROW_RESTORERS = {
  membership: { parent: 'members', admit: membershipRestore },
  agentState: { write: restoreAgentStateStatement },
  runBody: { write: restoreRunBodyStatement },
  attempt: { write: restoreAttemptStatement },
  extractionAck: { write: restoreExtractionAck },
  transcriptSegment: { write: restoreTranscriptSegmentStatement },
  sessionArtifact: { write: restoreSessionArtifactStatement },
  // A transcript is pinned with its insert, to the scheme its group is admitted to over the whole artifact.
  transcript: { write: (row, decided) => restoredTranscript(row, restoredPin(row, decided.schemes)) },
  projectRemote: {
    decide: (rows, schemaVersion) => ({ projectRemoteNames: carriedProjectRemoteNames(rows, schemaVersion) }),
    write: (row, decided) => restoreProjectRemote(row, decided.projectRemoteNames),
    heldCount: (db, rows, { projectRemoteNames }) => projectRemoteNames?.size
      ? heldProjectRemoteCount(db, rows, projectRemoteNames) : undefined,
  },
} satisfies Record<OwnedRestorerName, OwnedRowRestorer | { parent: 'members'; admit: typeof membershipRestore }>;

function ownedRowRestorer(table: string): OwnedRowRestorer | undefined {
  const write = EXPORT_APPLY.get(table)?.write;
  const restorer = typeof write === 'object' ? OWNED_ROW_RESTORERS[write.owned] : undefined;
  return restorer && 'write' in restorer ? restorer : undefined;
}

const transcriptIdentity = (project: unknown, id: unknown): string => JSON.stringify([project, id]);
const retirementConflict = () => new BackupApplyError('run_retirements', 'the export marks a run that is still active or resumable on this server');

/** What a restore is asked to apply: the artifact's text and the authority it is applied under. */
export interface RestoreOptions {
  text: string;
  blobs?: BlobStore;
  allowForeignLineage?: boolean;
  authorization: RestoreAuthorization;
  now?: number;
  documents?: RestoreDocuments;
}

/** The stages of a restore after its admission, in the order a job walks them. */
export type RestorePhase = 'start' | 'tables' | 'documents' | 'bundles' | 'placement' | 'done';

/**
 * How far a restore has counted the artifact rows a table holds by key: `before` its rows are written, then `after`.
 * The rows a restore added to a table are the difference, true however often a pass replayed or raced.
 */
export interface RestoreTally {
  table: number; stage: 'before' | 'rows' | 'after'; checked: number; before: number; after: number;
  marksBefore?: number; marksAfter?: number;
}

/**
 * Where a restore's next pass begins. `table` is the place in `EXPORT_ORDER` a `tables` pass is at and `row` the
 * artifact row of that table it starts from; the later phases walk their items in key order after `after`.
 */
export interface RestoreCursor {
  phase: RestorePhase;
  table: number;
  row: number;
  after: string | null;
  tally: RestoreTally | null;
  packHolders?: PackHolderTally | null;
  membershipTotals?: Record<string, number>;
  /** The archive bundles the destination held by key before the restore wrote any, once that table was counted. */
  bundlesBefore: number | null;
  /** The scheme each restored transcript group is admitted to, decided once before the restore resets projection catch-up. */
  schemes: [string, PromptIdScheme | null][];
  /** What the documents plan decided for each session before the restore wrote anything. */
  documents: [string, string][];
  /** The cursor counts rows as `currentRecords` gives them. A restore an earlier server accepted counts the artifact's own rows, and finishes with those. */
  currentRecords?: true;
}
export const RESTORE_START: RestoreCursor = { currentRecords: true, phase: 'start', table: 0, row: 0, after: null, tally: null, bundlesBefore: null, schemes: [], documents: [] };

/** Artifact rows one key count reads. */
const RESTORE_COUNT_PAGE = 200;
/** Rows one unit of a table that writes each row in its own batch takes before the restore commits where it stands. */
const RESTORE_ROW_UNIT = 5;
/** Events one unit writes when any of them is archived. */
const RESTORE_ARCHIVED_UNIT = 2;
/** Bundles one unit of a restore's start reads and verifies: two objects each. */
const RESTORE_VERIFY_UNIT = 4;
/** The tables whose rows each write in a batch of their own. */
const PER_ROW_TABLES: ReadonlySet<string> = new Set(tablesWithApply(({ paced }) => paced === true));
/** Tables a restore never inserts into: what it reports of them is decided without writing. */
const UNCOUNTED_TABLES: ReadonlySet<string> = new Set(tablesWithApply(({ uncounted }) => uncounted === true));

type Row = Record<string, unknown>;

/** Everything a pass decides over the artifact and the destination before it writes. */
interface PreparedRestore {
  /** What a placement reads of this artifact; undefined where the artifact says who is in which Project. */
  placement: RestoredEvidence | undefined;
  memberships: Awaited<ReturnType<typeof membershipRestore>>;
  db: RelationalStore;
  header: BackupHeader;
  hash: string;
  foreign: boolean;
  restoredAt: number;
  byTable: Map<string, Row[]>;
  runRetirements: Map<string, Row>;
  pack: ReturnType<typeof snapshotPackReader>;
  packProofs: Row[];
  /** Each row's place in its table as the artifact lists it, before any row is left out here. */
  ordinal: WeakMap<Row, number>;
  /** Rows each table holds in the artifact, before any row is left out here. */
  artifactRows: Map<string, number>;
  admitted: ReturnType<typeof restoreRows>;
  ownership: Row | undefined;
  ownerAudit: Row | undefined;
  documents: RestoreDocuments | undefined;
  /** The artifact holds session documents only the document side of a restore can place. */
  documentContent: boolean;
  /** The documents plan, when this preparation made it. */
  planned: Awaited<ReturnType<RestoreDocuments['plan']>> | undefined;
  provenance: Row[];
  sourceRevision: number;
  initial: RestoreOutcome;
}

/**
 * Every gate a restore meets before it writes, read over the artifact and the destination as they stand: lineage,
 * schema, authority, deleted sessions, retired runs, archive closure, registered blobs and ownership. Bundle objects are
 * read by the pass that verifies them or writes their events (`bundleVerifier`), never all at once. `plan` also plans
 * every session's documents.
 */
async function prepareRestore(db: RelationalStore, opts: RestoreOptions, scope: { plan: boolean; current: boolean }): Promise<PreparedRestore> {
  const { plan } = scope;
  const lines = opts.text.split('\n').filter((l) => l.length > 0);
  const header = JSON.parse(lines[0]!) as BackupHeader;

  const live = await deploymentId(db);
  if (header.deploymentId !== live && opts.allowForeignLineage !== true) throw new BackupLineageError(header.deploymentId, live);
  const stamped = (await storedSchemaVersion(db)) ?? 0;
  if (header.schemaVersion > stamped) throw new BackupSchemaError(header.schemaVersion, stamped);

  const restoredAt = opts.now ?? Date.now();
  const admitted = restoreRows(lines.slice(1), header);
  const byTable = arrivingRows(admitted.rows, header, restoredAt, scope.current);
  const ordinal = new WeakMap<Row, number>();
  for (const rows of byTable.values()) rows.forEach((row, index) => ordinal.set(row, index));
  const artifactRows = new Map([...byTable].map(([table, rows]) => [table, rows.length]));
  const foreign = header.deploymentId !== live;
  const sourceUnplaced = takenUnplaced(byTable, header.schemaVersion);
  const members = saysWhoIsWhere(header.schemaVersion) ? undefined : originalMembers(byTable);
  if (foreign) revokeForeignAuthority(byTable, restoredAt);
  const ended = members && endUnpurposed(byTable, restoredAt);

  db = await authorizeRestore(db, opts.authorization, byTable.keys());
  await requirePlaced(db, sourceUnplaced);
  const memberships = await OWNED_ROW_RESTORERS.membership.admit(db, byTable, header, foreign).catch(error => {
    throw restoreRefusal('project_membership_history', error);
  });
  if ((byTable.get('blobs') ?? []).some(row => typeof row.project_id !== 'string' || typeof row.key !== 'string')) {
    throw new BackupApplyError('blobs', 'a row carries no project and key');
  }
  const artifactBlobs = byTable.get('blobs') ?? [];
  db = await excludeDeletedRestoreRows(db, byTable, { blobs: opts.blobs, foreign });
  const retiredRuns = await excludeRetiredRuns(db, byTable, foreign);
  if (retiredRuns.unrecoverable > 0) throw new BackupObjectsMissingError(retiredRuns.unrecoverable);
  const runRetirements = new Map<string, Row>();
  const runs = new Set((byTable.get('agent_runs') ?? []).map(run => transcriptIdentity(run.project_id, run.id)));
  for (const mark of byTable.get('run_retirements') ?? []) {
    const key = transcriptIdentity(mark.project_id, mark.run_id);
    if (!runs.has(key) || runRetirements.has(key) || !Number.isSafeInteger(mark.marked_at)) {
      throw new BackupApplyError('run_retirements', 'each retirement mark requires a timestamp and a unique run in the export');
    }
    runRetirements.set(key, mark);
  }
  if (plan && await hasRunRetirementConflict(db, [...runRetirements.values()])) throw retirementConflict();
  try { assertArchivedContentClosure(byTable); }
  catch (error) { throw new BackupApplyError('archive_bundles', error instanceof Error ? error.message : String(error)); }
  const pack = snapshotPackReader(new Map(byTable).set('blobs', artifactBlobs));
  const packProofs = (byTable.get('registered_content_proofs') ?? []).filter(isSessionPackProof);
  try { await admitRestoredArtifacts(db, byTable.get('session_artifacts') ?? [], byTable.get('sessions') ?? []); }
  catch (error) {
    if (error instanceof ArtifactRestoreRefused) throw new BackupApplyError('session_artifacts', error.message);
    throw error;
  }

  // Blob rows are never inserted: each must already be registered here, with the bytes its own row names. Checked
  // whole at admission, so a refused artifact changes nothing; every later write guards the blobs its own rows name.
  if (plan) {
    const required = [...byTable].flatMap(([table, rows]) => table === 'blobs' ? [] : rows.flatMap(row => restoreBlobReferences(table, row)));
    const absent = await unregisteredAmong(db, required);
    if (absent.length > 0) throw new BackupObjectsMissingError(absent.length);
  }
  if ((byTable.get('archive_bundles')?.length ?? 0) > 0 && opts.blobs === undefined) {
    throw new BackupApplyError('archive_bundles', 'bundle objects require a content store for restore verification');
  }

  const ownership = byTable.get('deployment_ownership')?.[0];
  const ownerAudit = ownership?.member_id == null ? undefined : (byTable.get('deployment_ownership_audit') ?? [])
    .find((row) => row.member_id === ownership.member_id && row.revision === ownership.revision);
  if (ownership?.member_id != null && (ownerAudit === undefined || typeof ownerAudit.actor_id !== 'string' || !Number.isSafeInteger(ownerAudit.created_at))) {
    throw new BackupApplyError('deployment_ownership', 'ownership requires its matching audit receipt');
  }

  const documentContent = (byTable.get('session_chunks')?.length ?? 0) > 0;
  if (documentContent && (opts.blobs === undefined || (plan && opts.documents === undefined))) throw new BackupApplyError('documents', 'document restoration requires a content store');
  const documents = opts.documents;
  if (plan) {
    // Pins must have caught up before a transcript's scheme can be decided; a restore is not accepted until they have.
    await restoreRecordSchemeDecisions(db, byTable.get('transcripts') ?? []);
    await restoreSchemeDecisions(db, byTable.get('transcripts') ?? []);
  }
  const planned = plan && documents !== undefined ? await documents.plan(byTable) : undefined;
  const summary = planned?.summary;
  const initial: RestoreOutcome = { tables: { ...admitted.tables }, ...(admitted.retiredNotice === undefined ? {} : { retiredNotice: admitted.retiredNotice }),
    ...(byTable.get('events')?.length ? { publicationRequeued: 0 } : {}),
    ...(retiredRuns.excluded === 0 ? {} : { retiredRunsExcluded: retiredRuns.excluded, retiredNotice: [admitted.retiredNotice, `${retiredRuns.excluded} run${retiredRuns.excluded === 1 ? '' : 's'} this Deployment has removed under retention ${retiredRuns.excluded === 1 ? 'is' : 'are'} left out.`].filter(Boolean).join(' ') }),
    ...(summary === undefined ? {} : { documents: summary }) };
  const provenance = ['raw_provenance_state', 'raw_resources', 'raw_archive_refs', 'raw_claims', 'events', 'blobs', 'transcripts', 'attachments', 'plans'].flatMap((table) => byTable.get(table) ?? []);
  const sourceRevision = provenance.reduce((max, row) => Math.max(max,
    ...['revision','raw_revision','cutoff_revision'].map((key) => typeof row[key] === 'number' ? row[key] as number : 0)), 0);
  if (!Number.isSafeInteger(sourceRevision) || sourceRevision < 0) throw new BackupApplyError('raw_claims', 'invalid raw provenance revision');
  const hash = await sha256Hex(opts.text);
  const placement = members && restoredEvidence(byTable, members, { schemaVersion: header.schemaVersion, artifactHash: hash, foreign, ended: ended! });
  return { db, placement, memberships, header, hash, foreign, restoredAt, byTable, runRetirements, pack, packProofs, ordinal, artifactRows, admitted, ownership, ownerAudit,
    documents, documentContent, planned, provenance, sourceRevision, initial };
}

/** What an admitted restore will walk: the artifact's identity, its rows, and the outcome it starts from. */
export interface AdmittedRestore { hash: string; header: BackupHeader; rowsTotal: number; outcome: RestoreOutcome }

/**
 * Every refusal a restore can meet before it writes, answered without writing: what a job is accepted on. The rows a
 * job walks are the artifact's rows of the tables it restores, then its sessions, legacy references, documents and
 * bundles.
 */
export async function admitRestore(db: RelationalStore, opts: RestoreOptions): Promise<AdmittedRestore> {
  const prepared = await prepareRestore(db, opts, { plan: true, current: true });
  return { hash: prepared.hash, header: prepared.header, outcome: prepared.initial, rowsTotal: restoreRowsTotal(prepared) };
}

function restoreRowsTotal(prepared: PreparedRestore): number {
  const tables = EXPORT_ORDER.reduce((sum, table) => sum + (prepared.artifactRows.get(table) ?? 0), 0);
  // A bundle is walked twice: verified before the restore writes, and released at the end if nothing uses it.
  return tables
    + (prepared.documents === undefined ? 0 : prepared.documents.sessions(prepared.byTable).length)
    + 2 * (prepared.byTable.get('archive_bundles')?.length ?? 0);
}

/**
 * How a pass is paced by the invocation it runs in: whether the next unit of work may not fit what is left, and where
 * the restore stands committed after each unit, so a pass that runs out or dies keeps every unit before it.
 */
export interface RestorePace {
  exhausted(): boolean;
  job(): { id: string; revision: number };
  /** When the job was accepted, which dates what its placement writes. */
  readonly acceptedAt: number;
  /** Commits where the restore stands; false when another pass moved the job, and this one stops. */
  checkpoint(progress: { cursor: RestoreCursor; outcome: RestoreOutcome; walked: number }): Promise<boolean>;
}

/** One pass of a restore: where it starts, how many artifact rows it may walk, and the outcome of the passes before it. */
export interface RestorePassRequest {
  from: RestoreCursor;
  rows: number;
  /** The outcome so far; a pass from the start without one begins from the admission's. */
  outcome?: RestoreOutcome;
  /** The restore was admitted already, documents planned and refused before any write; a pass need not plan them again. */
  admitted: boolean;
  pace?: RestorePace;
}

/**
 * What a pass did: where the next begins (`done` once the restore finished), the rows it walked, and the outcome so
 * far. `awaitingDocuments` when it stopped at a stage that places session documents and was given no document side;
 * `moved` when another pass moved the job and this one stopped.
 */
export interface RestorePassResult { next: RestoreCursor; walked: number; outcome: RestoreOutcome; awaitingDocuments: boolean; moved: boolean }

/**
 * Walks a restore from `from` for at most `rows` artifact rows, every write committing in a bounded batch, and answers
 * where the next pass begins. Every pass meets the restore's gates again over the destination as it stands. A pass
 * that dies leaves every batch it committed in place, and a pass from the same cursor converges: inserts the
 * destination already holds are no-ops, and an insertion-ordered table resumes from the progress its claim committed.
 */
export async function restorePass(db: RelationalStore, opts: RestoreOptions, request: RestorePassRequest): Promise<RestorePassResult> {
  const prepared = await prepareRestore(db, opts, { plan: request.from.phase === 'start' && !request.admitted, current: request.from.currentRecords === true });
  db = prepared.db;
  const verifyBundles = bundleVerifier(prepared, opts.blobs);
  const { byTable, hash } = prepared;
  const outcome: RestoreOutcome = structuredClone(request.outcome ?? prepared.initial);
  let cursor: RestoreCursor = { ...request.from, schemes: [...request.from.schemes], documents: [...request.from.documents] };
  let budget = request.rows;
  let walked = 0;
  let moved = false;
  const result = (awaitingDocuments = false): RestorePassResult => ({ next: cursor, walked, outcome, awaitingDocuments, moved });
  const ready = () => budget > 0 && request.pace?.exhausted() !== true;
  // Commits where the restore stands after a unit; false when this pass stops: another pass moved the job, or the next unit may not fit.
  const unitDone = async (): Promise<boolean> => {
    if (request.pace === undefined) return true;
    if (!await request.pace.checkpoint({ cursor, outcome, walked })) { moved = true; return false; }
    return !request.pace.exhausted();
  };
  const needsDocuments = (phase: RestorePhase) => prepared.documentContent && prepared.documents === undefined && (phase === 'start' || phase === 'documents');
  if (needsDocuments(cursor.phase)) return result(true);
  const { placement } = prepared;
  const place = async (pages: number) => {
    if (placement === undefined || request.pace === undefined) return true;
    const { pace } = request;
    return (await upgradeProjectMemberships(db, restoreGuard(() => pace.job(), pace.acceptedAt), { restore: placement, pages })).phase === 'complete';
  };

  const transcripts = byTable.get('transcripts') ?? [];
  let offset: number;
  if (cursor.phase === 'start') {
    // Every bundle's objects are read and verified before the restore writes anything, a few in each committed unit;
    // `after` names the last bundle verified.
    const bundles = [...(byTable.get('archive_bundles') ?? [])].map((row) => [transcriptIdentity(row.project_id, row.id), row] as const)
      .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    for (;;) {
      const next = bundles.filter(([key]) => cursor.after === null || key > cursor.after).slice(0, RESTORE_VERIFY_UNIT);
      if (next.length === 0) break;
      if (!ready()) return result();
      await verifyBundles(next.map(([, row]) => row));
      walked += next.length;
      budget -= next.length;
      cursor = { ...cursor, after: next.at(-1)![0] };
      if (!await unitDone()) return result();
    }
    if (!ready()) return result();
    // Begun before any row lands, so nobody restored is told that a Project is not there before they are placed.
    await place(0);
    // Everything decided over the destination as it stood before the restore writes is decided here, and committed
    // with the cursor before the first table is written.
    const planned = prepared.planned ?? (prepared.documents === undefined ? undefined : await prepared.documents.plan(byTable));
    await restoreRecordSchemeDecisions(db, transcripts);
    const schemes = await restoreSchemeDecisions(db, transcripts);
    await resetProjectionCatchup(db);
    offset = prepared.provenance.length === 0 ? 0 : await reserveRawRestore(db, hash, prepared.sourceRevision);
    cursor = { ...cursor, phase: 'tables', membershipTotals: prepared.memberships.totals, table: 0, row: 0, after: null, schemes: [...schemes], documents: planned?.decisions ?? [] };
    if (!await unitDone()) return result();
  } else {
    const reserved = prepared.provenance.length === 0 ? 0 : await reservedRestoreOffset(db, hash);
    if (reserved === null) throw new BackupApplyError('raw_claims', 'the restore holds no reserved provenance revision; restore the artifact again');
    offset = reserved;
  }
  for (const table of ['raw_resources', 'raw_archive_refs', 'raw_claims', 'events']) {
    for (const row of byTable.get(table) ?? []) {
      if (table === 'raw_resources') row.reference_id = `restore:${hash}:${String(row.reference_id)}`;
      for (const key of table === 'raw_claims' ? ['min_revision', 'cutoff_revision'] : table === 'events' || table === 'raw_archive_refs' ? ['raw_revision'] : ['revision']) {
        if (table === 'raw_claims' && key === 'min_revision' && row[key] === undefined) row[key] = 0;
        if (typeof row[key] === 'number') row[key] = (row[key] as number) + offset;
      }
    }
  }
  const decided: RestoreDecisions = {
    parents: new Map(transcripts.map((row) => [transcriptIdentity(row.project_id, row.transcript_id), row])),
    schemes: new Map(cursor.schemes),
  };
  for (const [table, rows] of byTable)
    Object.assign(decided, ownedRowRestorer(table)?.decide?.(rows, prepared.header.schemaVersion));
  const pace = request.pace;
  const tableStore = pace === undefined ? db : boundWriteGuardStore(db, () => {
    const { id, revision } = pace.job();
    return restoreJobAt.bind(id, revision);
  }, error => { throw error; });
  const context: TablePassContext = { db: tableStore, prepared, decided, outcome, hash, verifyBundles, pace,
    transcriptSegments: segmentsByTranscript(byTable), bundles: new Map((byTable.get('archive_bundles') ?? []).map((row) => [transcriptIdentity(row.project_id, row.id), row])),
    restoredBundleIds: new Map(), keys: new Map() };

  while (cursor.phase === 'tables' && ready()) {
    const table = EXPORT_ORDER[cursor.table];
    if (table === undefined) {
      for (const [name, skipped] of Object.entries(prepared.admitted.tables)) {
        const applied = outcome.tables[name];
        if (applied !== undefined && byTable.has(name)) outcome.tables[name] = { ...applied, rows: applied.rows + skipped.rows, skipped: skipped.skipped };
      }
      cursor = { ...cursor, phase: 'documents', table: 0, row: 0, after: null, tally: null };
      if (!await unitDone()) return result();
      break;
    }
    const all = byTable.get(table) ?? [];
    const write = EXPORT_APPLY.get(table)?.write;
    if (typeof write === 'object' && write.owned === 'membership') {
      if (all.length) outcome.tables[table] = { rows: all.length, inserted: cursor.membershipTotals?.[table] ?? 0 };
      walked += all.length;
      budget -= all.length;
      cursor = { ...cursor, table: cursor.table + 1, row: 0, tally: null };
      if (!await unitDone()) return result();
      continue;
    }
    const packHolders = await nextPackHolderTally({ table, tally: cursor.packHolders, byTable, proofs: prepared.packProofs,
      pageSize: RESTORE_COUNT_PAGE, heldByKey: (name, rows) => heldByKey(context, name, rows), outcome });
    if (packHolders !== undefined) {
      cursor = { ...cursor, packHolders };
      if (!await unitDone()) return result();
      continue;
    }
    const counted = all.length > 0 && !UNCOUNTED_TABLES.has(table) && EXPORT_APPLY.get(table)?.write !== 'runRetirement';
    const nextTable = { ...cursor, table: cursor.table + 1, row: 0, tally: null };
    if (counted) {
      const tally: RestoreTally = cursor.tally?.table === cursor.table ? cursor.tally : { table: cursor.table, stage: 'before', checked: 0, before: 0, after: 0 };
      if (tally.stage !== 'rows') {
        const page = all.slice(tally.checked, tally.checked + RESTORE_COUNT_PAGE);
        const held = page.length === 0 ? 0 : await heldByKey(context, table, page);
        const marks = table === 'agent_runs' ? retirementMarks(prepared, page) : [];
        const heldMarks = marks.length === 0 ? 0 : await heldByKey(context, 'run_retirements', marks);
        const next: RestoreTally = tally.stage === 'before'
          ? { ...tally, before: tally.before + held, marksBefore: (tally.marksBefore ?? 0) + heldMarks, checked: tally.checked + page.length }
          : { ...tally, after: tally.after + held, marksAfter: (tally.marksAfter ?? 0) + heldMarks, checked: tally.checked + page.length };
        if (next.checked < all.length) cursor = { ...cursor, tally: next };
        else if (next.stage === 'before') cursor = { ...cursor, tally: { ...next, stage: 'rows', checked: 0 } };
        else {
          const entry = outcome.tables[table] ?? { rows: all.length, inserted: 0 };
          outcome.tables[table] = { ...entry, inserted: Math.max(next.after - next.before, 0) };
          if (table === 'agent_runs' && prepared.runRetirements.size > 0) outcome.tables.run_retirements = {
            rows: prepared.runRetirements.size, inserted: Math.max((next.marksAfter ?? 0) - (next.marksBefore ?? 0), 0),
          };
          cursor = { ...nextTable, bundlesBefore: table === 'archive_bundles' ? next.before : cursor.bundlesBefore };
        }
        if (!await unitDone()) return result();
        continue;
      }
    }
    const pending = all.filter((row) => (prepared.ordinal.get(row) ?? 0) >= cursor.row);
    // An archived event writes its bundle's reads and references with it, so a page holding one is smaller.
    const archived = table === 'events' && pending.slice(0, RESTORE_ROW_UNIT).some((row) => row.payload_format === 'archived');
    const unit = Math.min(budget, table === 'session_packs' ? 1
      : archived ? RESTORE_ARCHIVED_UNIT : PER_ROW_TABLES.has(table) ? RESTORE_ROW_UNIT : RESTORE_CHUNK_ROWS);
    const taken = await restoreTable(context, table, all, pending, unit);
    const nextRow = taken < pending.length ? prepared.ordinal.get(pending[taken]!)! : (prepared.artifactRows.get(table) ?? 0);
    walked += Math.max(nextRow - cursor.row, 0);
    budget -= taken;
    cursor = taken < pending.length ? { ...cursor, row: nextRow }
      : counted ? { ...cursor, row: nextRow, tally: { ...cursor.tally!, stage: 'after', checked: 0 } } : nextTable;
    if (!await unitDone()) return result();
  }

  if (needsDocuments(cursor.phase)) return result(true);
  while (cursor.phase === 'documents' && ready()) {
    if (prepared.documents === undefined) { cursor = { ...cursor, phase: 'bundles', after: null }; break; }
    const applied = await prepared.documents.apply(byTable, { after: cursor.after, limit: 1, now: prepared.restoredAt, decisions: cursor.documents });
    walked += applied.sessions;
    budget -= Math.max(applied.sessions, 1);
    for (const note of applied.notes) {
      outcome.sessionNotes = [...(outcome.sessionNotes ?? []).filter((held) => held.projectId !== note.projectId || held.sessionId !== note.sessionId), note];
    }
    cursor = applied.last === null ? { ...cursor, phase: 'bundles', after: null } : { ...cursor, after: applied.last };
    if (!await unitDone()) return result();
  }

  while (cursor.phase === 'bundles' && ready()) {
    const key = [...context.bundles.keys()].sort().find((held) => cursor.after === null || held > cursor.after);
    if (key === undefined) {
      if (context.bundles.size > 0 && cursor.bundlesBefore !== null) {
        const entry = outcome.tables.archive_bundles ?? { rows: context.bundles.size, inserted: 0 };
        outcome.tables.archive_bundles = { ...entry, inserted: Math.max(await heldByKeyAll(context, 'archive_bundles', [...context.bundles.values()]) - cursor.bundlesBefore, 0) };
      }
      // Catch-up may have finished a phase over a table this restore had not filled yet; every phase starts again over
      // what the restore left, before the restore is done.
      await initializeCurationHistory(db);
      await resetProjectionCatchup(db);
      await commit(tableStore, ownAgents.bind(JSON.stringify([...new Set((byTable.get('agent_runs') ?? []).map(run => run.agent_id))])));
      cursor = { ...cursor, phase: placement === undefined ? 'done' : 'placement', after: null, tally: null, schemes: [], documents: [] };
      if (placement === undefined || !await unitDone()) return result();
      break;
    }
    const row = context.bundles.get(key)!;
    const id = await restoredBundleId(context, key);
    if (id !== undefined) await releaseUnusedBundle(db, prepared.header, { projectId: row.project_id as string, id, archiveKey: row.archive_key as string, receiptKey: row.receipt_key as string });
    walked += 1;
    budget -= 1;
    cursor = { ...cursor, after: key };
    if (!await unitDone()) return result();
  }

  while (cursor.phase === 'placement' && ready()) {
    if (await place(1)) cursor = { ...cursor, phase: 'done' };
    else if (!await unitDone()) return result();
    budget -= 1;
  }
  return result();
}

/**
 * Reads and verifies artifact bundles' objects, each at most once a pass, and gives the archived events each one holds
 * the metadata its body carries. A pass reads only the bundles it verifies before writing or writes events from.
 */
function bundleVerifier(prepared: PreparedRestore, blobs: RestoreOptions['blobs']): (bundles: readonly Row[]) => Promise<void> {
  const verified = new Set<Row>();
  const held = new Map<string, Row[]>();
  for (const event of prepared.byTable.get('events') ?? []) {
    if (event.bundle_id === null || event.bundle_id === undefined) continue;
    const key = transcriptIdentity(event.project_id, event.bundle_id);
    const events = held.get(key) ?? [];
    events.push(event);
    held.set(key, events);
  }
  return async (bundles) => {
    for (const row of bundles) {
      if (verified.has(row)) continue;
      if (blobs === undefined) throw new BackupApplyError('archive_bundles', 'bundle objects require a content store for restore verification');
      const events = held.get(transcriptIdentity(row.project_id, row.id)) ?? [];
      const locators: BundleEntryIdentity[] = events.map((event) => ({ projectId: row.project_id as string, entry: event.bundle_entry as number, kind: 'event',
        resourceId: event.event_id as string, eventId: event.event_id as string, envelopeHash: event.envelope_hash as string, tokenId: event.token_id as string }));
      try {
        const contents = await verifyBundleArtifact({ db: prepared.db, blobs }, row as Parameters<typeof verifyBundleArtifact>[1],
          prepared.byTable.get('registered_content_proofs') ?? [], locators);
        for (const event of events) {
          const payload = contents.get(String(event.event_id));
          if (payload === undefined) throw new Error('event_content_reference_invalid');
          event.payload = archivedEventMetadata(JSON.parse(payload));
        }
      } catch (error) {
        if (invocationSpent(error)) throw error;
        throw new BackupApplyError('archive_bundles', error instanceof Error ? error.message : String(error));
      }
      verified.add(row);
    }
  };
}

/** Counts the rows of `rows` the destination holds by `table`'s key, a page at a time. */
async function heldByKeyAll(context: TablePassContext, table: string, rows: readonly Row[]): Promise<number> {
  let held = 0;
  for (let at = 0; at < rows.length; at += RESTORE_COUNT_PAGE) held += await heldByKey(context, table, rows.slice(at, at + RESTORE_COUNT_PAGE));
  return held;
}

/**
 * How many of `rows` the destination holds by `table`'s key. An archive bundle is held by its object key, since the
 * destination numbers the bundles it holds itself. A row of an insertion-ordered table is held only when every column
 * agrees, since another writer may take the id the artifact's row carries.
 */
async function heldByKey(context: TablePassContext, table: string, rows: readonly Row[]): Promise<number> {
  const ownedCount = ownedRowRestorer(table)?.heldCount?.(context.db, rows, context.decided);
  if (ownedCount !== undefined) return ownedCount;
  let keys = context.keys.get(table);
  if (keys === undefined) {
    keys = table === 'archive_bundles' ? ['project_id', 'archive_key'] : await restoreTableKey(context.db, table);
    if (!keys.every((key) => IDENTIFIER.test(key)) || !EXPORT_ORDER.includes(table)) throw new BackupApplyError(table, 'the table has no key a restore can count by');
    context.keys.set(table, keys);
  }
  if (keys.length === 0) return 0;
  const compared = EMPTY_ONLY_TABLES.has(table) ? [...new Set([...keys, ...rows.flatMap((row) => Object.keys(row))])] : keys;
  if (!compared.every((column) => IDENTIFIER.test(column))) throw new BackupApplyError(table, 'a row carries a column name outside the store grammar');
  return heldByKeyCount(context.db, table, keys, compared, rows);
}

/** What a table's pass reads beside its rows. */
interface TablePassContext {
  db: RelationalStore;
  pace: RestorePace | undefined;
  prepared: PreparedRestore;
  decided: RestoreDecisions;
  outcome: RestoreOutcome;
  hash: string;
  transcriptSegments: Map<string, Row[]>;
  bundles: Map<string, Row>;
  /** The destination id of each artifact bundle, by the artifact's identity for it. */
  restoredBundleIds: Map<string, number>;
  /** Reads and verifies the bundles an events page writes from, giving their archived events their metadata. */
  verifyBundles: (bundles: readonly Row[]) => Promise<void>;
  /** Each table's key columns, as read once per pass. */
  keys: Map<string, string[]>;
}

function segmentsByTranscript(byTable: ReadonlyMap<string, Row[]>): Map<string, Row[]> {
  const segments = new Map<string, Row[]>();
  for (const row of byTable.get('transcript_segments') ?? []) {
    const identity = transcriptIdentity(row.project_id, row.transcript_id);
    segments.set(identity, [...segments.get(identity) ?? [], row]);
  }
  return segments;
}

const retirementMarks = (prepared: PreparedRestore, runs: readonly Row[]): Row[] => runs.flatMap(row => {
  const mark = prepared.runRetirements.get(transcriptIdentity(row.project_id, row.id));
  return mark === undefined ? [] : [mark];
});

/** The bundle the destination holds under an artifact bundle's object key, as its own row. */
const heldBundle = (db: RelationalStore, row: Row): Promise<Row | null> => heldBundleByObject(db, row.project_id as string, row.archive_key as string);

/**
 * The destination id of the artifact bundle `key` names, once this pass or an earlier one restored it: read only for
 * the bundles a unit uses, so a pass's own reads do not grow with the bundles the artifact holds.
 */
async function restoredBundleId(context: TablePassContext, key: string): Promise<number | undefined> {
  const known = context.restoredBundleIds.get(key);
  if (known !== undefined) return known;
  const row = context.bundles.get(key);
  if (row === undefined) return undefined;
  const held = await heldBundle(context.db, row);
  if (held === null || !Number.isSafeInteger(held.id)) return undefined;
  context.restoredBundleIds.set(key, held.id as number);
  return held.id as number;
}

/** Removes a restored bundle nothing uses, with its proofs, and releases its objects; true when it removed the bundle. */
async function releaseUnusedBundle(db: RelationalStore, header: BackupHeader, bundle: { projectId: string; id: number; archiveKey: string; receiptKey: string }): Promise<boolean> {
  const pairs = [{projectId:bundle.projectId,key:bundle.archiveKey},{projectId:bundle.projectId,key:bundle.receiptKey}];
  const candidates = recordBlobCandidates(pairs,header.createdAt,{bundle:{projectId:bundle.projectId,bundleId:bundle.id,archiveKey:bundle.archiveKey}});
  const results = await commit(db, ...candidates, ...unusedBundleRemoval(bundle));
  if (results[candidates.length+1]!.results.length === 0) return false;
  await releaseBlobs(db,pairs,header.createdAt);
  return true;
}

/**
 * Restores up to `budget` of a table's `pending` rows (its artifact rows from the cursor on, in artifact order) and
 * answers how many it took. `all` is every row of the table the destination admits, for the tables whose progress
 * is committed by position.
 */
async function restoreTable(context: TablePassContext, table: string, all: Row[], pending: Row[], budget: number): Promise<number> {
  const { db, prepared, outcome, decided, hash } = context;
  const counted = (inserted: number, rows = all.length, extra: { skipped?: string; reused?: number } = {}) => {
    const held = outcome.tables[table];
    outcome.tables[table] = { rows, inserted: (held?.inserted ?? 0) + inserted, ...extra };
  };
  if (EXPORT_APPLY.get(table)?.write === 'document') {
    counted(0, all.length, { skipped: 'document restore owns catalog publication' });
    return pending.length;
  }
  if (EXPORT_APPLY.get(table)?.write === 'runRetirement') return pending.length;
  if (pending.length === 0) return 0;
  if (table === 'raw_provenance_state' || table === 'raw_provenance_backfill') {
    counted(0, all.length, { skipped: 'destination provenance checkpoint owns the restored revision reservation' });
    return pending.length;
  }
  if (table === 'deployment_ownership') {
    if (prepared.foreign) {
      counted(0, all.length, { skipped: 'this server keeps its own owner; another server\'s owner is not restored' });
      return pending.length;
    }
    const row = all[0]!;
    const audit = prepared.ownerAudit;
    if (typeof row.member_id === 'string') await restoreOwnership(db, { member_id: row.member_id, revision: Number(row.revision) },
      { actor_id: audit!.actor_id as string, created_at: audit!.created_at as number,
        previous_member_id: audit!.previous_member_id as string | null | undefined, operation: audit!.operation as string | undefined });
    if (Number.isSafeInteger(row.setup_completed_at)) await restoreSetupCompletion(db, row.setup_completed_at as number);
    counted(0);
    return pending.length;
  }
  if (table === 'blobs') {
    counted(0, all.length, { reused: all.length });
    return pending.length;
  }
  if (table === 'session_pack_parts') {
    outcome.tables[table] ??= { rows: all.length, inserted: 0 };
    return pending.length;
  }
  const page = pending.slice(0, Math.max(1, Math.floor(Math.min(budget, pending.length))));
  if (table === 'session_packs' || table === 'session_temperature') {
    const applied = await restorePackPage({ db, rows: page, table, read: prepared.pack, now: prepared.restoredAt, outcome: outcome.tables[table] });
    outcome.tables[table] = { rows: all.length, ...applied };
    return page.length;
  }
  if (table === 'archive_bundles') {
    let inserted = 0;
    for (const row of page) {
      const columns = Object.keys(row).filter(column => column !== 'id');
      if (!columns.every(column => IDENTIFIER.test(column)) || !Number.isSafeInteger(row.id)) {
        throw new BackupApplyError(table, 'a bundle has an invalid identity or column name');
      }
      const [,applied] = await commit(db,
        registeredBlobsWrite([{projectId:row.project_id as string,key:row.archive_key as string},
          {projectId:row.project_id as string,key:row.receipt_key as string}]),
        restoredBundle(row));
      inserted += applied.results.length;
      const held = await heldBundle(db, row);
      if (held === null || columns.some(column => held[column] !== (row[column] ?? null))
        || !Number.isSafeInteger(held.id)) throw new BackupApplyError(table, 'a bundle conflicts with the destination');
      context.restoredBundleIds.set(transcriptIdentity(row.project_id,row.id),held.id as number);
    }
    counted(inserted);
    return page.length;
  }
  for (const row of pending) {
    if (table === 'registered_content_proofs' && isSessionPackProof(row)) continue;
    if (!Object.keys(row).every((c) => IDENTIFIER.test(c))) throw new BackupApplyError(table, 'a row carries a column name outside the store grammar');
  }
  if (table === 'raw_resources') {
    let inserted = 0;
    for (const row of page) {
      try {
        const insert = restoredRawResource(row);
        const identity = transcriptIdentity(row.project_id, row.resource_id);
        inserted += row.kind === 'transcript'
          ? await restoreTranscriptReference(db, row, decided.parents.get(identity), context.transcriptSegments.get(identity) ?? [], insert)
          : (await commit(db, insert))[0].results.length;
      } catch (error) {
        if (error instanceof RestoreAuthorizationError) throw error;
        throw restoreRefusal(table, error);
      }
    }
    counted(inserted);
    return page.length;
  }
  if (table === 'events') {
    let inserted = 0;
    await context.verifyBundles(page.flatMap((row) => {
      const bundle = row.payload_format === 'archived' ? context.bundles.get(transcriptIdentity(row.project_id, row.bundle_id)) : undefined;
      return bundle === undefined ? [] : [bundle];
    }));
    for (const row of page) {
      try {
        const references = await restoredCaptureReferences(db, table, row, outcome);
        let insert: Bound;
        let closure: Bound[] = [];
        if (row.payload_format === 'archived') {
          const bundle = context.bundles.get(transcriptIdentity(row.project_id, row.bundle_id));
          if (bundle === undefined) throw new BackupApplyError(table, 'an archived event lacks its bundle');
          const restoredId = await restoredBundleId(context, transcriptIdentity(row.project_id,row.bundle_id));
          if (restoredId === undefined) throw new BackupApplyError(table, 'an archived event lacks its restored bundle');
          const [stored, checked] = archivedEventRestore({...row,bundle_id:restoredId}, {...bundle,id:restoredId});
          insert = stored;
          closure = [checked];
        } else {
          insert = restoredRow(table, row);
        }
        const key = [row.project_id, row.session_id, row.created_at, row.event_id] as [BindValue, BindValue, BindValue, BindValue];
        const job = context.pace?.job();
        const observation = job === undefined ? readRestorePublication.bind(...key) : recordRestorePublication.bind(...key, job.id);
        const queue = queueDocumentEvent(key[0], key[3], row.kind, row.producer_adapter, null);
        const applied = await commitNamed(db, { references, insert, queue, observation, closure });
        inserted += applied.insert.results.length;
        const observed = applied.observation.results[0];
        if (observed !== undefined) outcome.publicationRequeued = (outcome.publicationRequeued ?? 0) + observed.queued;
      } catch (error) {
        if (invocationSpent(error) || error instanceof RestoreAuthorizationError || error instanceof BackupApplyError || refused(error, RESTORE_JOB_MOVED)) throw error;
        throw restoreRefusal(table, error);
      }
    }
    counted(inserted);
    return page.length;
  }
  if (table === 'event_refs') {
    let inserted=0;
    for(const row of page) {
      const result=await commit(db, ...await restoredCaptureReferences(db, table, row, outcome),
        ...referencedEventHeld(row), eventReferenceStatement(row,false));
      inserted+=result.at(-1)!.results.length;
    }
    counted(inserted);
    return page.length;
  }
  if (table === 'registered_content_proofs') {
    let inserted = 0;
    for (const row of page) {
      if (isSessionPackProof(row)) continue;
      try {
        const [applied] = await commit(db, ...restoredContentProof(row));
        inserted += applied.results.length;
      } catch (error) {
        if (error instanceof RestoreAuthorizationError) throw error;
        throw restoreRefusal(table, error);
      }
    }
    counted(inserted);
    return page.length;
  }
  if (table === 'processed_resources' && pending.every(row => row.kind === 'tool-input')) {
    counted(0, all.length, { skipped: 'displayed input restoration owns processed references' });
    return pending.length;
  }
  return restoreChunks(context, table, all, pending, budget);
}

/**
 * What an insertion-ordered table reports when another write landed in it while the restore was filling it: the
 * restore leaves the rest of that table out rather than give the artifact's rows other ids, and goes on to the next.
 */
const interleavedWrite = (restored: number, rows: number): string =>
  `another write landed in this table while the restore was filling it, and its ids are insertion-ordered, so ${restored} of ${rows} rows were restored and the rest left out; to restore them all, restore this backup into a Deployment where nothing writes to this table until the restore completes`;

/** The invocation running a pass ran out of what it may spend; the next invocation takes the same unit again. */
export const invocationSpent = (error: unknown): error is ContentLimitReached => error instanceof ContentLimitReached;

/**
 * The refusal a write met, named for the table it was writing; any other error (a spent budget, a platform limit, a
 * lost connection) is thrown as it is, so the job tries the same unit again instead of ending.
 */
function restoreRefusal(table: string, error: unknown): Error {
  if (invocationSpent(error)) return error;
  if (error instanceof BackupApplyError || error instanceof RestoreAuthorizationError) return error;
  if (error instanceof MembershipRestoreAhead) return new BackupMembershipAheadError(table, error);
  if (error instanceof MembershipRestoreConflict || refused(error, MEMBERSHIP_RESTORE_CONFLICT) || refused(error, COUNTER_MISMATCH))
    return new BackupApplyError(table, error instanceof MembershipRestoreConflict ? error.message : 'membership parent changed');
  if (refused(error, RUN_RETIREMENT_CONFLICT)) return retirementConflict();
  if (error instanceof Error && refused(error, RESTORE_JOB_MOVED)) return error;
  if (!refusedByStore(error)) return error instanceof Error ? error : new Error(String(error));
  return new BackupApplyError(table, error instanceof Error ? error.message : String(error), error);
}

/** The general path: additive inserts in chunks, each chunk one batch; an insertion-ordered table commits its claim's progress in that batch. */
async function restoreChunks(context: TablePassContext, table: string, all: Row[], pending: Row[], budget: number): Promise<number> {
  const { db, prepared, outcome, decided, hash } = context;
  const counted = (inserted: number, extra: { skipped?: string } = {}) => {
    const held = outcome.tables[table];
    outcome.tables[table] = { rows: all.length, inserted: (held?.inserted ?? 0) + inserted, ...extra };
  };
  const eligible = table === 'processed_resources' ? all.filter(row => row.kind !== 'tool-input') : all;
  const waiting = new Set(pending);
  const from = eligible.findIndex((row) => waiting.has(row));
  const rows = from === -1 ? [] : eligible;
  const ordered = EMPTY_ONLY_TABLES.has(table);
  const restoreOwned = ownedRowRestorer(table);
  if (ordered && (rows.some((row) => !Number.isSafeInteger(row.id)) || new Set(rows.map((row) => row.id)).size !== rows.length)) {
    throw new BackupApplyError(table, 'insertion-ordered rows require unique safe integer ids');
  }
  const progress = ordered ? await claimRestoreTable(db, table, hash) : null;
  if (ordered && progress === null) {
    counted(0, { skipped: 'table already holds rows, and its ids are insertion-ordered; restored only into an empty table' });
    return pending.length;
  }
  if (progress !== null) {
    // Rows a pass committed before this restore credited them are compared with what the table holds now.
    for (let start = Math.max(from, 0); start < progress.next_row; start += RESTORE_CHUNK_ROWS) {
      const committed = rows.slice(start, Math.min(start + RESTORE_CHUNK_ROWS, progress.next_row));
      if (!await restoredRowsHeld(db, table, committed)) {
        counted(0, { skipped: interleavedWrite(start, rows.length) });
        return pending.length;
      }
    }
  }
  let inserted = 0;
  let at = progress === null ? Math.max(from, 0) : Math.max(progress.next_row, from);
  let spent = 0;
  while (at < rows.length && spent < budget) {
    const chunk = rows.slice(at, at + RESTORE_CHUNK_ROWS);
    const next = at + chunk.length;
    const owner: RestoreOwner = { table, hash, at };
    const references = chunk.flatMap((row) => referencedBlobsOf(table, row));
    const statements: Bound[] = references.length === 0 ? [] : [registeredBlobsWrite(references)];
    const budgetKeys:Readonly<Record<string,readonly string[]>>={agent_runs:['project_id','id'],agent_run_attempts:['project_id','run_id','attempt_id'],agent_state:['project_id','agent_id','key']};
    const keys=budgetKeys[table];
    if(keys!==undefined) {
      const compared=chunk.map(row=>table==='agent_run_attempts'?attemptRestoreComparison(row):Object.fromEntries(keys.map(key=>[key,row[key]])));
      const profiledTimes=table==='agent_run_attempts'?chunk.flatMap(row=>row.profile_json!=null&&typeof row.claimed_at==='number'?[row.claimed_at]:[]):[];
      const restoredFloor=profiledTimes.length===0?undefined:profiledTimes.reduce((floor,time)=>Math.min(floor,time),Infinity);
      statements.push(...estimateInvalidationStatements(restoredRowsDiffer(table,compared,keys),restoredFloor));
    }
    const chains = table === OWNED_ROW_RESTORERS.membership.parent ? prepared.memberships.forMembers(chunk) : undefined;
    if (chains) statements.push(...chains.before);
    const inserts=statements.length;
    statements.push(...chunk.map((row) => {
      if (table === 'deployment_ownership_audit') return restoreAuthorityReceipt(table, row, prepared.ownership);
      if (table === 'member_role_audit') return restoreAuthorityReceipt(table, row,
        prepared.byTable.get('members')?.find(member => member.id === row.member_id));
      if (restoreOwned !== undefined) return restoreOwned.write(row, decided);
      return ordered ? restoredOrderedRow(owner, row) : restoredRow(table, row);
    }));
    if (chains) statements.push(...chains.after);
    if (table === 'agent_runs') statements.push(...retirementMarks(prepared, chunk).flatMap(restoreRunRetirement));
    if (table === 'raw_archive_refs') statements.push(...chunk.filter(row => row.source_kind === 'transcript' && row.disposition === 'archived' && typeof row.transcript_id === 'string')
      .map(row => clearArchivedTranscriptRanges(row.project_id as string, row.transcript_id as string, row.base_offset as number)));
    if (table === 'sessions' || table === 'session_tombstones') statements.push(...deletedParentClears(chunk));
    if (ordered) statements.push(advanceRestoreProgress(owner, chunk, next));
    let applied;
    try {
      // Every restored human membership commits the explicit-selection marker with its rows.
      applied = table === 'members' && chunk.some(row => row.id !== HARNESS_MEMBER_ID)
        ? (await commit(db, restoreSelectsOwner.bind(), ...statements)).slice(1)
        : await commit(db, ...statements);
    } catch (err) {
      if (invocationSpent(err) || err instanceof RestoreAuthorizationError || refused(err, RESTORE_JOB_MOVED)) throw err;
      if (ordered && restoredRowsDisagree(err)) {
        counted(inserted, { skipped: interleavedWrite(at, rows.length) });
        return pending.length;
      }
      const missing = await unregisteredAmong(db, references);
      if (missing.length > 0) throw new BackupObjectsMissingError(missing.length);
      throw restoreRefusal(table, err);
    }
    for (const result of applied.slice(inserts, inserts + chunk.length)) inserted += result.results.length;
    spent += chunk.length;
    if (ordered && applied[inserts + chunk.length]!.results.length === 0) {
      const current = await readRestoreProgress(db, table);
      if (current?.artifact_hash !== hash || current.next_row <= at) {
        counted(inserted, { skipped: interleavedWrite(at, rows.length) });
        return pending.length;
      }
      at = current.next_row;
    } else {
      at = next;
    }
  }
  counted(inserted);
  if (at >= rows.length) return pending.length;
  const resume = rows[at]!;
  const index = pending.indexOf(resume);
  return index === -1 ? pending.length : index;
}

/** The deleted-parent clear for every Project a restored `sessions` or `session_tombstones` chunk names, run in the chunk's own batch. */
function deletedParentClears(chunk: readonly Record<string, unknown>[]): Bound[] {
  const byProject = new Map<string, string[]>();
  for (const row of chunk) {
    if (typeof row.project_id !== 'string' || typeof row.session_id !== 'string') continue;
    byProject.set(row.project_id, [...byProject.get(row.project_id) ?? [], row.session_id]);
  }
  return [...byProject].map(([projectId, sessionIds]) => clearDeletedParentsStatement(projectId, sessionIds));
}

/** One stored artifact's text and index row, for the download surface. */
export async function backupArtifact(db: RelationalStore, blobs: BlobStore, id: string): Promise<{ row: BackupIndexRow; text: string } | null> {
  return readArtifact(db, blobs, id);
}

/** Reads one artifact, compares it with what its row recorded, and records the outcome; null when no such backup exists. */
export async function verifyBackup(db: RelationalStore, blobs: BlobStore, id: string, now: number): Promise<BackupVerification | null> {
  const row = await readBackupRow(db, id);
  if (row === null) return null;
  if (row.size_bytes > MAX_BACKUP_BYTES) throw new BackupTooLargeError(row.size_bytes);
  const checked = await checkStoredArtifact(blobs, row);
  const state = checked.detail !== null ? 'failed' as const : row.sha256 === null ? null : 'verified' as const;
  const recorded = await recordBackupVerification(db, { id, key: row.key, state, checkedAt: now, detail: checked.detail });
  return recorded ? { state: state ?? 'unverified', checkedAt: now, detail: checked.detail } : null;
}

/** Pin or unpin one index row; a pinned backup is exempt from retention and consumes no slot. */
export async function setBackupPinned(db: RelationalStore, id: string, pinned: boolean): Promise<boolean> {
  return pinBackup(db,id,pinned);
}
