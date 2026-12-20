/**
 * The backup surface: create, list, preview, restore, pin. Owner routes on the
 * dashboard session; every behavior lives in `core/backup.ts` — these handlers
 * decide only how a request is asked for and answered. The artifact carries
 * relational rows alone; object-store bytes and the operator-entered
 * configuration tables stay outside it, and the UI says so.
 */
import { administerBackups } from '../auth/operation-handler.js';
import type { Thrown } from '../core/backup-administration.js';
import { BackupFormatRetiredError, BackupIntegrityError, BackupTooLargeError, type BackupIndexRow, type previewRestore } from '../core/backup.js';
import { DocumentRecordKindUnknownError } from '../core/document-errors.js';
import { RelationalSnapshotAdmissionError as BackupAdmissionError } from '../core/relational-snapshot.js';
import { restoreFailure, RestoreBackupGoneError, RestoreRunningError, type RestoreFailure, type RestoreJobProgress } from '../core/restore-job.js';
import { PublicationRestoreBuilding } from '../db/documents/readiness.js';
import type { BackupPruneOutcome, BackupPruneStatus } from '../db/meta/backup-prune.js';
import { BACKUP_LIST_MAX, decodeBackupCursor, type ListedBackup } from '../db/storage/backup-list.js';
import { badRequest, notFound, ok } from './scope.js';

/** The dashboard's restore preview, with this caller's permission to apply it. */
export type RestorePreviewAnswer = Omit<NonNullable<Awaited<ReturnType<typeof previewRestore>>>, 'tableKeys'> & {
  restore: { allowed: boolean; reason: string | null };
};

export interface CreateBackupAnswer {
  backup: BackupIndexRow;
  retention: BackupPruneOutcome;
}

export interface BackupsAnswer {
  backups: ListedBackup[];
  cursor: string | null;
  retention: BackupPruneStatus | null;
  /** The latest restore this Deployment accepted, running or ended. */
  restore: RestoreJobProgress | null;
}

type Path = { params: Record<string, string> };
const backupIn = ({ params }: Path): string => params.backupId!;
const restoreIn = ({ params }: Path): string => params.restoreId!;

/** Words what an owner answered, or the refusal it threw. An error no refusal names is the request's own. */
const worded = <T>(refuse: (error: unknown) => Response | null, present: (done: T) => Response) => (result: { done: T } | Thrown): Response => {
  if ('done' in result) return present(result.done);
  const refusal = refuse(result.error);
  if (refusal === null) throw result.error;
  return refusal;
};

/** The answer for a stored artifact the read path refused: bytes that differ from the evidence its row recorded, or a recorded size past the artifact bound. Neither carries artifact content. */
const storedArtifactRefusal = (err: unknown): Response | null => {
  if (err instanceof BackupIntegrityError) return Response.json({ error: 'artifact_integrity', message: err.message }, { status: 409 });
  if (err instanceof BackupTooLargeError) return badRequest(err.message);
  return null;
};

/** Create one backup, then prune per the retention leaves — fail-closed, in `core/backup.ts`. */
export const handleCreateBackup = administerBackups('createBackup', () => undefined, worded(err =>
  err instanceof BackupTooLargeError || err instanceof BackupAdmissionError ? Response.json({ error: 'export_too_large', message: err.message }, { status: 400 }) : null, created => ok(created satisfies CreateBackupAnswer)));

/** One page of the backup index, newest first, each row with the verification last recorded for it, beside the latest restore this Deployment accepted. */
export const handleListBackups = administerBackups('backups', ({ searchParams }) => {
  const cursor = searchParams.get('cursor') ?? undefined;
  if (cursor !== undefined && decodeBackupCursor(cursor) === null) return badRequest('cursor is not one this server issued; omit it to read the newest page');
  const limitText = searchParams.get('limit');
  const limit = limitText === null ? undefined : Number(limitText);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BACKUP_LIST_MAX)) return badRequest(`limit must be a whole number from 1 to ${BACKUP_LIST_MAX}`);
  return { ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }) };
}, page => ok(page satisfies BackupsAnswer));

/** Reads one artifact, compares it with what its row recorded, and records and answers the verification. */
export const handleVerifyBackup = administerBackups('verifyBackup', backupIn,
  worded(storedArtifactRefusal, verification => verification === null ? notFound() : ok({ verification })));

/** A backup in the format before session documents: nothing was restored, and the answer names the release that restores it. */
const formatRetired = (err: BackupFormatRetiredError): Response =>
  Response.json({ error: err.code, message: err.message, retiredRows: err.counts, restoresOn: err.restoresOn }, { status: 409 });

const CANNOT_RESTORE = {
  not_owner: 'Only the owner can restore a backup that includes members or access authority.',
  owner_pending: 'An owner must be recorded before restoring a backup that includes members or access authority.',
  not_admin: 'An administrator can restore this backup.',
} as const;

/** What a restore would touch, the authority a foreign-lineage restore lands without, and whether this member may apply its rows. */
export const handleRestorePreview = administerBackups('previewRestore', backupIn, worded(err => storedArtifactRefusal(err) ?? refusedAcceptance(err), preview => {
  if (preview === null) return notFound();
  const { touched, admission } = preview;
  return ok({ ...touched, restore: { allowed: admission.allowed, reason: admission.allowed ? null : CANNOT_RESTORE[admission.code] } } satisfies RestorePreviewAnswer);
}));

/** What a restore request answers: the outcome once complete, or the job still running with its progress. */
export type RestoreAnswer =
  | ({ applied: true; job: RestoreJobProgress } & RestoreJobProgress['outcome'])
  | { applied: false; job: RestoreJobProgress };

/** A refusal met before any job was recorded, answered with its named code as the routes always have. */
function refusedRestore(failure: RestoreFailure): Response {
  switch (failure.code) {
    case 'not_owner': case 'not_admin': return Response.json({ error: failure.code }, { status: 403 });
    case 'owner_pending': return Response.json({ error: failure.code }, { status: 409 });
    case DocumentRecordKindUnknownError.code:
    case 'foreign_lineage': case 'newer_schema': case 'objects_missing': case 'artifact_integrity': case 'backup_unavailable':
    case 'membership_server_unplaced': case 'membership_export_unplaced':
      return Response.json({ error: failure.code, message: failure.message }, { status: 409 });
    case 'restore_refused': case 'artifact_unreadable': return badRequest(failure.message);
    default: return Response.json({ error: failure.code }, { status: 409 });
  }
}

/** A restore that ended failed: its named code, its words, and the job with the rows it restored before it stopped. */
const failedRestore = (job: RestoreJobProgress): Response =>
  Response.json({ error: job.failure?.code ?? 'restore_failed', message: job.failure?.message ?? '', job }, { status: 409 });

/** The refusals that come before a job exists, by the same codes a stopped job carries. */
function refusedAcceptance(err: unknown): Response | null {
  if (err instanceof RestoreRunningError) return Response.json({ error: 'restore_running', message: err.message, restoreId: err.runningId }, { status: 409 });
  if (err instanceof RestoreBackupGoneError) return Response.json({ error: 'backup_unavailable', message: err.message }, { status: 409 });
  if (err instanceof PublicationRestoreBuilding) return Response.json({ complete: false, error: err.code, retryable: err.retryable, message: err.message }, { status: 409 });
  if (err instanceof BackupFormatRetiredError) return formatRetired(err);
  const failure = restoreFailure(err);
  return failure === null ? null : refusedRestore(failure);
}

/** Answers a restore as it then stands, or that there was nothing to restore: complete with what each table took, stopped with its refusal, or still running (202) with its progress. */
function restoreAnswer(job: RestoreJobProgress | null): Response {
  if (job === null) return notFound();
  if (job.state === 'complete') return ok({ applied: true, job, ...job.outcome } satisfies RestoreAnswer);
  if (job.state === 'failed') return failedRestore(job);
  return Response.json({ applied: false, job } satisfies RestoreAnswer, { status: 202 });
}

/** Accept a restore of one backup. A foreign-lineage artifact is refused unless the body deliberately adopts it. */
export const handleRestoreBackup = administerBackups('restoreBackup', ({ params, form, fields }) =>
  form === 'object' ? { backupId: backupIn({ params }), allowForeignLineage: fields.allowForeignLineage === true } : badRequest('body must be a JSON object'),
worded(err => refusedAcceptance(err) ?? storedArtifactRefusal(err), restoreAnswer));

/**
 * Carries the running restore one bounded pass further from an owner's request, with the document side the tick does
 * not have: what a restore waiting at session documents needs. Answers as the request that accepted it does.
 */
export const handleContinueRestore = administerBackups('continueRestore', restoreIn, result => {
  if (result === null) return notFound();
  if ('job' in result) return restoreAnswer(result.job);
  const { ended: job } = result;
  return Response.json({ error: 'restore_ended', message: `this import is ${job.state}; there is nothing to continue. Read it with GET /api/backups/restores/${job.id}, or start another import`, job }, { status: 409 });
});

/**
 * Stops a running restore: it ends failed with `stopped`, keeping every row it restored, and its backup is free for
 * retention again. Each refusal names the call to make next.
 */
export const handleStopRestore = administerBackups('stopRestore', restoreIn, ({ restoreId, answer }) => {
  if ('stopped' in answer) return ok({ job: answer.stopped });
  if (answer.refused === 'absent') return notFound();
  if (answer.refused === 'ended') return Response.json({ error: 'restore_ended', message: `this import is already ${answer.job.state}; there is nothing to stop. Read it with GET /api/backups/restores/${answer.job.id}`, job: answer.job }, { status: 409 });
  return Response.json({ error: 'restore_moved', message: `a pass moved this import while it was being stopped; read it with GET /api/backups/restores/${restoreId} and stop it again if it is still running` }, { status: 409 });
});

/** One restore's progress and outcome, while it runs and after it ends. */
export const handleRestoreProgress = administerBackups('restoreProgress', restoreIn, job => job === null ? notFound() : ok({ job }));

/** The artifact itself, for an operator taking a copy off the Deployment. */
export const handleBackupArtifact = administerBackups('backupArtifact', backupIn, worded(storedArtifactRefusal, artifact => artifact === null ? notFound()
  : new Response(artifact.text, { headers: { 'content-type': 'application/jsonl', 'content-disposition': `attachment; filename="${artifact.name}"` } })));

/**
 * Restore an artifact carried in the request itself — the way a backup taken on one Deployment lands on another. Its
 * restore runs as a job exactly as a stored backup's does; the bytes are kept for the job alone, never listed as one of
 * this Deployment's backups, and released when the job ends.
 */
export const handleRestoreUpload = administerBackups('restoreUpload', ({ fields: { artifact, allowForeignLineage } }) =>
  typeof artifact === 'string' && artifact.length > 0 ? { artifact, allowForeignLineage: allowForeignLineage === true } : badRequest('body must carry the artifact text'),
worded(err => err instanceof BackupTooLargeError ? badRequest('the export is larger than an import accepts') : refusedAcceptance(err), restoreAnswer));

/** Pin or unpin one backup; a pinned backup is exempt from retention. */
export const handlePinBackup = administerBackups('pinBackup', ({ params, fields: { pinned } }) =>
  typeof pinned === 'boolean' ? { backupId: backupIn({ params }), pinned } : badRequest('body must carry pinned: true or false'),
pinned => pinned === null ? notFound() : ok(pinned));
