/**
 * When a session's transcript bytes leave. The first bytes of a transcript the Deployment holds nothing of, and
 * everything written once a turn or the session has ended, leave on the next pass. While a turn runs, a session's
 * transcripts leave together, `TRANSCRIPT_SEND_INTERVAL_MS` after they last did. Bytes that wait for that are held: no
 * refusal, no failure, and nothing to report. Only transcripts wait; every other record is delivered as it comes.
 */
import { conversationStat } from '../utils/conversation-file.js';
import { TRANSCRIPT_SEND_INTERVAL_MS } from './constants.js';
import { pointerBehind, pointersOf, type SessionState, type TranscriptPointer } from './session-state.js';

/** A file quiet this long releases even an unfinished last record. */
export const TAIL_IDLE_MS = 15 * 60_000;

/** What of a session's transcripts may leave now: everything, only the subagent transcripts the Deployment holds nothing of, or nothing yet. */
export type TranscriptsDue = 'all' | 'new' | 'held';

/** Whether the Deployment holds nothing yet of a transcript that has bytes for it. */
export const pointerNew = (pointer: TranscriptPointer | undefined): boolean =>
  pointer !== undefined && pointer.nextOffset === 0 && pointerBehind(pointer);

/** When the session's next send is due by its clock: the instant a pass that holds its bytes must be followed by one that sends them. `now` for one never sent, or sent at an instant after `now` (a clock set back). */
export const dueAt = (state: SessionState, now: number): number =>
  state.transcriptsSentAt === undefined || state.transcriptsSentAt > now ? now : state.transcriptsSentAt + TRANSCRIPT_SEND_INTERVAL_MS;

export function transcriptsDue(state: SessionState, now: number): TranscriptsDue {
  if (state.transcriptEnd !== undefined && state.transcriptEnd.sent !== true) return 'all';
  if (dueAt(state, now) <= now) return 'all';
  // The session's own files keep their order among themselves, so a new one brings what is left of the others along.
  if ([state.transcript, ...Object.values(state.continuations ?? {})].some(pointerNew)) return 'all';
  return Object.values(state.siblings).some(pointerNew) ? 'new' : 'held';
}

/** The session's latest sign of life not after `now`: a hook, a send, or a write to one of its transcripts. */
function lastActivity(state: SessionState, now: number): number {
  const written = pointersOf(state).map((pointer) => { try { return conversationStat(pointer.path).mtimeMs; } catch { return 0; } });
  return [state.hookAt ?? 0, state.transcriptsSentAt ?? 0, ...written].reduce((last, at) => (at > now ? last : Math.max(last, at)), 0);
}

/**
 * When a pass must next look at a session no hook may speak for again, always after `now`; undefined once nothing is
 * left to look for. Held bytes are due by the session's clock; a pass that held some names that instant itself
 * (`heldUntil`), as they read here as bytes that could not leave once it has passed. A session whose turn has not ended may still write, and
 * one whose due bytes could not leave (an unfinished last record, no connection) still holds them: either is looked at
 * every interval until its files and hooks have been quiet for `TAIL_IDLE_MS`, which releases an unfinished record too.
 */
export function nextTranscriptLook(state: SessionState, now: number): number | undefined {
  const behind = pointersOf(state).some(pointerBehind);
  if (behind && transcriptsDue(state, now) === 'held') return dueAt(state, now);
  const running = state.endedAt === undefined && state.hookAt !== undefined && state.hookAt !== state.transcriptEnd?.at && pointersOf(state).length > 0;
  const quietAt = lastActivity(state, now) + TAIL_IDLE_MS;
  return (behind || running) && now < quietAt ? Math.min(now + TRANSCRIPT_SEND_INTERVAL_MS, quietAt) : undefined;
}
