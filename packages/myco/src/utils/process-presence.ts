import type { ProcessPresence } from '@goondocks/myco-shared/vocabulary';

/**
 * Whether a process this user started is still running under `pid`.
 *
 * Only the system's own "no such process" answers `absent`. A permission refusal answers `cannot_tell`: the id usually
 * belongs to another user's process by then, and a running process this user may not signal is refused the same way.
 */
export function presenceOf(pid: number): ProcessPresence {
  try {
    process.kill(pid, 0);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? 'absent' : 'cannot_tell';
  }
}
