/**
 * One user at a time for a login file its agent renews in place.
 *
 * Two processes that renew one login at once can end it for both, so every start of an agent on such a login (a job, a
 * test, a listing of models, a sign-in) holds that file's lock from before the start until the agent is gone. The locks
 * live in one folder for the whole machine, so a second runner service takes turns with this one. The kernel releases a
 * lock when its holder ends, however it ends, so a crashed holder never blocks the next. The person's own use of the
 * agent takes no turn.
 */
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { LifecycleLock } from '../utils/lifecycle-lock.js';
import { sleep } from '../utils/sleep.js';

/** The folder of these locks inside the machine's worker locks, apart from the locks that name a serving worker. */
export const SIGN_IN_TURNS_DIRNAME = 'sign-ins';
/** How often a waiting start looks again. */
const TURN_POLL_MS = 100;

/** Wait for the turn on `loginFile`; answers its release, or null where `signal` aborts first. */
export type TakeTurn = (loginFile: string, signal: AbortSignal, onWait?: () => void) => Promise<(() => void) | null>;

/** The file as the filesystem holds it, by its folder: the login itself may not exist yet, and is replaced when renewed. */
function physical(loginFile: string): string {
  try { return join(nodeFs.realpathSync(dirname(loginFile)), basename(loginFile)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return loginFile;
    throw error;
  }
}

export function signInTurns(lockDir: string): TakeTurn {
  return async (loginFile, signal, onWait) => {
    nodeFs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockPath = join(lockDir, `${crypto.createHash('sha256').update(physical(loginFile)).digest('hex')}.lock`);
    for (let waited = false; !signal.aborted; waited = true) {
      const attempt = LifecycleLock.acquire(lockPath, { command: 'myco runner sign-in' });
      if (attempt.acquired) return () => attempt.lock.release();
      if (!waited) onWait?.();
      await sleep(TURN_POLL_MS);
    }
    return null;
  };
}
