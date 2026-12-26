const HIDDEN_KEY = 'myco:get-started:hidden';
const HIDDEN_MS = 7 * 24 * 60 * 60 * 1000;

/** When this browser shows Get started again, in epoch milliseconds; zero while nothing hides it. */
export function readHiddenUntil(): number {
  try { return Number(localStorage.getItem(HIDDEN_KEY)) || 0; } catch { return 0; }
}

/** Hides Get started for a week from now, or ends that. Returns when it shows again. */
export function rememberHidden(hidden: boolean): number {
  const until = hidden ? Date.now() + HIDDEN_MS : 0;
  try {
    if (hidden) localStorage.setItem(HIDDEN_KEY, String(until));
    else localStorage.removeItem(HIDDEN_KEY);
  } catch {
    // Storage disabled: dismissal lasts only for this visit.
  }
  return until;
}
