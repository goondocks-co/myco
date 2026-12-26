const LAST_PROJECT_KEY = 'myco-last-project';
const CHOSEN_PROJECT_KEY = 'myco-chosen-project';
/** What the choice holds for every project; no project id is empty. */
const EVERY_PROJECT = '';

/**
 * The project whose lists this viewer chose to see, or null for every project, which is also what no choice reads as.
 * A tab keeps its own choice; a new one starts from the latest and keeps that as its own from this first read.
 */
export function readChosenProject(): string | null {
  try {
    const own = window.sessionStorage.getItem(CHOSEN_PROJECT_KEY);
    if (own !== null) return own || null;
    const latest = window.localStorage.getItem(CHOSEN_PROJECT_KEY) ?? EVERY_PROJECT;
    window.sessionStorage.setItem(CHOSEN_PROJECT_KEY, latest);
    return latest || null;
  } catch {
    return null;
  }
}

export function chooseProject(projectId: string | null): void {
  try {
    window.sessionStorage.setItem(CHOSEN_PROJECT_KEY, projectId ?? EVERY_PROJECT);
    window.localStorage.setItem(CHOSEN_PROJECT_KEY, projectId ?? EVERY_PROJECT);
  } catch {
    // Storage disabled: a page that is no list leads to every project's lists.
  }
}

/** The project this viewer last opened, or null. Storage may be unavailable; that reads as null. */
export function readLastProject(): string | null {
  try {
    return window.localStorage.getItem(LAST_PROJECT_KEY);
  } catch {
    return null;
  }
}

export function rememberProject(projectId: string): void {
  try {
    window.localStorage.setItem(LAST_PROJECT_KEY, projectId);
  } catch {
    // Storage disabled: the next visit lands on the Projects page instead.
  }
}

export function forgetProject(): void {
  try {
    window.localStorage.removeItem(LAST_PROJECT_KEY);
  } catch {
    // Nothing to forget when storage is disabled.
  }
}
