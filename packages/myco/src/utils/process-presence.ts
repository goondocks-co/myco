import type { ProcessPresence } from '@goondocks/myco-shared/vocabulary';

/**
 * Whether a process this user started is still running under `pid`.
 *
 * A permission refusal means the id now belongs to a process of another user, so the one asked about is gone. Any other
 * refusal says nothing either way.
 */
export function presenceOf(pid: number): ProcessPresence {
  try {
    process.kill(pid, 0);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' || code === 'EPERM' ? 'absent' : 'cannot_tell';
  }
}
