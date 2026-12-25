/** Ending a process on Windows with everything it started. Windows has no process group to signal. */
import { spawn, type ChildProcess } from '@goondocks/myco-shared/child-process';

/**
 * What became of the processes a command left behind.
 *
 * `ended` and `absent` mean nothing of that tree is running. `failed` and `unknown` mean it may be, and neither
 * may be read as success or as the other.
 */
export type ProcessTreeEnd = 'ended' | 'absent' | 'failed' | 'unknown';

/** How long the platform's own tree-killer may take before its result is unknown. */
export const TREE_END_TIMEOUT_MS = 10_000;

/**
 * What a `taskkill /T /F` run says about the tree it was pointed at.
 *
 * Exit 0 ended it. Exit 1 is an access denial, which leaves it running. Exit 128 is "process not found" for the
 * pid given and says nothing about descendants that pid started, so it answers `unknown`. A run that could not
 * start, or that outran its own window, answers `unknown` too.
 */
export function processTreeEndOfTaskkill(outcome: { code?: number | null; error?: unknown; timedOut?: boolean }): ProcessTreeEnd {
  if (outcome.timedOut === true || outcome.error !== undefined) return 'unknown';
  if (outcome.code === 0) return 'ended';
  if (outcome.code === 128) return 'unknown';
  return 'failed';
}

/** End the process `pid` and its descendants with `taskkill /T /F`, waited for inside `TREE_END_TIMEOUT_MS`. */
export function endWindowsTree(pid: number): Promise<ProcessTreeEnd> {
  return new Promise<ProcessTreeEnd>((resolve) => {
    let killer: ChildProcess;
    try {
      killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: TREE_END_TIMEOUT_MS, killSignal: 'SIGKILL' });
    } catch (error) { resolve(processTreeEndOfTaskkill({ error })); return; }
    // A spawn failure arrives as an event, not as a throw, and an unhandled one would take the process down.
    killer.on('error', (error) => { resolve(processTreeEndOfTaskkill({ error })); });
    // Only the time limit ends it by a signal.
    killer.on('close', (code, signal) => { resolve(processTreeEndOfTaskkill({ code, timedOut: signal !== null })); });
  });
}
