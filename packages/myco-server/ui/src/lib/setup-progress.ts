const HIDDEN_KEY = 'myco:get-started:hidden';

export function readHidden(): boolean {
  try { return localStorage.getItem(HIDDEN_KEY) === 'yes'; } catch { return false; }
}

export function rememberHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(HIDDEN_KEY, 'yes');
    else localStorage.removeItem(HIDDEN_KEY);
  } catch {
    // Storage disabled: dismissal lasts only for this visit.
  }
}
