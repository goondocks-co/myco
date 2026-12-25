import type { WorkerRetry } from '@myco/server/cloudflare-worker-update.js';
import { transientReadFailure } from './object-read.js';
import { CommandFailed } from './runner.js';

const READ_WINDOW_MS = 20_000;
const READ_ATTEMPTS = 3;
export const OPERATOR_AUTH_TIMEOUT_MS = 30_000;
const READ_WAIT_MS = 2_000;

interface PropagationRead<T> {
  retry?: WorkerRetry;
  /** How long to keep asking for something that is slower to appear than a read's usual window. */
  windowMs?: number;
  read: (timeoutMs: number) => Promise<T>;
  confirmed: (value: T) => boolean;
  retryError: (error: unknown) => boolean;
}

/** The first read has its full command deadline; the retry window bounds subsequent starts and waits. */
export async function readCloudflarePropagation<T>(options: PropagationRead<T>): Promise<T> {
  const now = options.retry?.now ?? Date.now;
  const sleep = options.retry?.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const windowMs = options.windowMs ?? READ_WINDOW_MS;
  const attempts = options.windowMs === undefined ? READ_ATTEMPTS : Math.ceil(windowMs / READ_WAIT_MS) + 1;
  let deadline: number | undefined;
  let negativeReads = 0;
  let observed: { value: T } | undefined;
  let failed: { error: unknown } | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (deadline !== undefined && now() >= deadline) break;
    try {
      const value = await options.read(OPERATOR_AUTH_TIMEOUT_MS);
      if (options.confirmed(value)) return value;
      observed = { value };
      negativeReads += 1;
    } catch (error) {
      if (!options.retryError(error)) throw error;
      failed = { error };
    }
    deadline ??= now() + windowMs;
    if (attempt + 1 < attempts) {
      const wait = Math.min(READ_WAIT_MS, Math.max(0, deadline - now()));
      if (wait > 0) await sleep(wait);
    }
  }
  if (failed !== undefined) throw failed.error;
  if (observed !== undefined && negativeReads === attempts) return observed.value;
  throw new Error('Cloudflare read could not be confirmed within its observation window');
}

const NAMED_CODE = /\bcode"?:\s*\d/;
/** A failed command that names no Cloudflare code brought no answer. A numbered refusal is an answer, unless its code or text says it may pass. */
const unanswered = (error: unknown): boolean => transientReadFailure(error)
  || (error instanceof CommandFailed && !NAMED_CODE.test(`${error.stdout}\n${error.stderr}`));

/**
 * Asks a read that got no answer again inside the retry window, then throws its own failure. Any answer ends it.
 * For reads alone: a write whose answer is lost is settled by reading, never by sending it again.
 */
export const readCloudflareAnswer = <T>(retry: WorkerRetry | undefined, read: () => Promise<T>): Promise<T> =>
  readCloudflarePropagation({ retry, read, confirmed: () => true, retryError: unanswered });
