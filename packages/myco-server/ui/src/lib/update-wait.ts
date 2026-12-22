/**
 * The one wait of a tab whose server says an update holds it. The first request told so starts it, every read told so
 * joins it (`fetchJson`), and one probe asks for all of them, at the pace the server names and only while the tab is in
 * view. Any other answer to the probe, a different fault included, ends the wait: each read then asks again and shows
 * what it is told.
 */

/** Asks the server once: how long to wait before asking again, or null once it says anything but that it is updating. */
export type UpdateProbe = () => Promise<number | null>;

/** The least wait between two probes, and the wait where the server names none. */
const LEAST_MS = 1_000;
export const PROBE_MS = 15_000;

let wait: Promise<void> | null = null;
const watchers = new Set<() => void>();
const changed = () => { for (const watcher of [...watchers]) watcher(); };

/** Resolves once `ms` have passed and the tab is in view, so a tab that comes back asks at once when a probe is due. */
async function due(ms: number): Promise<void> {
  await new Promise((resolve) => { setTimeout(resolve, Math.max(LEAST_MS, ms)); });
  if (document.visibilityState !== 'hidden') return;
  await new Promise<void>((resolve) => {
    const shown = () => {
      if (document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', shown);
      resolve();
    };
    document.addEventListener('visibilitychange', shown);
  });
}

async function untilAnswered(first: number, probe: UpdateProbe): Promise<void> {
  try {
    for (let next: number | null = first; next !== null; next = await probe()) await due(next);
  } finally {
    wait = null;
    changed();
  }
}

/** Joins the wait, starting it when none runs. */
export function waitForUpdate(first: number, probe: UpdateProbe): Promise<void> {
  if (wait === null) {
    wait = untilAnswered(first, probe);
    changed();
  }
  return wait;
}

/** Whether the server is being waited for, and a watcher of that. */
export const updateAwaited = (): boolean => wait !== null;
export function watchUpdateWait(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}
