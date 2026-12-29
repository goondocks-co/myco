import { terminalSafe } from '@goondocks/myco-shared/terminal-safe';

const TERMINAL_TEXT_LIMIT = 200;

/** Bound untrusted terminal text to one line without terminal control characters. */
export function terminalText(text: string, limit = TERMINAL_TEXT_LIMIT): string {
  const safe = terminalSafe(text.slice(0, limit));
  return text.length > limit ? `${safe.slice(0, limit - 1)}…` : safe;
}
