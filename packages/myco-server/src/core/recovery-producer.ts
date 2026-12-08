/**
 * The hosted recovery producer's stage machine: it drives one admitted attempt from an export the provider runs, to a
 * downloaded SQL export beside its captured schema, through the inventory that export's own bytes name, the copy of
 * every object that inventory registers, and a staging manifest completed only once all of it is verified.
 *
 * An attempt resting at `downloaded` is a settled export-only attempt. It is never advanced and its open manifest is
 * never rewritten; only an attempt admitted through the inventory path reaches `complete`.
 *
 * Every durable fact lives in the checkpoint the caller supplies, which on the hosted target is the platform's own
 * object storage: the source is unavailable to queries while it exports, so no progress may depend on reading it. The
 * ports are the only way out to a provider or a store, which is what makes the machine testable without one. A port
 * answers classified facts and never text, so no provider message, URL or exception can reach a status or a log.
 */
import { classifyRecoveryAbsence, matchesInventoryObject, recordMissingRecoveryObject, type InventoryObject, type RecoveryOmission } from './recovery-objects.js';
import { emit } from '../telemetry.js';
import { discardStoredBody, streamStoredObject, type StoredObjectHash, type StoredObjectStream } from './stored-object.js';
import type { ErrorClass } from './adapters.js';
import {
  STAGING_FORMAT, STAGING_MANIFEST_FILE, STAGING_SCHEMA_FILE, STAGING_SQL_FILE, stagingPath, type RecoveryStagingManifest,
} from './recovery-staging.js';
import {
  continueInventory, newInventoryProgress, Stalled, within, type InventoryProgress,
  type InventoryRefusal, type SavedDigest,
} from './recovery-inventory.js';
import {
  endStatements, feedStatements, newStatementScan, tableColumns, tableDefinition, type StatementScan,
} from '../db/sql-statements.js';

/**
 * How an attempt ends, or that it continues. `downloaded` is where a settled export-only attempt rests; the stages
 * an attempt advances through are named by `ADVANCING_STAGES`. `unconfirmed` is an attempt that sent its complete
 * manifest and could not confirm the publication inside its window: a write of it may still land, so the attempt
 * claims neither a published staging nor a failed one.
 */
export type AttemptStage =
  | 'preparing' | 'export' | 'download' | 'inventory' | 'copy' | 'downloaded' | 'complete' | 'unconfirmed' | 'failed';

/**
 * The stages a continuation may advance. One list, so the checkpoint's own query, the admission refusal and the
 * dispatch cannot drift apart, and an attempt at `downloaded` or `complete` is picked up by none of them.
 */
export const ADVANCING_STAGES = ['preparing', 'export', 'download', 'inventory', 'copy'] as const;

/** The advancing stages as a SQL list, for a store that keeps attempts in its own table. */
export const ADVANCING_STAGES_SQL = ADVANCING_STAGES.map((stage) => `'${stage}'`).join(', ');

/** The table definitions a schema names, by table, in the comparable form the splitter answers. */
export type TableDefinitions = Record<string, string>;

/** How far the export text has been read: the split in hand, and the bytes of a character it ends mid-way through. */
export interface ScanProgress {
  defined: TableDefinitions;
  scan: StatementScan;
  scanBytes: string;
}

interface ProducerOperation {
  name: 'source read' | 'multipart create' | `upload part ${number}` | 'multipart complete' | 'reconcile' | 'inventory' | 'copy' | 'manifest';
  startedAt: number;
}

/** One attempt's durable state. */
export interface AttemptState {
  id: number;
  stage: AttemptStage;
  /** The prefix every file of this attempt is written under. */
  prefix: string;
  startedAt: number;
  error: ProducerRefusal | null;
  /** Transient failures counted after the latest payload commit; exhaustion ends the attempt. */
  attempts: number;
  bookmark: string | null;
  polls: number;
  /** When this attempt first asked the provider for an export. A restart keeps it: the budget is attempt-wide. */
  exportStartedAt: number | null;
  /**
   * When this attempt last asked the provider to start an export whose end it has not seen, recorded before the
   * request is sent; null once an answer said that export ended (complete or error), or said nothing started. While
   * it is set, the export may be running, whichever attempt comes next (`AttemptCheckpoint.unsettledExport`).
   */
  exportRequestedAt: number | null;
  /** When the provider last answered for that export: the last time it is known to have been running. */
  exportAnsweredAt: number | null;
  /**
   * When the provider first answered that nothing is exporting for the export this attempt follows, after it last said
   * it ran; null while no such answer stands. The export is taken to have ended only once that answer has held for
   * `exportAbsentConfirmMs`.
   */
  exportAbsentAt?: number | null;
  exportCompletedAt: number | null;
  reExports: number;
  sqlBytes: number | null;
  sqlEtag: string | null;
  uploadId: string | null;
  downloadOffset: number;
  reconcileOffset: number;
  reconciled: number;
  /** The ordinary tables the capture named, which are the tables the export is asked for. */
  tables: string[];
  /** The definitions the capture held before any export ran, which the exported bytes are held to. */
  captured: TableDefinitions;
  defined: TableDefinitions;
  scan: StatementScan;
  scanBytes: string;
  /** When the inventory pass first ran for this attempt. A restart keeps it: the budget is attempt-wide. */
  inventoryStartedAt: number | null;
  /** How far the inventory has read the staged export, and the identity it has accumulated over those parts. */
  inventoryParts: number;
  inventoryBytes: number;
  inventoryScan: StatementScan;
  inventoryScanBytes: string;
  inventoryDigest: SavedDigest | null;
  /** The staged export's own fingerprint, from the pass that verified every recorded part of it. */
  databaseSha256: string | null;
  databaseBytes: number | null;
  copyStartedAt: number | null;
  /**
   * When this attempt's staging is complete, recorded before the manifest naming it is written. A rewrite after an
   * interruption reuses it, so the manifest an attempt publishes is the same manifest every time.
   */
  completedAt: number | null;
  /**
   * What admission published for this attempt, recorded by the checkpoint owner with the attempt itself. A completed
   * manifest takes its admission fields from here and only from here, never from a staging it is checking. An attempt
   * admitted without one settles at `downloaded`, as the producer that admitted it did.
   */
  admission: AdmittedManifest | null;
  /** The operation in progress, retained as diagnostic evidence when the attempt fails. */
  inFlight?: ProducerOperation | null;
}

export interface AttemptPart { part: number; bytes: number; sha256: string; etag: string }

/** An export some attempt asked for and never saw end, as the checkpoint holds it, with the bookmark that follows it. */
export interface UnsettledExport { attempt: number; requestedAt: number; answeredAt: number | null; bookmark: string | null }

/** One object the staged export's own rows name, and what a staged copy of it records. */
export interface AttemptObject extends InventoryObject {
  /** The digest the staged copy's own bytes hashed to, once it is staged. */
  stagedSha256: string | null;
  stagedBytes: number | null;
  omission?: RecoveryOmission['reason'];
}

/** The durable store an attempt advances in; the hosted target backs this with its own checkpoint SQL. */
export interface AttemptCheckpoint {
  open(): AttemptState | null;
  update(id: number, fields: Partial<AttemptState>): void;
  parts(id: number): AttemptPart[];
  /** Records one staged part with its cursor and scanner state, clearing its operation in the same durable step. */
  recordPart(id: number, part: AttemptPart, downloadOffset: number, progress: ScanProgress): void;
  clearParts(id: number): void;
  /**
   * Records the inventory's own progress together with the objects that step found, as one durable step. The objects
   * are held one to a row: a whole inventory in one value would outgrow what the store takes for a row.
   */
  recordInventory(id: number, progress: InventoryProgress, objects: readonly InventoryObject[]): void;
  /** Objects the inventory registered whose copy is not staged yet, in the order they were registered. */
  pendingObjects(id: number, limit: number): AttemptObject[];
  /** Records why one named object could not be copied. */
  recordOmitted(id: number, omission: RecoveryOmission): void;
  /** Records one staged object copy, by the digest and size its own staged bytes answered. */
  recordCopied(id: number, key: string, staged: { sha256: string; bytes: number }): void;
  /** Every object the inventory registered, staged or not. */
  objects(id: number): AttemptObject[];
  objectCounts(id: number): { registered: number; staged: number; omitted?: number };
  /**
   * The most recent attempt's export whose end no answer has shown (`exportRequestedAt` set), whatever that attempt's
   * stage, or null where every export requested has been seen to end.
   */
  unsettledExport(): UnsettledExport | null;
  /**
   * Record, on attempt `attempt`'s row whatever its stage, that the provider answered for its unsettled export at
   * `at` (`running`), or that its export no longer runs (`settled`).
   */
  noteUnsettled(attempt: number, outcome: { running: number } | 'settled'): void;
  /** The signed download URL never leaves the checkpoint: it is not returned, reported or staged. */
  signedUrl(id: number): Promise<string | null>;
  setSignedUrl(id: number, url: string | null): Promise<void>;
}

/**
 * Why a port could not answer, as facts alone: a request or an answer that did not arrive whole, a refused status, a
 * failure the provider itself reported, an answer whose shape cannot be used, bytes served in a content encoding other
 * than the one asked for, or a staging store that could not take a write. A port hands over no message of any kind.
 */
export interface PortFailure {
  cause: 'transport' | 'http' | 'provider' | 'protocol' | 'encoding' | 'storage';
  /** The status a refusal carried, where one exists. */
  status: number | null;
  transient: boolean;
}

/**
 * One answer about an export, as the shared reading (`readD1ExportAnswer`, `@goondocks/myco-shared/d1-export`) puts
 * it. Only `complete` and `ended` say an export ended; `refused` says the provider refused the credential before the
 * request did anything; an `error` settles nothing about the export, which may still run.
 */
export type ExportAnswer =
  | { status: 'running'; bookmark: string }
  | { status: 'complete'; bookmark: string; signedUrl: string }
  | { status: 'ended'; bookmark: string | null; absent?: true }
  | { status: 'refused'; failure: PortFailure }
  | { status: 'error'; bookmark: string | null; failure: PortFailure };

/** One ranged read of the signed export, or what stands in the way of reading it. */
export type RangeAnswer =
  | { status: 'part'; bytes: Uint8Array | ReadableStream<Uint8Array>; length: number; total: number; etag: string | null }
  | { status: 'gone' }
  | { status: 'unranged' }
  | { status: 'error'; failure: PortFailure };

/** One staged object copy, or what stands in the way of it. */
export type CopyAnswer =
  | { status: 'copied'; sha256: string; bytes: number }
  | { status: 'missing' }
  | { status: 'error'; failure: PortFailure };

export interface ProducerPorts {
  /** Reserve this attempt's next start before recording the provider request. */
  reserveExportStart?(attempt: AttemptState): Promise<ExportStartAdmission>;
  /** POST the export, or poll the one `bookmark` names. Reaches the provider's fixed API origin and nowhere else. */
  pollExport(bookmark: string | null): Promise<ExportAnswer>;
  /** Read `length` bytes of the signed export at `offset`. The signed URL carries no credential. */
  readRange(url: string, offset: number, length: number, signal?: AbortSignal): Promise<RangeAnswer>;
  /** Write one part of the staged export, answering its digest and provider etag. */
  writePart(prefix: string, uploadId: string, part: number, body: Uint8Array | ReadableStream<Uint8Array>, length: number, signal?: AbortSignal): Promise<{ sha256: string; etag: string }>;
  beginUpload(prefix: string, signal?: AbortSignal): Promise<string>;
  completeUpload(prefix: string, uploadId: string, parts: AttemptPart[]): Promise<{ bytes: number } | null>;
  abortUpload(prefix: string, uploadId: string): Promise<void>;
  /** Read back a stored range of the staged export, for reconciling an interrupted completion. */
  readStoredRange(prefix: string, offset: number, length: number, signal: AbortSignal): Promise<StoredObjectHash | null>;
  storedSize(prefix: string): Promise<number | null>;
  /**
   * Read one recorded part of the staged export, for the inventory that reads the objects its rows name. The signal
   * is aborted when the stage stops waiting; a store whose read cannot be cancelled discards the late result.
   */
  readStagedPart(prefix: string, offset: number, bytes: number, signal: AbortSignal): Promise<Uint8Array | null>;
  /** The digest of bytes in hand, as the platform computes it. */
  digest(bytes: Uint8Array, signal: AbortSignal): Promise<string>;
  /**
   * Copy one registered object from its `source` key into this attempt's staging under its `key`, answering the digest and size the staged bytes hashed
   * to. A copy repeated after a reset writes the same key again rather than assuming the first one landed. Where
   * `expected.sha256` is null the port measures a digest over the bytes it streams, so every staged object carries
   * one; that digest binds the copy, not the write the source row never recorded. The port streams: it holds no
   * whole object, and refuses a source whose size is not the size the row records before any byte is written. When
   * the signal aborts, the port stops streaming and releases what it holds; a store write that cannot be cancelled
   * may still land, and a later copy of the same key replaces it.
   */
  copyObject(prefix: string, object: { key: string; source: string }, expected: Pick<InventoryObject, 'bytes' | 'sha256'>, signal: AbortSignal): Promise<CopyAnswer>;
  restoreFailed?(objectKey: string): Promise<boolean>;
  /** Write the staging manifest and the captured schema. */
  writeStagingFile(prefix: string, name: string, body: string, signal?: AbortSignal): Promise<void>;
  /** Read back a staging file this attempt published, or null where the staging holds none. */
  readStagingFile(prefix: string, name: string, signal?: AbortSignal): Promise<string | null>;
  now(): number;
}

export type ExportStartAdmission =
  | { kind: 'reserved' | 'deferred' }
  | { kind: 'contended'; holder: string; since: number };

export interface ProducerLimits {
  /** Bytes per downloaded part. */
  partBytes: number;
  /** How long one admitted attempt may hold an export open in total, across continuations and restarts. */
  exportPollMs: number;
  /**
   * How long after the last answer about an export (or the request that started it, where none came) that export is
   * taken to run no longer. Until then no request starts another, from this attempt or the next.
   */
  exportStaleMs: number;
  /**
   * How long an export this attempt follows must go without saying it runs before an answer that nothing is exporting
   * is taken as its end (#1497): the provider may give that answer for a moment while the export still runs, so the
   * answer is asked for again once this has passed after the export last ran, and only then is another started.
   */
  exportAbsentConfirmMs: number;
  /** How long one call to the provider may take. The total an attempt may spend is `exportPollMs + requestMs`. */
  requestMs: number;
  /** How many times one continuation may poll before it returns for another. */
  maxPollsPerStep: number;
  /** How long one continuation may spend in total. */
  stepMs: number;
  /** Transient failures allowed between commits of payload progress. */
  maxTransient: number;
  /** How many times one attempt may ask the provider for a fresh export before it fails. */
  maxReExports: number;
  /** Recorded parts the inventory may verify and read in one continuation. */
  maxPartsPerStep: number;
  /** Objects the copy may stage in one continuation. */
  maxObjectsPerStep: number;
  /** How long one attempt may spend reading its inventory, across continuations and restarts. */
  inventoryMs: number;
  /** How long one attempt may spend copying its objects, across continuations and restarts. */
  copyMs: number;
  /** How long one object's copy may take; an object that takes longer is spent as a transient failure. */
  objectMs: number;
  /**
   * How long after its completion time is recorded a staging may take to be confirmed published. Inside this window
   * an unconfirmed publication is retried; past it, the attempt rests `unconfirmed` and holds back no new attempt.
   */
  publishMs: number;
}

/**
 * How long an advancing attempt may go without committing any checkpoint before it is failed as `producer_stalled`.
 *
 * Distinct from the stage deadlines (`exportPollMs`, `inventoryMs`, `copyMs`, `publishMs`), which a continuation
 * checks against a stage's own start while it runs. This fence covers the attempt no continuation advances at all:
 * every continuation commits a checkpoint at least once per step, well inside it, so only an attempt whose steps no
 * longer complete reaches it. It is checked when a hold is settled and when a continuation begins.
 */
export const PRODUCER_STALL_MS = 30 * 60_000;

/** How long each clean-up step of a failed attempt may take: aborting its upload, clearing its signed download. */
const FAILURE_CLEANUP_MS = 30_000;

export const PRODUCER_LIMITS: ProducerLimits = {
  // An export ends by completing, or by the provider cancelling it once nothing polls it, and either happens well
  // inside twice the time a polled export is allowed to run.
  partBytes: 32 * 1024 * 1024, exportPollMs: 600_000, exportStaleMs: 1_200_000, exportAbsentConfirmMs: 60_000, requestMs: 30_000, maxPollsPerStep: 12, stepMs: 20_000,
  maxTransient: 5, maxReExports: 3, maxPartsPerStep: 4, maxObjectsPerStep: 32, inventoryMs: 600_000, copyMs: 1_800_000,
  objectMs: 300_000, publishMs: 1_800_000,
};

/**
 * Why an attempt at `export` sends no request now: an export an earlier attempt requested may still run
 * (`earlier_export`), or its own request got no answer that says whether it started (`own_request`).
 */
export type ExportWait = 'earlier_export' | 'own_request';

/** Whether `attempt` waits on an unsettled export now, and on whose, as the export stage decides it. */
export function exportWait(
  attempt: { id: number; stage: AttemptStage; bookmark: string | null }, unsettled: UnsettledExport | null, now: number, limits: Pick<ProducerLimits, 'exportStaleMs'>,
): ExportWait | null {
  if (attempt.stage !== 'export' || attempt.bookmark !== null || unsettled === null) return null;
  if (now - (unsettled.answeredAt ?? unsettled.requestedAt) >= limits.exportStaleMs) return null;
  return unsettled.attempt === attempt.id ? 'own_request' : 'earlier_export';
}

/** What a continuation did, and when the attempt next needs one. `null` means nothing is open. */
export interface ContinuationReport {
  attempt: number | null;
  stage: AttemptStage | 'idle';
  progressed: boolean;
  /** Milliseconds until this attempt needs another continuation, or null when it needs none. */
  nextInMs: number | null;
  /** True only while the source is exporting, so a caller can hold back work that reads it. */
  sourcePaused: boolean;
  error?: ProducerRefusal;
}

const IDLE: ContinuationReport = { attempt: null, stage: 'idle', progressed: false, nextInMs: null, sourcePaused: false };

/** A failure the producer may spend a transient attempt on, rather than ending the attempt. */
export class TransientProducerFailure extends Error {
  constructor(readonly failure: PortFailure) { super('a recovery port answered a transient failure'); }
}

/**
 * Why an attempt ended, from a closed set. What an owner reads and what a log carries name a member of this set and
 * nothing else, which keeps provider text, a signed URL and an exception message out of both.
 */
export type ProducerRefusal =
  | 'provider_unavailable' | 'provider_refused'
  /** The provider answered in a content encoding the producer does not read. */
  | 'provider_unexpected' | 'export_failed' | 'export_not_offered' | 'export_unparsable'
  | 'export_stalled'
  /** The attempt's own request to start an export got no answer that says whether it started, inside its budget. */
  | 'export_unanswered'
  /** An earlier attempt's export stayed unsettled past the wait bound (`exportWaitBoundMs`): this attempt starts nothing beside it. */
  | 'export_unsettled'
  /** Another owner held the start reservation past the wait bound. */
  | 'export_start_reserved'
  /** A native producer's own child refused the artifact, or its caller withdrew it. */
  | 'artifact_refused' | 'artifact_cancelled'
  | 'backup_disabled'
  | 'download_unranged' | 'download_changed' | 'download_lost' | 'staging_unreconciled'
  | 'staging_changed' | 'inventory_disagrees' | 'inventory_unreadable' | 'inventory_oversize'
  | 'inventory_changed' | 'object_missing' | 'object_changed' | 'copy_stalled' | 'staging_incomplete'
  | 'schema_disagrees' | 'producer_stalled' | 'internal';

/** What the inventory pass's own refusals mean in the producer's closed set. */
const INVENTORY_REFUSAL: Record<InventoryRefusal, ProducerRefusal> = {
  object_changed: 'staging_changed', export_unparsable: 'export_unparsable', export_stalled: 'export_stalled',
  inventory_disagrees: 'inventory_disagrees', inventory_unreadable: 'inventory_unreadable',
  inventory_oversize: 'inventory_oversize',
};

/** What a transient failure is reported as, while the attempt spends it and once it ends the attempt. */
const TRANSIENT_REFUSAL: Record<PortFailure['cause'], ProducerRefusal> = {
  transport: 'provider_unavailable', http: 'provider_unavailable', provider: 'provider_unavailable',
  protocol: 'provider_unavailable', encoding: 'provider_unexpected', storage: 'provider_unavailable',
};

const COPY_REFUSAL: Record<PortFailure['cause'], ProducerRefusal> = {
  transport: 'provider_unavailable', http: 'object_changed', provider: 'object_changed',
  protocol: 'object_changed', encoding: 'provider_unexpected', storage: 'provider_unavailable',
};

const EXPORT_REFUSAL: Record<PortFailure['cause'], ProducerRefusal> = {
  transport: 'provider_unavailable', http: 'provider_refused', provider: 'export_failed',
  protocol: 'export_not_offered', encoding: 'provider_unexpected', storage: 'provider_unavailable',
};

const DOWNLOAD_REFUSAL: Record<PortFailure['cause'], ProducerRefusal> = {
  transport: 'provider_unavailable', http: 'download_changed', provider: 'download_changed',
  protocol: 'download_changed', encoding: 'provider_unexpected', storage: 'provider_unavailable',
};

/** The exception shapes a log may name, so an unexpected throw is classified rather than quoted. */
const THROWN = ['Error', 'TypeError', 'RangeError', 'SyntaxError'] as const;
type ThrownShape = (typeof THROWN)[number] | 'other';

const thrownShape = (error: unknown): ThrownShape => {
  const named = error instanceof Error ? error.name : '';
  return (THROWN as readonly string[]).includes(named) ? named as ThrownShape : 'other';
};

/** Records what a log may carry: the refusal, and counts. No value here can hold text a provider chose. */
function refuse(
  attempt: AttemptState, refusal: ProducerRefusal, facts: Record<string, number | boolean | string> = {}, shape?: ThrownShape,
): ProducerRefusal {
  emit({ kind: 'recovery_attempt_failed', attempt: attempt.id, stage: attempt.stage, refusal, ...facts, ...(attempt.inFlight == null ? {} : { operation: attempt.inFlight.name, operationStartedAt: attempt.inFlight.startedAt }), ...(shape === undefined ? {} : { thrown: shape }) });
  return refusal;
}

/**
 * Advances the one open attempt by one continuation. It never opens an attempt: admission is a separate decision
 * that reads the Deployment, and this runs while the Deployment may be unreadable.
 */
export async function continueAttempt(
  checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits = PRODUCER_LIMITS,
): Promise<ContinuationReport> {
  let open = checkpoint.open();
  if (open === null) return IDLE;
  const started = ports.now();
  try {
    if (open.stage === 'export') return await pollExportStage(open, checkpoint, ports, limits, started);
    if (open.stage === 'download') return await boundedDownload(open, checkpoint, ports, limits, started);
    if (open.stage === 'inventory') open = operation(checkpoint, open, ports, 'inventory');
    if (open.stage === 'inventory') return await inventoryStage(open, checkpoint, ports, limits, started);
    if (open.stage === 'copy') return await copyStage(open, checkpoint, ports, limits, started);
    return { ...IDLE, attempt: open.id, stage: open.stage };
  } catch (error) {
    const current = checkpoint.open();
    if (current?.id === open.id) open = current;
    if (error instanceof TransientProducerFailure && open.attempts + 1 < limits.maxTransient) {
      const { cause, status } = error.failure;
      emit({ kind: 'recovery_attempt_transient', attempt: open.id, stage: open.stage, spent: open.attempts + 1, cause, status });
      checkpoint.update(open.id, { attempts: open.attempts + 1, error: TRANSIENT_REFUSAL[cause] });
      return { attempt: open.id, stage: open.stage, progressed: false, nextInMs: 1_000, sourcePaused: open.stage === 'export', error: TRANSIENT_REFUSAL[cause] };
    }
    if (error instanceof TransientProducerFailure) {
      return failAttempt(open, checkpoint, ports, TRANSIENT_REFUSAL[error.failure.cause], { spent: open.attempts, status: error.failure.status ?? 0 });
    }
    // An interrupted step spends one bounded attempt and keeps its stage; exhaustion is terminal.
    if (open.attempts + 1 < limits.maxTransient) {
      emit({ kind: 'recovery_attempt_interrupted', attempt: open.id, stage: open.stage, spent: open.attempts + 1, thrown: thrownShape(error) });
      checkpoint.update(open.id, { attempts: open.attempts + 1 });
      return { attempt: open.id, stage: open.stage, progressed: false, nextInMs: 1_000, sourcePaused: open.stage === 'export' };
    }
    return failAttempt(open, checkpoint, ports, 'internal', { spent: open.attempts + 1 }, thrownShape(error));
  }
}

/** Fails an attempt: the terminal state is durable first, then its upload is aborted and its signed download cleared, and the refusal is announced. */
export async function failAttempt(
  attempt: AttemptState, checkpoint: AttemptCheckpoint, ports: Pick<ProducerPorts, 'now' | 'abortUpload'>, refusal: ProducerRefusal,
  facts: Record<string, number | boolean | string> = {}, shape?: ThrownShape, cleanupMs = FAILURE_CLEANUP_MS,
): Promise<ContinuationReport> {
  const upload = attempt.uploadId;
  // The terminal state is durable before it is announced, and the clearing up that follows cannot change it.
  checkpoint.update(attempt.id, { stage: 'failed', error: refusal, uploadId: null });
  checkpoint.clearParts(attempt.id);
  // Each clean-up step has its own deadline, so one that never settles cannot hold back the next or the announcement.
  const reached = (work: () => Promise<void>): Promise<boolean> => within(work, cleanupMs, ports.now).then(() => true, () => false);
  const aborted = upload === null ? true : await reached(() => ports.abortUpload(attempt.prefix, upload));
  const cleared = await reached(() => checkpoint.setSignedUrl(attempt.id, null));
  refuse(attempt, refusal, { ...facts, uploadAborted: aborted, signedUrlCleared: cleared }, shape);
  return { attempt: attempt.id, stage: 'failed', progressed: true, nextInMs: null, sourcePaused: false, error: refusal };
}

/**
 * Starts this attempt's export again inside its bound: the parts and the signed download go, the cursor returns to
 * the beginning, and the attempt's export origin stands.
 */
async function restartExport(
  state: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits,
  exhausted: ProducerRefusal,
): Promise<ContinuationReport> {
  if (state.reExports + 1 > limits.maxReExports) {
    return failAttempt(state, checkpoint, ports, exhausted, { reExports: state.reExports + 1 });
  }
  await checkpoint.setSignedUrl(state.id, null);
  if (state.uploadId !== null) await ports.abortUpload(state.prefix, state.uploadId).catch(() => undefined);
  checkpoint.clearParts(state.id);
  checkpoint.update(state.id, {
    stage: 'export', bookmark: null, exportCompletedAt: null,
    sqlBytes: null, sqlEtag: null, uploadId: null, downloadOffset: 0, reconcileOffset: 0, reExports: state.reExports + 1,
    ...freshScan(),
  });
  return { attempt: state.id, stage: 'export', progressed: true, nextInMs: 0, sourcePaused: false };
}

/** How often an attempt waiting out an unsettled export looks again, so its checkpoint commits well inside the stall fence. */
const UNSETTLED_RECHECK_MS = 60_000;

/**
 * How long after the request of an unsettled export an attempt may wait on it: the time a polled export may run, and
 * then two quiet windows. Past it the waiting attempt fails `export_unsettled`, sending nothing, so a provider that
 * answers `running` without end cannot hold every later backup, and deletion, waiting for ever.
 */
export const exportWaitBoundMs = (limits: Pick<ProducerLimits, 'exportPollMs' | 'exportStaleMs'>): number => limits.exportPollMs + 2 * limits.exportStaleMs;

/**
 * Polls the export back to back inside one continuation; the source is unreadable for as long as this runs.
 *
 * A request that starts an export is recorded before it is sent (`exportRequestedAt`), and nothing sends another
 * while an export some attempt requested may still run: one whose end no answer has shown, answered for inside
 * `exportStaleMs`. An attempt that finds one waits it out. An export ends only on an answer that says so; an answer that
 * settles nothing about an export this attempt follows spends a transient attempt and keeps following it, and never
 * starts another beside it.
 */
async function pollExportStage(
  attempt: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits, started: number,
): Promise<ContinuationReport> {
  let bookmark = attempt.bookmark;
  const before = attempt.polls;
  let polls = before;
  // The attempt's export origin, held in the checkpoint from its first request: one budget covers every continuation
  // and restart.
  let exportStartedAt = attempt.exportStartedAt;
  // Whether this attempt holds a request of its own that no answer has settled.
  let requested = attempt.exportRequestedAt;
  const stalled = (at: number): boolean => exportStartedAt !== null && at - exportStartedAt > limits.exportPollMs;
  /** The attempt fails, sending nothing, when an earlier attempt's export stayed unsettled past the wait bound. */
  const failUnsettled = (unsettled: UnsettledExport): Promise<ContinuationReport> => {
    checkpoint.update(attempt.id, { polls });
    return failAttempt(attempt, checkpoint, ports, 'export_unsettled', { waitedMs: ports.now() - unsettled.requestedAt, requestedBy: unsettled.attempt, polls });
  };
  /** The attempt waits, sending nothing, while an export an attempt requested may still run. */
  const waiting = (unsettled: UnsettledExport, quietMs: number): ContinuationReport => {
    checkpoint.update(attempt.id, { polls });
    emit({ kind: 'recovery_export_unsettled', attempt: attempt.id, requestedBy: unsettled.attempt, quietMs });
    // Whether that export still runs is not known, so the source is not reported paused: the tick reads on, and
    // an unreadable Deployment is what it already tolerates.
    return { attempt: attempt.id, stage: 'export', progressed: false, nextInMs: Math.min(limits.exportStaleMs - quietMs, UNSETTLED_RECHECK_MS), sourcePaused: false };
  };
  // An attempt following a bookmark with no recorded request (a Worker from before requests were recorded) records one
  // before it asks anything, so an answer that fails, or an attempt that ends, never leaves it taken as settled.
  if (bookmark !== null && requested === null) {
    requested = exportStartedAt ?? ports.now();
    checkpoint.update(attempt.id, { exportRequestedAt: requested });
  }
  for (let step = 0; step < limits.maxPollsPerStep && ports.now() - started < limits.stepMs; step += 1) {
    if (stalled(ports.now())) {
      checkpoint.update(attempt.id, { polls });
      // An attempt whose own start got no answer did not stall on an export it followed: it never learned of one.
      const refusal = bookmark === null && requested !== null ? 'export_unanswered' : 'export_stalled';
      return failAttempt(attempt, checkpoint, ports, refusal, { elapsedMs: ports.now() - exportStartedAt!, polls });
    }
    if (bookmark === null) {
      const unsettled = checkpoint.unsettledExport();
      const quietMs = unsettled === null ? null : ports.now() - (unsettled.answeredAt ?? unsettled.requestedAt);
      // An earlier attempt's export is waited on for a bounded time from its request, however often it answers.
      const pastBound = unsettled !== null && unsettled.attempt !== attempt.id && ports.now() - unsettled.requestedAt > exportWaitBoundMs(limits);
      if (quietMs !== null && quietMs < limits.exportStaleMs) {
        if (pastBound) return failUnsettled(unsettled!);
        return waiting(unsettled!, quietMs);
      }
      if (requested !== null) {
        checkpoint.update(attempt.id, { polls });
        return failAttempt(attempt, checkpoint, ports, 'export_unanswered', { polls });
      }
      // An earlier attempt's export past the window that is followed by a bookmark is asked after once before
      // another starts: one still running is waited on, and only an answer that it ended, or none that settles it,
      // lets it go.
      if (unsettled !== null && unsettled.attempt !== attempt.id && unsettled.bookmark !== null) {
        const probe = await ports.pollExport(unsettled.bookmark);
        polls += 1;
        if (probe.status === 'running') {
          checkpoint.noteUnsettled(unsettled.attempt, { running: ports.now() });
          if (pastBound) return failUnsettled(unsettled);
          return waiting({ ...unsettled, answeredAt: ports.now() }, 0);
        }
        // An answer that did not arrive whole settles nothing: it is spent from the transient bound, as any other.
        if (probe.status === 'error' && probe.failure.transient) {
          checkpoint.update(attempt.id, { polls });
          throw new TransientProducerFailure(probe.failure);
        }
        checkpoint.noteUnsettled(unsettled.attempt, 'settled');
        // Another attempt's export may still be recorded behind it: the list is read again before anything starts.
        continue;
      }
      const admission = await ports.reserveExportStart?.(attempt);
      const now = ports.now();
      if (admission !== undefined && admission.kind !== 'reserved') {
        checkpoint.update(attempt.id, { polls });
        const remaining = admission.kind === 'contended' ? exportWaitBoundMs(limits) - (now - admission.since) : UNSETTLED_RECHECK_MS;
        if (admission.kind === 'contended' && remaining <= 0) {
          return failAttempt(attempt, checkpoint, ports, 'export_start_reserved', { holder: admission.holder, waitedMs: now - admission.since, polls });
        }
        return { attempt: attempt.id, stage: 'export', progressed: false, nextInMs: Math.min(remaining, UNSETTLED_RECHECK_MS), sourcePaused: false };
      }
      if (exportStartedAt === null) exportStartedAt = now;
      requested = now;
      checkpoint.update(attempt.id, { exportStartedAt, exportRequestedAt: now, exportAnsweredAt: null, polls });
    }
    const answer = await ports.pollExport(bookmark);
    polls += 1;
    if (answer.status === 'refused' && bookmark === null) {
      // A refused credential started nothing.
      requested = null;
      checkpoint.update(attempt.id, { polls, exportRequestedAt: null });
      return failAttempt(attempt, checkpoint, ports, 'provider_refused', { status: answer.failure.status ?? 0, polls });
    }
    if (answer.status === 'refused' || answer.status === 'error') {
      checkpoint.update(attempt.id, { polls });
      // An export this attempt follows is followed on, whatever this answer said: only an answer that says it ended
      // ends it. Such answers are spent from the attempt's transient bound.
      if (bookmark !== null || (answer.status === 'error' && answer.failure.transient)) throw new TransientProducerFailure(answer.failure);
      // A fresh request refused: the attempt ends, and the export it may have started stays recorded as unsettled.
      return failAttempt(attempt, checkpoint, ports, EXPORT_REFUSAL[answer.failure.cause], { status: answer.failure.status ?? 0, polls });
    }
    if (answer.status === 'ended' && answer.absent === true && bookmark !== null) {
      // The provider says nothing is exporting, which it may answer for a moment while the export this attempt follows
      // still runs. That export stays recorded and is asked after again until the first such answer has held for
      // `exportAbsentConfirmMs`; an answer that nothing is exporting then is its end, and only then is another started.
      const absentSince = attempt.exportAbsentAt ?? ports.now();
      if (ports.now() - absentSince < limits.exportAbsentConfirmMs) {
        checkpoint.update(attempt.id, { bookmark, polls, exportAbsentAt: absentSince });
        emit({ kind: 'recovery_export_absent', attempt: attempt.id, quietMs: ports.now() - absentSince });
        return { attempt: attempt.id, stage: 'export', progressed: true, nextInMs: limits.exportAbsentConfirmMs - (ports.now() - absentSince), sourcePaused: true };
      }
    }
    if (answer.status === 'ended') {
      requested = null;
      checkpoint.update(attempt.id, { polls, exportRequestedAt: null, exportAnsweredAt: ports.now(), exportAbsentAt: null });
      // A confirmed absent export may be requested again inside the attempt's bound. A failed export is terminal.
      if (answer.absent === true && bookmark !== null) return restartExport({ ...attempt, bookmark, polls }, checkpoint, ports, limits, 'export_failed');
      return failAttempt(attempt, checkpoint, ports, 'export_failed', { polls });
    }
    bookmark = answer.bookmark;
    if (answer.status === 'complete') {
      await checkpoint.setSignedUrl(attempt.id, answer.signedUrl);
      checkpoint.update(attempt.id, { stage: 'download', bookmark, polls, exportCompletedAt: ports.now(), exportRequestedAt: null, exportAnsweredAt: ports.now(), exportAbsentAt: null });
      return { attempt: attempt.id, stage: 'download', progressed: true, nextInMs: 0, sourcePaused: false };
    }
    // An export followed without a recorded request (a deploy mid-export) records one now, so it is never
    // taken as settled while it runs.
    if (requested === null) requested = exportStartedAt ?? ports.now();
    checkpoint.update(attempt.id, { bookmark, polls, exportRequestedAt: requested, exportAnsweredAt: ports.now(), exportAbsentAt: null, error: null });
    // An export still running past the budget ends the attempt; a completion a poll inside the budget answered
    // stands.
    if (stalled(ports.now())) {
      return failAttempt({ ...attempt, bookmark }, checkpoint, ports, 'export_stalled', { elapsedMs: ports.now() - exportStartedAt!, polls });
    }
  }
  // The export still runs, so the next continuation must arrive at once: an unpolled export cancels itself. A step that
  // only settled an earlier export has nothing of its own running.
  return { attempt: attempt.id, stage: 'export', progressed: polls > before, nextInMs: 0, sourcePaused: bookmark !== null || requested !== null };
}

/** Records the operation in hand without declaring durable progress. */
function operation(checkpoint: AttemptCheckpoint, state: AttemptState, ports: ProducerPorts, name: ProducerOperation['name']): AttemptState {
  const inFlight = { name, startedAt: ports.now() };
  checkpoint.update(state.id, { inFlight });
  return { ...state, inFlight };
}

/** A download's writes are admitted only while its shared deadline still holds. */
async function boundedDownload(
  state: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits, started: number,
): Promise<ContinuationReport> {
  let terminal: ProducerRefusal | null = null;
  const deadlineAt = started + Math.min(limits.requestMs, limits.stepMs);
  try {
    return await within(async (signal) => {
      const admit = <A extends unknown[], R>(write: (...args: A) => R) => (...args: A): R => {
        signal.throwIfAborted();
        if (ports.now() > deadlineAt) throw new Stalled('a download passed its deadline');
        return write(...args);
      };
      const guarded: AttemptCheckpoint = {
        ...checkpoint,
        update: admit((id: number, fields: Partial<AttemptState>) => {
          checkpoint.update(id, fields);
          if (fields.stage === 'failed') terminal = fields.error ?? 'internal';
        }),
        recordPart: admit(checkpoint.recordPart),
        setSignedUrl: (id, url) => terminal !== null && url === null
          ? checkpoint.setSignedUrl(id, null)
          : admit(checkpoint.setSignedUrl)(id, url),
        clearParts: admit(checkpoint.clearParts),
      };
      const sources: StoredObjectStream[] = [];
      const owned: ProducerPorts = {
        ...ports,
        async readRange(url, offset, length) {
          const answer = await ports.readRange(url, offset, length, signal);
          if (signal.aborted && answer.status === 'part' && !(answer.bytes instanceof Uint8Array)) {
            await discardStoredBody(answer.bytes);
          }
          signal.throwIfAborted();
          if (answer.status !== 'part' || answer.bytes instanceof Uint8Array) return answer;
          const source = streamStoredObject(answer.bytes, answer.length, signal, false);
          sources.push(source);
          return { ...answer, bytes: source.stream };
        },
      };
      try { return await downloadStage(state, guarded, owned, limits, started, signal); }
      finally { await Promise.all(sources.map(source => source.release())); }
    }, Math.max(0, deadlineAt - ports.now()), ports.now);
  } catch (error) {
    if (terminal !== null) return { attempt: state.id, stage: 'failed', progressed: true, nextInMs: null, sourcePaused: false, error: terminal };
    if (error instanceof Stalled) throw new TransientProducerFailure({ cause: 'transport', status: null, transient: true });
    throw error;
  }
}

/** Ranged reads of the signed export into staged parts, each recorded with its digest before the next begins. */
async function downloadStage(
  attempt: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits, started: number, signal: AbortSignal,
): Promise<ContinuationReport> {
  let state = attempt;
  let progressed = false;
  const restart = (): Promise<ContinuationReport> => restartExport(state, checkpoint, ports, limits, 'download_lost');

  if (state.sqlBytes === null || state.downloadOffset < state.sqlBytes) {
    if (ports.now() - started > limits.stepMs) {
      return { attempt: state.id, stage: 'download', progressed, nextInMs: 0, sourcePaused: false };
    }
    state = operation(checkpoint, state, ports, 'source read');
    const url = await checkpoint.signedUrl(state.id);
    if (url === null) return restart();
    const length = state.sqlBytes === null ? limits.partBytes : Math.min(limits.partBytes, state.sqlBytes - state.downloadOffset);
    const answer = await ports.readRange(url, state.downloadOffset, length, signal);
    if (answer.status === 'gone') return restart();
    if (answer.status === 'unranged') return failAttempt(state, checkpoint, ports, 'download_unranged');
    if (answer.status === 'error') {
      if (answer.failure.transient) throw new TransientProducerFailure(answer.failure);
      return failAttempt(state, checkpoint, ports, DOWNLOAD_REFUSAL[answer.failure.cause], { status: answer.failure.status ?? 0 });
    }
    if (state.sqlBytes === null) {
      checkpoint.update(state.id, { sqlBytes: answer.total, sqlEtag: answer.etag });
      state = { ...state, sqlBytes: answer.total, sqlEtag: answer.etag };
    } else if (answer.total !== state.sqlBytes || (state.sqlEtag !== null && answer.etag !== null && answer.etag !== state.sqlEtag)) {
      return failAttempt(state, checkpoint, ports, 'download_changed', { total: answer.total, expected: state.sqlBytes });
    }
    let uploadId = state.uploadId;
    if (uploadId === null) {
      state = operation(checkpoint, state, ports, 'multipart create');
      uploadId = await ports.beginUpload(state.prefix, signal);
      checkpoint.update(state.id, { uploadId });
      state = { ...state, uploadId };
    }
    const number = checkpoint.parts(state.id).length + 1;
    const offset = state.downloadOffset + answer.length;
    const last = offset >= (state.sqlBytes ?? offset);
    let progress: ScanProgress = state;
    let unparsable = false;
    const scan = (bytes: Uint8Array, end: boolean): void => {
      signal.throwIfAborted();
      try { progress = readDefinitions({ ...state, ...progress }, bytes, end); }
      catch (error) { unparsable = true; throw error; }
    };
    const body = answer.bytes instanceof Uint8Array ? answer.bytes : answer.bytes.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { scan(chunk, false); controller.enqueue(chunk); },
        flush() { scan(new Uint8Array(), last); },
      }), { signal },
    );
    state = operation(checkpoint, state, ports, `upload part ${number}`);
    let written: { sha256: string; etag: string };
    try {
      written = await ports.writePart(state.prefix, uploadId, number, body, answer.length, signal);
      if (answer.bytes instanceof Uint8Array) scan(answer.bytes, last);
    } catch (error) {
      if (unparsable) return failAttempt(state, checkpoint, ports, 'export_unparsable', { offset });
      throw error;
    }
    // The cursor and the reading of the bytes it covers commit together, so a resumed attempt reads every byte once.
    checkpoint.recordPart(state.id, { part: number, bytes: answer.length, ...written }, offset, progress);
    state = { ...state, downloadOffset: offset, ...progress };
    progressed = true;
    return { attempt: state.id, stage: 'download', progressed, nextInMs: 0, sourcePaused: false };
  }

  // The capture and the exported bytes must define the same tables the same way: a capture that no longer describes
  // the export is not a snapshot of anything. `sqlite_sequence` carries rows without a definition of its own.
  const disagreement = definitionsDisagree(state.captured, state.defined);
  if (disagreement !== null) return failAttempt(state, checkpoint, ports, 'schema_disagrees', disagreement);
  const parts = checkpoint.parts(state.id);
  state = operation(checkpoint, state, ports, 'multipart complete');
  const completed = state.uploadId === null ? null : await ports.completeUpload(state.prefix, state.uploadId, parts);
  if (completed === null) {
    // An interrupted completion leaves the upload gone and the object present: only the recorded part digests decide.
    state = operation(checkpoint, state, ports, 'reconcile');
    const reconciled = await reconcileStored(state, checkpoint, ports, signal);
    if (reconciled.pending) return { attempt: state.id, stage: 'download', progressed: true, nextInMs: 0, sourcePaused: false };
    if (!reconciled.ok) return failAttempt(state, checkpoint, ports, 'staging_unreconciled', reconciled.facts ?? {});
    checkpoint.update(state.id, { reconciled: 1 });
  } else if (completed.bytes !== state.sqlBytes) {
    return failAttempt(state, checkpoint, ports, 'staging_unreconciled', { staged: completed.bytes, expected: state.sqlBytes ?? 0 });
  }
  await checkpoint.setSignedUrl(state.id, null);
  // The staged export is whole and verified. An attempt whose admission is recorded reads the inventory its rows name
  // next; one admitted without that record rests where the producer that admitted it left such an attempt.
  if ((state.admission ?? null) === null) {
    checkpoint.update(state.id, { stage: 'downloaded', uploadId: null, error: null, inFlight: null });
    return { attempt: state.id, stage: 'downloaded', progressed: true, nextInMs: null, sourcePaused: false };
  }
  checkpoint.update(state.id, { stage: 'inventory', uploadId: null, error: null, inFlight: null });
  return { attempt: state.id, stage: 'inventory', progressed: true, nextInMs: 0, sourcePaused: false };
}

/**
 * Reads the staged export by its recorded parts: every part held to the digest the download wrote for it, its rows
 * read for the objects they name, and one resumable digest accumulated over those same verified bytes. The objects
 * are committed one to a row as they are found, so no checkpoint value grows with the export.
 */
async function inventoryStage(
  attempt: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits, started: number,
): Promise<ContinuationReport> {
  let state = attempt;
  if (state.inventoryStartedAt === null) {
    checkpoint.update(state.id, { inventoryStartedAt: started });
    state = { ...state, inventoryStartedAt: started };
  }
  if (state.sqlBytes === null) return failAttempt(state, checkpoint, ports, 'inventory_disagrees', { sqlBytes: -1 });
  if ((state.admission ?? null) === null) return failAttempt(state, checkpoint, ports, 'staging_incomplete', { admitted: false });
  const columns = tableColumnsOf(state.captured);
  const progress: InventoryProgress = {
    parts: state.inventoryParts,
    bytes: state.inventoryBytes,
    // Objects already found are rows of their own, so a continuation carries none of them in hand.
    objects: {},
    scan: state.inventoryScan,
    scanBytes: state.inventoryScanBytes,
    digest: state.inventoryDigest ?? newInventoryProgress().digest,
  };
  const step = await continueInventory(
    {
      prefix: state.prefix,
      parts: checkpoint.parts(state.id).map((part) => ({ part: part.part, bytes: part.bytes, sha256: part.sha256 })),
      sqlBytes: state.sqlBytes,
      startedAt: state.inventoryStartedAt ?? started,
      columns,
      progress,
    },
    {
      readPart: (prefix, offset, bytes, signal) => ports.readStagedPart(prefix, offset, bytes, signal),
      digest: (bytes, signal) => ports.digest(bytes, signal),
      now: ports.now,
    },
    {
      maxPartsPerStep: limits.maxPartsPerStep, stepMs: limits.stepMs, inventoryMs: limits.inventoryMs,
      requestMs: limits.requestMs,
    },
  );
  if ('refusal' in step) return failAttempt(state, checkpoint, ports, INVENTORY_REFUSAL[step.refusal], step.facts);
  const found = Object.values(step.progress.objects);
  checkpoint.recordInventory(state.id, step.progress, found);
  if (!step.done) {
    return { attempt: state.id, stage: 'inventory', progressed: true, nextInMs: 0, sourcePaused: false };
  }
  checkpoint.update(state.id, {
    stage: 'copy', databaseSha256: step.database.sha256, databaseBytes: step.database.bytes, error: null,
  });
  emit({
    kind: 'recovery_inventory_read', attempt: state.id, bytes: step.database.bytes,
    objects: checkpoint.objectCounts(state.id).registered,
  });
  return { attempt: state.id, stage: 'copy', progressed: true, nextInMs: 0, sourcePaused: false };
}

/**
 * Copies every object the inventory registered into this attempt's staging, one bounded batch per continuation, and
 * completes the staging once every one of them is staged and verified. A copy repeated after a reset writes the same
 * key again: the staging store holds the object, so a repeated write costs bytes and changes nothing.
 *
 * Each copy runs under the reviewed deadline owner, bounded by `objectMs` and by what `copyMs` has left. A copy that
 * settles past its deadline is never recorded: inside the stage budget it is spent as a transient failure, and past
 * it the attempt ends before anything is published.
 */
async function copyStage(
  attempt: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits, started: number,
): Promise<ContinuationReport> {
  let state = attempt;
  if (state.copyStartedAt === null) {
    checkpoint.update(state.id, { copyStartedAt: started });
    state = { ...state, copyStartedAt: started };
  }
  const copyStartedAt = state.copyStartedAt ?? started;
  const left = (at: number): number => limits.copyMs - (at - copyStartedAt);
  const stalled = (at: number): Promise<ContinuationReport> =>
    failAttempt(state, checkpoint, ports, 'copy_stalled', { elapsedMs: at - copyStartedAt, staged: checkpoint.objectCounts(state.id).staged });
  let progressed = false;
  for (let staged = 0; staged < limits.maxObjectsPerStep; staged += 1) {
    const now = ports.now();
    const pending = checkpoint.pendingObjects(state.id, 1);
    if (pending.length === 0) break;
    if (left(now) <= 0) return stalled(now);
    if (now - started >= limits.stepMs) break;
    const object = pending[0]!;
    let copy: { answer: CopyAnswer; absence: Awaited<ReturnType<typeof classifyRecoveryAbsence>> };
    state = operation(checkpoint, state, ports, 'copy');
    try {
      copy = await within(
        async (signal) => {
          const answer = await ports.copyObject(state.prefix, { key: object.key, source: object.source }, object, signal);
          const absence = answer.status === 'missing' && !signal.aborted
            ? await classifyRecoveryAbsence(object.key, ports.restoreFailed) : null;
          return { answer, absence };
        },
        Math.min(limits.objectMs, left(now)), ports.now,
      );
    } catch (error) {
      if (!(error instanceof Stalled)) throw error;
      const at = ports.now();
      if (left(at) <= 0) return stalled(at);
      throw new TransientProducerFailure({ cause: 'transport', status: null, transient: true });
    }
    const { answer, absence } = copy;
    if (answer.status === 'missing') {
      if (absence === null) return failAttempt(state, checkpoint, ports, 'object_missing');
      const omission = { key: object.key, reason: absence };
      checkpoint.recordOmitted(state.id, omission);
      recordMissingRecoveryObject(omission);
      progressed = true;
      continue;
    }
    if (answer.status === 'error') {
      if (answer.failure.transient) throw new TransientProducerFailure(answer.failure);
      return failAttempt(state, checkpoint, ports, COPY_REFUSAL[answer.failure.cause], { status: answer.failure.status ?? 0 });
    }
    // A staged copy answers for itself: its size, and the digest the source recorded wherever it recorded one.
    if (!matchesInventoryObject(object, answer)) {
      return failAttempt(state, checkpoint, ports, 'object_changed', { staged: answer.bytes, ...(object.bytes === null ? {} : { expected: object.bytes }) });
    }
    checkpoint.recordCopied(state.id, object.key, { sha256: answer.sha256, bytes: answer.bytes });
    progressed = true;
  }
  const counts = checkpoint.objectCounts(state.id);
  if (counts.staged + (counts.omitted ?? 0) < counts.registered) {
    return { attempt: state.id, stage: 'copy', progressed, nextInMs: 0, sourcePaused: false };
  }
  return await completeStaging(state, checkpoint, ports, limits);
}

/** The column order each captured definition declares, for the reader that maps a row by its own schema. */
function tableColumnsOf(captured: TableDefinitions): Record<string, readonly string[]> {
  const columns: Record<string, readonly string[]> = {};
  for (const [table, definition] of Object.entries(captured)) {
    const declared = tableColumns(definition);
    if (declared !== null) columns[table] = declared;
  }
  return columns;
}

/** The fields a staging manifest carries from admission, which completion keeps rather than writes again. */
interface AdmittedManifest {
  source: { target: string; locator: string };
  startedAt: string;
  schema: { sha256: string; bytes: number };
  configuration: Record<string, unknown>;
  credentialsRequired: string[];
}

/**
 * The manifest a completed staging carries: what admission published, the fingerprint of the export every recorded
 * part is held to, and every object the export's own rows name with the digest its staged copy answered.
 */
function completeStagingManifest(input: {
  admitted: AdmittedManifest;
  completedAt: number;
  database: { sha256: string; bytes: number };
  bookmark: string | null;
  objects: readonly { key: string; bytes: number; sha256: string }[];
  uncopiedObjects?: RecoveryOmission[];
}): RecoveryStagingManifest {
  return {
    format: STAGING_FORMAT,
    source: input.admitted.source,
    status: 'complete',
    startedAt: input.admitted.startedAt,
    completedAt: new Date(input.completedAt).toISOString(),
    database: input.database,
    schema: input.admitted.schema,
    ...(input.bookmark === null ? {} : { exportBookmark: input.bookmark }),
    configuration: input.admitted.configuration,
    credentialsRequired: input.admitted.credentialsRequired,
    ...(input.uncopiedObjects === undefined ? {} : { uncopiedObjects: input.uncopiedObjects }),
    objects: [...input.objects].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)),
  };
}

/**
 * Completes the staging, once every registered object is staged and verified, and confirms that publication.
 *
 * The publication contract:
 * - Before a completion time is recorded nothing is published, so the copy budget still applies and an attempt past
 *   it ends without writing a manifest.
 * - The completion time is recorded before the manifest naming it is written, so every write and every read-back
 *   compares one exact manifest body.
 * - A manifest that reads back as exactly that body is published, whenever its write settled, and the attempt
 *   completes. Nothing else confirms a publication: a write that answered in time and a read-back that matches are the
 *   same evidence, and an answer that never came is no evidence at all.
 * - A store write cannot be withdrawn once sent, so a staging that reads as unpublished proves nothing about a write
 *   still on its way. Inside `publishMs` an unconfirmed publication is written again and read again; past it the
 *   attempt rests `unconfirmed` — no failure is claimed, no success is assumed, and no new attempt is held back.
 *   `reconcileUnconfirmed` settles such an attempt to `complete` once its exact manifest reads back.
 * - A staging that reads back as a different completed manifest belongs to no write of this attempt, and ends
 *   `staging_changed`.
 */
async function completeStaging(
  state: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits,
): Promise<ContinuationReport> {
  state = operation(checkpoint, state, ports, 'manifest');
  const objects = checkpoint.objects(state.id);
  const unstaged = objects.filter(object => object.omission === undefined && (object.stagedSha256 === null || object.stagedBytes === null));
  if (unstaged.length > 0) return failAttempt(state, checkpoint, ports, 'staging_incomplete', { unstaged: unstaged.length });
  if (state.databaseSha256 === null || state.databaseBytes === null) {
    return failAttempt(state, checkpoint, ports, 'staging_incomplete', { database: false });
  }
  const pending = (at: number, completedAt: number): ContinuationReport => {
    if (at - completedAt > limits.publishMs) return unconfirmed(state, checkpoint, at - completedAt);
    emit({ kind: 'recovery_publication_unconfirmed', attempt: state.id, elapsedMs: at - completedAt });
    return { attempt: state.id, stage: 'copy', progressed: false, nextInMs: 1_000, sourcePaused: false, error: 'provider_unavailable' };
  };

  const read = await readPublished(state, ports, limits);
  if (read.status === 'unreadable') {
    if (state.completedAt !== null) return pending(ports.now(), state.completedAt);
    throw new TransientProducerFailure({ cause: 'storage', status: null, transient: true });
  }
  const expected = expectedManifest(state, objects);
  if (expected === null) return failAttempt(state, checkpoint, ports, 'staging_incomplete', { admitted: false });
  // A staging holding no manifest at all is not the staging admission published.
  if (read.body === null) return failAttempt(state, checkpoint, ports, 'staging_incomplete', { published: false });

  let completedAt = state.completedAt;
  if (completedAt !== null) {
    if (read.body === expected(completedAt)) return completed(state, checkpoint, objects.length, state.databaseBytes);
    if (publishedStatus(read.body) === 'complete') return failAttempt(state, checkpoint, ports, 'staging_changed', { published: true });
    if (ports.now() - completedAt > limits.publishMs) return unconfirmed(state, checkpoint, ports.now() - completedAt);
  } else {
    if (publishedStatus(read.body) === 'complete') return failAttempt(state, checkpoint, ports, 'staging_changed', { published: true });
    const now = ports.now();
    if (state.copyStartedAt !== null && now - state.copyStartedAt > limits.copyMs) {
      return failAttempt(state, checkpoint, ports, 'copy_stalled', { elapsedMs: now - state.copyStartedAt, staged: objects.length });
    }
    completedAt = now;
    checkpoint.update(state.id, { completedAt });
  }

  const body = expected(completedAt);
  try {
    await within(
      (signal) => ports.writeStagingFile(state.prefix, STAGING_MANIFEST_FILE, body, signal),
      Math.min(limits.requestMs, limits.publishMs - (ports.now() - completedAt)), ports.now,
    );
  } catch {
    return pending(ports.now(), completedAt);
  }
  return completed(state, checkpoint, objects.length, state.databaseBytes);
}

/**
 * Settles an attempt resting `unconfirmed`: if its staging now reads back as exactly the manifest it wrote, that
 * publication landed and the attempt completes; any other reading leaves it as it rests. One bounded read, and never
 * a write: this confirms a publication and never makes one.
 */
export async function reconcileUnconfirmed(
  state: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, limits: ProducerLimits = PRODUCER_LIMITS,
  options?: { legacyReceipt: boolean },
): Promise<AttemptStage> {
  if (state.stage !== 'unconfirmed' || state.completedAt === null || state.databaseBytes === null) return state.stage;
  const objects = checkpoint.objects(state.id);
  if (objects.some(object => object.omission === undefined && (object.stagedSha256 === null || object.stagedBytes === null))) return state.stage;
  const expected = expectedManifest(state, objects, options);
  if (expected === null) return state.stage;
  const read = await readPublished(state, ports, limits);
  if (read.status === 'unreadable' || read.body !== expected(state.completedAt)) return state.stage;
  completed(state, checkpoint, objects.length, state.databaseBytes);
  return 'complete';
}

/** The staging's manifest as the store holds it now, read under the deadline owner. */
async function readPublished(
  state: AttemptState, ports: ProducerPorts, limits: ProducerLimits,
): Promise<{ status: 'read'; body: string | null } | { status: 'unreadable' }> {
  try {
    const body = await within((signal) => ports.readStagingFile(state.prefix, STAGING_MANIFEST_FILE, signal), limits.requestMs, ports.now);
    return { status: 'read', body };
  } catch {
    return { status: 'unreadable' };
  }
}

/**
 * The exact manifest body this attempt publishes for a given completion time, built only from what the checkpoint
 * owner holds: the admission it recorded, the export fingerprint and the staged objects it verified. What a staging
 * holds is compared with this, and never contributes to it. Null where the checkpoint holds no admission.
 */
function expectedManifest(state: AttemptState, objects: readonly AttemptObject[], options?: { legacyReceipt: boolean }): ((completedAt: number) => string) | null {
  const admission = state.admission ?? null;
  if (admission === null || state.databaseSha256 === null || state.databaseBytes === null) return null;
  const database = { sha256: state.databaseSha256, bytes: state.databaseBytes };
  return (completedAt) => JSON.stringify(completeStagingManifest({
    admitted: admission,
    completedAt,
    database,
    bookmark: state.bookmark,
    objects: objects.flatMap(object => object.omission === undefined
      ? [{ key: object.key, bytes: object.stagedBytes!, sha256: object.stagedSha256! }] : []),
    uncopiedObjects: options?.legacyReceipt ? undefined : objects.flatMap(object => object.omission === undefined ? [] : [{ key: object.key, reason: object.omission }])
      .sort((left, right) => left.key < right.key ? -1 : 1),
  }), null, 2);
}

/** Rests the attempt `unconfirmed`: terminal for the continuation, claiming neither publication nor failure. */
function unconfirmed(state: AttemptState, checkpoint: AttemptCheckpoint, elapsedMs: number): ContinuationReport {
  checkpoint.update(state.id, { stage: 'unconfirmed', error: null });
  emit({ kind: 'recovery_publication_unconfirmed', attempt: state.id, elapsedMs, resting: true });
  return { attempt: state.id, stage: 'unconfirmed', progressed: true, nextInMs: null, sourcePaused: false };
}

/** The status a staging manifest's body declares, where it declares one. */
function publishedStatus(body: string | null): string | null {
  if (body === null) return null;
  try {
    const held = JSON.parse(body) as { status?: unknown };
    return typeof held.status === 'string' ? held.status : null;
  } catch { return null; }
}

function completed(state: AttemptState, checkpoint: AttemptCheckpoint, objects: number, bytes: number): ContinuationReport {
  checkpoint.update(state.id, { stage: 'complete', error: null, inFlight: null });
  emit({ kind: 'recovery_staging_completed', attempt: state.id, objects, bytes });
  return { attempt: state.id, stage: 'complete', progressed: true, nextInMs: null, sourcePaused: false };
}

/** A reading of the export text from its start, for an attempt that begins its download again. */
export const freshScan = (): ScanProgress => ({ defined: {}, scan: newStatementScan(), scanBytes: '' });

const fromHex = (hex: string): Uint8Array =>
  new Uint8Array((hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));

const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** Splits bytes at the last complete character, so a character divided between parts is decoded once and whole. */
function splitCharacters(bytes: Uint8Array): { text: string; tail: Uint8Array } {
  let cut = bytes.length;
  for (let back = 1; back <= 4 && back <= bytes.length; back += 1) {
    const byte = bytes[bytes.length - back]!;
    if (byte < 0x80) break;
    if (byte >= 0xc0) {
      const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      if (needed > back) cut = bytes.length - back;
      break;
    }
  }
  return { text: new TextDecoder().decode(bytes.subarray(0, cut)), tail: bytes.subarray(cut) };
}

/**
 * Reads the table definitions one staged part carries, through the same statement splitter an import reads an export
 * with: a `CREATE TABLE` inside a row value stays inside that value, and a definition split across parts is read
 * once it is whole.
 */
function readDefinitions(
  attempt: AttemptState, bytes: Uint8Array, last: boolean,
): ScanProgress {
  const held = fromHex(attempt.scanBytes);
  const whole = new Uint8Array(held.byteLength + bytes.byteLength);
  whole.set(held);
  whole.set(bytes, held.byteLength);
  const { text, tail } = splitCharacters(whole);
  const defined = { ...attempt.defined };
  const scan = { ...attempt.scan };
  const take = (statement: string): void => {
    const table = tableDefinition(statement);
    if (table !== null) defined[table.name] = table.definition;
  };
  feedStatements(scan, text, 'definitions', take);
  if (last) endStatements(scan, 'definitions', take);
  return { defined, scan, scanBytes: toHex(tail) };
}

/** The captured definitions an export must carry, in the same comparable form the export text is read into. */
export function capturedDefinitions(schema: readonly { storage: string | null; sql: string }[]): TableDefinitions {
  const captured: TableDefinitions = {};
  for (const object of schema) {
    if (object.storage !== 'table') continue;
    const table = tableDefinition(object.sql);
    if (table !== null) captured[table.name] = table.definition;
  }
  return captured;
}

/**
 * Whether the export defines every captured table exactly as the capture holds it. Counts alone answer, so a table
 * name never travels into a status or a log.
 */
export function definitionsDisagree(
  captured: TableDefinitions, defined: TableDefinitions,
): { captured: number; defined: number; missing: number; extra: number; changed: number } | null {
  const names = Object.keys(captured);
  const missing = names.filter((name) => defined[name] === undefined).length;
  const changed = names.filter((name) => defined[name] !== undefined && defined[name] !== captured[name]).length;
  // `sqlite_sequence` holds the high-water marks of AUTOINCREMENT tables and carries no definition of its own.
  const extra = Object.keys(defined).filter((name) => captured[name] === undefined && name !== 'sqlite_sequence').length;
  if (missing === 0 && changed === 0 && extra === 0) return null;
  return { captured: names.length, defined: Object.keys(defined).length, missing, extra, changed };
}

/** Holds an already-stored export to the digests recorded as each part streamed, a part at a time. */
async function reconcileStored(
  attempt: AttemptState, checkpoint: AttemptCheckpoint, ports: ProducerPorts, signal: AbortSignal,
): Promise<{ ok: boolean; pending: boolean; facts?: Record<string, number | boolean> }> {
  const parts = checkpoint.parts(attempt.id);
  if (parts.length === 0) return { ok: false, pending: false, facts: { parts: 0 } };
  const recorded = parts.reduce((sum, part) => sum + part.bytes, 0);
  if (recorded !== attempt.sqlBytes) return { ok: false, pending: false, facts: { recorded, expected: attempt.sqlBytes ?? 0 } };
  let index = 0;
  let at = 0;
  while (index < parts.length && at + parts[index]!.bytes <= attempt.reconcileOffset) { at += parts[index]!.bytes; index += 1; }
  if (index < parts.length) {
    const part = parts[index]!;
    const stored = await ports.readStoredRange(attempt.prefix, at, part.bytes, signal);
    if (stored === null) return { ok: false, pending: false, facts: { absent: true, at } };
    if ('lengthMismatch' in stored) return { ok: false, pending: false, facts: { part: part.part, length: false } };
    if (stored.sha256 !== part.sha256) return { ok: false, pending: false, facts: { part: part.part, digest: false } };
    at += part.bytes;
    checkpoint.update(attempt.id, { reconcileOffset: at, attempts: 0, error: null, inFlight: null });
    return { ok: false, pending: true };
  }
  const size = await ports.storedSize(attempt.prefix);
  if (size !== attempt.sqlBytes) return { ok: false, pending: false, facts: { staged: size ?? 0, expected: attempt.sqlBytes ?? 0 } };
  return { ok: true, pending: false };
}

/** What one attempt's staging is opened from: where it goes, what produced it, and the schema it captured. */
interface AttemptPublication {
  prefix: string;
  target: string;
  locator: string;
  startedAt: number;
  schema: { sha256: string; bytes: number };
  schemaText: string;
  configuration: Record<string, unknown>;
  credentialsRequired: readonly string[];
}

/**
 * Stages the capture, then publishes it through `record`. The caller owns preparation and cleanup; a continuation
 * may advance the attempt only after its schema and manifest are both staged.
 */
export async function publishAttempt(
  ports: ProducerPorts, input: AttemptPublication, record: (admission: AdmittedManifest) => void,
): Promise<void> {
  const opened = openStagingManifest({ ...input, bookmark: null });
  await ports.writeStagingFile(input.prefix, STAGING_SCHEMA_FILE, input.schemaText);
  await ports.writeStagingFile(input.prefix, STAGING_MANIFEST_FILE, JSON.stringify(opened, null, 2));
  // The owner records exactly the admission it just published, the one anchor a completed manifest is built from.
  record({
    source: opened.source, startedAt: opened.startedAt, schema: opened.schema,
    configuration: opened.configuration, credentialsRequired: opened.credentialsRequired,
  });
}

/** The manifest an open staging carries: enough to describe what is staged, and never a completed artifact. */
export function openStagingManifest(input: {
  target: string; locator: string; startedAt: number; schema: { sha256: string; bytes: number }; configuration: Record<string, unknown>;
  credentialsRequired: readonly string[]; bookmark: string | null;
}): RecoveryStagingManifest {
  return {
    format: STAGING_FORMAT,
    source: { target: input.target, locator: input.locator },
    status: 'open',
    startedAt: new Date(input.startedAt).toISOString(),
    schema: input.schema,
    ...(input.bookmark === null ? {} : { exportBookmark: input.bookmark }),
    configuration: input.configuration,
    credentialsRequired: [...input.credentialsRequired],
    objects: [],
  };
}

/**
 * What a producer produces. The hosted producer stages a capture in its object store; a native Deployment's
 * producer writes the verified artifact directly.
 */
type RecoveryForm = 'staging' | 'artifact';

/** What an owner may see of an attempt: its progress, never a credential and never a claim of recoverability. */
export interface RecoveryProducerStatus {
  attempt: number | null;
  stage: AttemptStage | 'idle';
  /**
   * What this Deployment's producer produces, which decides what a complete attempt may be called.
   *
   * A `staging` is a capture an operator must still materialize and verify; an `artifact` is already the verified
   * form a restore consumes. Nothing may describe one in the other's words.
   */
  form: RecoveryForm;
  /** The instant of this attempt's admission, which a schedule reads its cadence from. Null where there is none. */
  startedAt: number | null;
  /** A staging, complete or not, is not a recoverable artifact until an operator materializes and verifies it. */
  recoverable: false;
  staged: {
    prefix: string; sqlBytes: number | null; downloadedBytes: number; parts: number;
    /** The objects the export's own rows registered, and how many of them have a verified staged copy. */
    objects: { registered: number; staged: number; omitted?: number };
  } | null;
  export: {
    /** An advancing attempt whose latest provider answer says its export runs. */
    running: boolean;
    polls: number; bookmark: boolean; reExports: number; waiting: ExportWait | null;
    /** The request instant of the export it waits on, which bounds the wait (`exportWaitBoundMs`); null when it waits on none. */
    waitingSince: number | null;
  } | null;
  inFlight?: ProducerOperation | null;
  error: ProducerRefusal | null;
  /** Transient failures counted after the latest part, reconcile, inventory or copy commit. */
  transientSpent: number;
  /** The schema capture this attempt staged, so a later read can tell whether the Deployment has moved on. */
  stagedSchema: { sha256: string; bytes: number } | null;
  /** Set once the Deployment's schema no longer matches that capture. */
  schemaDrifted?: boolean;
  /** Set on an admission that named a retired hold token: it admits nothing. */
  holdRetired?: true;
  /** Set once retention began releasing this attempt's staged payload: `staged` answers none from then on. */
  stagingPruned?: true;
  /** An export an attempt requested and never saw settle, and when an owner may have it forgotten (`forgettableAt`). */
  unsettledExport?: { attempt: number; forgettableAt: number };
}

/** Which staged payloads a Deployment keeps. The producer holds the attempts; the policy comes from the Deployment. */
export interface StagingPrunePolicy {
  /** Complete stagings to keep; the newest counts toward it. */
  keep: number;
  /** Hold tokens the Deployment still holds open, or could not read: their attempts are never touched. */
  protect: readonly string[];
}

/** What one retention pass is asked to do, and what it may spend doing it. */
export interface StagingPruneRequest extends StagingPrunePolicy {
  /** Files this pass may release. One wake releases no more than this, so no pass is unbounded. */
  budget: number;
}

/** What one retention pass did. `pending` is what it left for the next wake, whether begun or not yet begun. */
export interface StagingPruneReport {
  releasedFiles: number;
  releasedStagings: number;
  pending: number;
  /**
   * How a store refusal that ended the pass classifies, where one did. The attempt keeps its identity and its
   * cursor, and no provider or exception text travels with it.
   */
  refused: ErrorClass | null;
}

/**
 * What admission hands the producer: the tables to export, the schema captured before any export, and who started it.
 * The Deployment's recorded configuration and the credentials a recovery needs are the producer's own to record; no
 * caller supplies them.
 */
export interface RecoveryAdmission {
  /** The recovery hold this Deployment opened for the attempt, before any export ran; the attempt carries it for life. */
  holdToken: string;
  tables: readonly string[];
  schema: string;
  /** The definitions that schema holds, which the exported bytes are later held to. */
  captured: TableDefinitions;
  /** The member who admitted the attempt, recorded in the staging's configuration. */
  startedBy: string;
}

/** Whether the producer can record a complete configuration for a new attempt, and why not when it cannot. */
export type RecoveryAdmissionReadiness = { ready: true } | { ready: false; reason: string; code?: 'backup_export_credential_missing' };

/**
 * What a recovery hold's attempt says about it, read and decided in one step of the producer that owns attempts:
 * - `open`: an attempt carrying the hold is still advancing, and its objects may not be released yet;
 * - `closed`: the attempt carrying it rests in a stage that advances no further, so its snapshot and staged objects are
 *   whatever they will be;
 * - `retired`: no attempt carries it, and none ever will: the token is recorded as retired in the same step, and
 *   admission refuses a retired token.
 */
export type HoldSettlement =
  | { state: 'open'; attempt: number; stage: AttemptStage }
  | { state: 'closed'; attempt: number; stage: AttemptStage }
  | { state: 'retired' };

/** The settlement an attempt row carrying a hold decides, or `retired` where none carries it. */
export function settlementOf(attempt: { id: number; stage: AttemptStage } | null): HoldSettlement {
  if (attempt === null) return { state: 'retired' };
  return (ADVANCING_STAGES as readonly string[]).includes(attempt.stage)
    ? { state: 'open', attempt: attempt.id, stage: attempt.stage }
    : { state: 'closed', attempt: attempt.id, stage: attempt.stage };
}

/** What forgetting an unsettled export did: which it forgot, or that none is recorded, or which attempt refused it. */
export type ForgetUnsettledOutcome =
  | { forgotten: { attempt: number; requestedAt: number } | null }
  | { refused: 'not_admin' }
  | { refused: 'attempt_advancing'; attempt: number }
  | { refused: 'export_recent'; attempt: number; forgettableAt: number };

/**
 * When an export an attempt requested and never saw settle may be forgotten: once the provider has said nothing of it
 * for `exportStaleMs`. Before then it may still run, and a new export beside it would be a second.
 */
export const forgettableAt = (unsettled: Pick<UnsettledExport, 'requestedAt' | 'answeredAt'>, limits: Pick<ProducerLimits, 'exportStaleMs'>): number =>
  (unsettled.answeredAt ?? unsettled.requestedAt) + limits.exportStaleMs;

export interface RecoveryProducerPort {
  /** Whether a new attempt may be admitted. Status, hold settlement and an attempt already admitted do not depend on it. */
  admission: RecoveryAdmissionReadiness;
  admit(admission: RecoveryAdmission): Promise<RecoveryProducerStatus>;
  /** Decide a hold against the attempts, retiring a token no attempt carries; see `HoldSettlement`. */
  settleHold(token: string): Promise<HoldSettlement>;
  status(): Promise<RecoveryProducerStatus>;
  /** Stop scheduled hosted backup work when automatic backups are off. The producer owns terminalization and cleanup. */
  stopAttempt?(): Promise<void>;
  /** Record that the Deployment's schema drifted from the staged capture, failing the attempt. */
  noteSchemaDrift(attempt: number): Promise<RecoveryProducerStatus>;
  /** How many staged payloads this policy lets go of and retention has not finished releasing. */
  pendingStagingPrunes(policy: StagingPrunePolicy): Promise<number>;
  /** Release the staged payloads the policy lets go of, bounded by the request's budget. */
  pruneStagings(request: StagingPruneRequest): Promise<StagingPruneReport>;
  /**
   * Forget the export an earlier attempt requested and never saw settle, which an owner answers for: every later
   * attempt waits on it, and fails `export_unsettled` once the wait bound passes, for as long as it stays recorded.
   * Refused while an attempt advances, which may be following that export. Absent on a producer that records none.
   */
  forgetUnsettledExport?(commandId: string): Promise<ForgetUnsettledOutcome>;
  /**
   * Make progress on the attempt already in flight, for a producer that has to be asked.
   *
   * A producer whose work runs outside this process needs a caller to notice that it stopped; one driven by its
   * own clock's continuations implements none of this.
   */
  resumeAttempt?(): Promise<void>;
}

/** Where an attempt's staged export lives. */
export const stagedSqlKey = (prefix: string): string => stagingPath(prefix, STAGING_SQL_FILE);
