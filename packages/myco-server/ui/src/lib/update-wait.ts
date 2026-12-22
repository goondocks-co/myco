/**
 * The one wait of a tab whose server says an update holds it. The first request told so starts it, every read told so
 * joins it (`fetchJson`), and one probe asks for all of them, at the pace the server names and only while the tab is in
 * view. Any other answer to the probe, a different fault included, ends the wait: each read then asks again and shows
 * what it is told.
 */

import type { OperatorTarget } from '@goondocks/myco-shared/github-app-setup';

/** Asks the server once: how long to wait before asking again, or null once it says anything but that it is updating. */
export type UpdateProbe = () => Promise<number | null>;
/** What a server that is updating says of itself: the target its commands take, or null where it does not say. */
export interface Updating { target: OperatorTarget | null }

/** The least wait between two probes, and the wait where the server names none. */
const LEAST_MS = 1_000;
export const PROBE_MS = 15_000;

let held: { wait: Promise<void>; updating: Updating } | null = null;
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
    held = null;
    changed();
  }
}

/** Joins the wait, starting it when none runs. */
export function waitForUpdate(first: number, probe: UpdateProbe, target: OperatorTarget | null = null): Promise<void> {
  if (held !== null) return held.wait;
  held = { wait: untilAnswered(first, probe), updating: { target } };
  changed();
  return held.wait;
}

/** The update being waited for, or null, and a watcher of that. */
export const updateAwaited = (): Updating | null => held?.updating ?? null;
export function watchUpdateWait(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => { watchers.delete(watcher); };
}

/** Resolves with `work`, or as soon as an update holds the server, while `work` goes on. */
export function unlessUpdating<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const release = () => { if (held !== null) { stop(); resolve(undefined); } };
    const stop = watchUpdateWait(release);
    work.then((value) => { stop(); resolve(value); }, (error: unknown) => { stop(); reject(error as Error); });
    release();
  });
}
