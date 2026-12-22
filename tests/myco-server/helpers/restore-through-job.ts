import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { RestoreOptions } from '@myco-server-worker/core/backup.js';
import { acceptUploadedRestore, advanceRestore, restoreJobProgress, type ReadRestoreOutcome } from '@myco-server-worker/core/restore-job.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { restoreDocuments } from '@myco-server-worker/ingest/document-restore.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { memoryBlobStore, uuid, type MemoryBlobStore } from './fixtures.js';

/** A restore that ended failed, carrying its named code and words. */
export class RestoreJobFailed extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'RestoreJobFailed';
  }
}

const RESTORE_OWNER = 'mem_restore_owner';

/**
 * An artifact restored the way an owner's upload is: admitted, recorded as a job, and walked by passes with the
 * document side a request brings until the job ends. Answers the outcome, or throws the admission's refusal or the
 * failed job's code. The destination's owner asks; one is recorded first when the Deployment has none.
 * `accepted` runs between the job's acceptance and its first pass.
 */
export async function restoreThroughJob(db: RelationalStore, opts: Omit<RestoreOptions, 'authorization'> & { authorization?: unknown; rowsPerPass?: number; accepted?: () => Promise<unknown> }): Promise<ReadRestoreOutcome> {
  const blobs = opts.blobs ?? memoryBlobStore();
  const now = opts.now ?? Date.now();
  const owner = await db.prepare('SELECT member_id FROM deployment_ownership WHERE id = 1').first<{ member_id: string | null }>();
  let memberId = owner?.member_id ?? null;
  if (memberId === null) {
    await ensureMember(db, RESTORE_OWNER, now, 'admin');
    await db.prepare('UPDATE members SET github_id = ? WHERE id = ? AND github_id IS NULL').bind('restore-owner-github', RESTORE_OWNER).run();
    await bootstrapOwnership(db, RESTORE_OWNER, RESTORE_OWNER, '0', now);
    memberId = RESTORE_OWNER;
  }
  const env = { db, blobs };
  const documents = restoreDocuments(env);
  const accepted = await acceptUploadedRestore(env, opts.text, { allowForeignLineage: opts.allowForeignLineage === true, memberId, now, documents });
  await opts.accepted?.();
  for (let pass = 0; pass < 1_000 && (await restoreJobProgress(env, accepted.id))?.state === 'running'; pass++) await advanceRestore(env, now, opts.rowsPerPass, documents);
  const job = await restoreJobProgress(env, accepted.id);
  if (job?.state !== 'complete') throw new RestoreJobFailed(job?.failure?.code ?? 'restore_not_finished', job?.failure?.message ?? '');
  return job.outcome;
}

/** Registers each of the source's blob rows in `db` under its own fresh object generation, counted from `base`, holding the same bytes: a Deployment sharing those objects. */
export async function shareBlobs(db: RelationalStore, blobs: MemoryBlobStore, source: { rows: Record<string, unknown>[]; blobs: MemoryBlobStore }, base: number): Promise<void> {
  for (const [index, row] of source.rows.entries()) {
    const generation = uuid(base + index), columns = Object.keys(row);
    blobs.seed(blobObjectKey(String(row.project_id), String(row.key), generation), source.blobs.objects.get(blobObjectKey(String(row.project_id), String(row.key), row.generation as string | null))!);
    await db.prepare(`INSERT INTO blobs(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).bind(...columns.map(column => column === 'generation' ? generation : row[column])).run();
  }
}
