/**
 * Whether this server can write its stored files, told by the writes themselves.
 *
 * A write the store fails is counted at most once a minute under `STORED_FILES`, beside the failures of the server's own
 * jobs. A machine keeps the capture whose file was not stored and sends it again, so a lasting fault keeps being counted.
 * A wake that finds it on record drops it once every failure is ten minutes old and a small file can be stored then.
 * A server whose writes work records nothing and checks nothing.
 */
import type { BlobStore, ServerEnv } from './adapters.js';
import { recordSpacedFailure, type JobFailureRow } from '../db/maintenance/job-failures.js';
import { utf8 } from '../hash.js';
import { STORING_CHECK_KEY } from './recovery-objects.js';
import { classifyBlobStore, emit, failureTelemetry } from '../telemetry.js';

/** The name the failures of file writes are kept under; no job of this server has it. */
export const STORED_FILES = 'stored-files';
const COUNTED_APART_MS = 60_000;
/** How long after its last failure storing is tried again, and the longest gap between two failures of one trouble. */
const STORING_QUIET_MS = 10 * 60_000;
/** The same, told from the last failure counted: one left uncounted came up to `COUNTED_APART_MS` after it. */
const QUIET_SINCE_COUNTED_MS = STORING_QUIET_MS + COUNTED_APART_MS;
/** Failures counted before it needs someone: a write that failed once and then worked clears itself. */
export const STORED_FILES_NOTICED = 2;

const SYSTEM_CODE = /^E[A-Z0-9]{2,}$/;

/** The operating system's code where it gave one, else the error's class; never its own text. */
function reasonOf(error: unknown, platform: ServerEnv['platform']): string {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && SYSTEM_CODE.test(code) ? code : failureTelemetry(error, platform.classifyError).error_reason;
}

/** The body as given, taken once the store reads it, and whether its sender broke it off or sent another length than `size`. */
function observed(body: ReadableStream, size: number): { body: ReadableStream; broken: () => boolean } {
  let broken = false;
  let bytes = 0;
  let chunks: AsyncIterator<Uint8Array> | undefined;
  return {
    broken: () => broken,
    body: new ReadableStream({
      async pull(controller) {
        try {
          chunks ??= body[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>;
          const { done, value } = await chunks.next();
          if (done === true) { broken = bytes !== size; controller.close(); return; }
          bytes += value.byteLength;
          // Told before the store sees it: a store that takes the declared length alone fails on this chunk, never at an end.
          if (bytes > size) broken = true;
          controller.enqueue(value);
        } catch (error) { broken = true; controller.error(error); }
      },
      cancel: async () => { await chunks?.return?.(); },
    }, { highWaterMark: 0 }),
  };
}

/** `store`, counting each write it fails. A body its sender broke off, or whose bytes are not the declared ones, is not the store's failure. */
export function countFailedWrites(store: BlobStore, { db, platform }: Pick<ServerEnv, 'db' | 'platform'>, clock: () => number = Date.now): BlobStore {
  return {
    ...store,
    async put(key, value, options) {
      const sent = value === null || options?.size === undefined ? { body: value, broken: () => false } : observed(value, options.size);
      try {
        return await store.put(key, sent.body, options);
      } catch (error) {
        if (!sent.broken() && classifyBlobStore(error, platform.classifyBlobFailure) !== 'digest') {
          // A check is made only while the trouble is on record, so its failure is that trouble still, however long after.
          const spacing = { apartMs: COUNTED_APART_MS, joinsWithinMs: key === STORING_CHECK_KEY ? null : QUIET_SINCE_COUNTED_MS, noticed: STORED_FILES_NOTICED };
          try { await recordSpacedFailure(db, { job: STORED_FILES, reason: reasonOf(error, platform) }, clock(), spacing); }
          catch (unrecorded) { emit({ kind: 'job_failures_unrecorded', ...failureTelemetry(unrecorded, platform.classifyError) }); }
        }
        throw error;
      }
    },
  };
}

/**
 * Whether the trouble `held` counts is over: no failure can be younger than ten minutes and a small file can be stored now. The
 * store counts a check it fails like any other write, so the next one is as far away.
 */
export async function storingWorksAgain({ blobs }: Pick<ServerEnv, 'blobs'>, held: JobFailureRow, now: number): Promise<boolean> {
  if (now - held.latestAt < QUIET_SINCE_COUNTED_MS) return false;
  const bytes = utf8('Myco checks here that it can store files.');
  try { await blobs.put(STORING_CHECK_KEY, new Response(bytes).body, { size: bytes.byteLength }); } catch { return false; }
  // One that stays is written over by the next check.
  await blobs.delete(STORING_CHECK_KEY).catch(() => {});
  return true;
}
