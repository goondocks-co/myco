/** The errors Windows answers for a file another process briefly holds open (a scanner, the indexer, a rename under way). */
const WINDOWS_BUSY: readonly string[] = ['EPERM', 'EACCES', 'EBUSY'];
const BUSY_WAIT_MS = 10;
/** How many times a refused rename is tried again, waiting a little longer each time (about 0.4 s in all). */
export const RENAME_RETRIES = 8;

export interface BusyDeps { platform?: NodeJS.Platform; wait?: (ms: number) => void }

/** Do what Windows refuses while something else has the file open for a moment, trying again before the refusal stands. */
export function pastBusy<T>(act: () => T, retries: number, deps: BusyDeps = {}): T {
  const wait = deps.wait ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  for (let attempt = 1; ; attempt += 1) {
    try { return act(); }
    catch (err) {
      const busy = (deps.platform ?? process.platform) === 'win32' && WINDOWS_BUSY.includes((err as NodeJS.ErrnoException).code ?? '');
      if (!busy || attempt > retries) throw err;
      wait(BUSY_WAIT_MS * attempt);
    }
  }
}
