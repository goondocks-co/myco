import { backupPruneStatus } from '../db/meta/backup-prune.js';
import { listBackupPage } from '../db/storage/backup-list.js';
import { restoreDocuments } from '../ingest/document-restore.js';
import type { ServerEnv } from './adapters.js';
import { pruneBackups } from './backup-retention.js';
import { assertBackupSize, backupArtifact, createBackup, invocationSpent, previewRestore, setBackupPinned, verifyBackup } from './backup.js';
import { CONTENT_WALL_MS, measuredContentEnv } from './content-budget.js';
import { restoreAdmission } from './restore-authorization.js';
import { acceptRestore, acceptUploadedRestore, advanceRestore, latestRestore, restoreJobProgress, stopRestore, type RestoreJobProgress } from './restore-job.js';
import type { ServerAdministrator } from './server-administration.js';
import { WAKE_JOB_BLOB_LIMIT, WAKE_JOB_STATEMENT_LIMIT } from './tick.js';

/** What an owner threw before it answered, for its caller to word or throw on. */
export interface Thrown { error: unknown }
const attempted = <T>(work: () => Promise<T>): Promise<{ done: T } | Thrown> =>
  Promise.resolve().then(work).then(done => ({ done }), (error: unknown) => ({ error }));

/** What a restore request may spend: the same allowance the tick gives one wake's jobs. */
const requestAllowance = (env: ServerEnv): ServerEnv =>
  measuredContentEnv(env, { statements: WAKE_JOB_STATEMENT_LIMIT, blobCalls: WAKE_JOB_BLOB_LIMIT, wallMs: CONTENT_WALL_MS }).env;

/**
 * Walks an accepted restore for one bounded pass and answers how it then stands. One still running is carried on by the
 * tick. The walk reads who asked from the job and checks their authority at every write, whoever's request this is.
 */
async function walked({ env, now }: ServerAdministrator, accepted: RestoreJobProgress): Promise<RestoreJobProgress> {
  const measured = requestAllowance(env);
  try { await advanceRestore(measured, now, undefined, restoreDocuments(measured)); }
  catch (error) { if (!invocationSpent(error)) throw error; }
  const job = (await restoreJobProgress(env, accepted.id)) ?? accepted;
  if (job.state === 'running') await env.wake?.().catch(() => undefined);
  return job;
}

/** Walks what `accept` recorded. Only a refusal to accept is answered: an error on the walk is the request's own. */
async function restored(administrator: ServerAdministrator, accept: () => Promise<RestoreJobProgress | null>): Promise<{ done: RestoreJobProgress | null } | Thrown> {
  const accepted = await attempted(accept);
  if ('error' in accepted) return accepted;
  return { done: accepted.done === null ? null : await walked(administrator, accepted.done) };
}

/** What an administrator asks of this Deployment's backups and restores. Each hands off to the owner its jobs use. */
export const backupAdministration = {
  /** Creates one backup, then prunes by the retention leaves. */
  createBackup: ({ env, memberId, now }: ServerAdministrator) => attempted(async () => {
    const backup = await createBackup(env.db, env.blobs, { producer: memberId, now });
    return { backup, retention: await pruneBackups(env.db, now) };
  }),

  async backups({ env }: ServerAdministrator, page: { cursor?: string; limit?: number }) {
    return { ...await listBackupPage(env.db, page), retention: await backupPruneStatus(env.db), restore: await latestRestore(env) };
  },

  verifyBackup: ({ env, now }: ServerAdministrator, backupId: string) => attempted(() => verifyBackup(env.db, env.blobs, backupId, now)),

  /** What a restore would touch, and whether this administrator may apply its rows. */
  previewRestore: ({ env, memberId, now }: ServerAdministrator, backupId: string) => attempted(async () => {
    const preview = await previewRestore(env.db, env.blobs, backupId, restoreDocuments(env), now);
    if (preview === null) return null;
    const { tableKeys, ...touched } = preview;
    return { touched, admission: await restoreAdmission(env.db, { kind: 'member', memberId }, tableKeys) };
  }),

  restoreBackup(administrator: ServerAdministrator, { backupId, allowForeignLineage }: { backupId: string; allowForeignLineage: boolean }) {
    const { env, memberId, now } = administrator;
    return restored(administrator, () => acceptRestore(env, backupId, { allowForeignLineage, memberId, now, documents: restoreDocuments(env) }));
  },

  /** The same for an artifact the request carries. Its bytes are kept for the job alone. */
  restoreUpload(administrator: ServerAdministrator, { artifact, allowForeignLineage }: { artifact: string; allowForeignLineage: boolean }) {
    const { env, memberId, now } = administrator;
    return restored(administrator, async () => {
      assertBackupSize(artifact);
      return acceptUploadedRestore(env, artifact, { allowForeignLineage, memberId, now, documents: restoreDocuments(env) });
    });
  },

  /** Carries the running restore one pass further, with the document side the tick does not have. */
  async continueRestore(administrator: ServerAdministrator, restoreId: string): Promise<{ job: RestoreJobProgress } | { ended: RestoreJobProgress } | null> {
    const job = await restoreJobProgress(administrator.env, restoreId);
    if (job === null) return null;
    return job.state === 'running' ? { job: await walked(administrator, job) } : { ended: job };
  },

  stopRestore: async ({ env, now }: ServerAdministrator, restoreId: string) => ({ restoreId, answer: await stopRestore(env, restoreId, now) }),
  restoreProgress: ({ env }: ServerAdministrator, restoreId: string) => restoreJobProgress(env, restoreId),

  /** The artifact's own bytes and the name it is stored by, and nothing else of the store they came from. */
  backupArtifact: ({ env }: ServerAdministrator, backupId: string) => attempted(async () => {
    const artifact = await backupArtifact(env.db, env.blobs, backupId);
    return artifact === null ? null : { text: artifact.text, name: artifact.row.key.split('/').pop() };
  }),

  pinBackup: async ({ env }: ServerAdministrator, { backupId, pinned }: { backupId: string; pinned: boolean }) =>
    await setBackupPinned(env.db, backupId, pinned) ? { pinned } : null,
};
