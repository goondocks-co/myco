import { clockWords, dateTimeWords } from '@goondocks/myco-shared/time-words';

/**
 * How recently a session with no end must have recorded activity to read as Live. Some harnesses never report an end,
 * so their sessions stay open until the idle close; past this, a session shows when Myco last heard of activity
 * instead of claiming it is running. Nothing is ended by it.
 */
export const LIVE_RECENT_MS = 15 * 60_000;

/**
 * What Myco recorded about whether a session is running: `live` (open, with activity in the last `LIVE_RECENT_MS`),
 * `quiet` (open, its last activity older), or `ended` (an end is shown for it).
 */
export type SessionState = { kind: 'live' } | { kind: 'quiet'; lastActiveAt: number } | { kind: 'ended' };

/** The fields the state is read from: the end the server shows (null while the session is open) and its last activity. */
export type SessionStateFacts = { endedAt: number | null; lastActiveAt: number };

/**
 * The one rule for a session's Live label, shared by Today, Sessions, a session's page and its lineage. The server
 * shows no end for an open session, including one resumed after an earlier end.
 */
export function sessionState(session: SessionStateFacts, now: number): SessionState {
  if (session.endedAt !== null) return { kind: 'ended' };
  return now - session.lastActiveAt < LIVE_RECENT_MS ? { kind: 'live' } : { kind: 'quiet', lastActiveAt: session.lastActiveAt };
}

/** Whether the session reads as Live at `now`. */
export const isLive = (session: SessionStateFacts, now: number): boolean => sessionState(session, now).kind === 'live';

/** An open session past `LIVE_RECENT_MS`, in words: "Last active 14:05 · no end reported", with the day when it is not today. */
export function quietWords(lastActiveAt: number, now: number): string {
  const today = new Date(lastActiveAt).toDateString() === new Date(now).toDateString();
  return `Last active ${today ? clockWords(lastActiveAt) : dateTimeWords(lastActiveAt, now)} · no end reported`;
}
