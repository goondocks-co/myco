import { runMemberHook, type HookMainOptions, type HookRun } from '../member/capture.js';
import { sessionEndEvent } from '../member/envelope.js';
import { readSessionStateResult } from '../member/session-state.js';
import { conversationExists } from '../utils/conversation-file.js';
import { transcriptPhase } from './stop.js';

/**
 * Whether the end names a session that never ran. Claude Code ends one for some of its own commands (`claude mcp list`):
 * no hook of it came before, and the conversation it names was never written.
 */
function neverRan({ input, spool, sessionId }: HookRun): boolean {
  if (input.transcriptPath === undefined || conversationExists(input.transcriptPath)) return false;
  const read = readSessionStateResult(spool.dir, sessionId, { createLock: false });
  return read.ok ? read.state.hookAt === undefined : read.reason === 'missing';
}

export async function main(opts: HookMainOptions = {}) {
  await runMemberHook('session-end', opts, (run, endedAt) => {
    if (neverRan(run)) return { events: [], ignored: true };
    const transcript = transcriptPhase(run);
    return {
      events: [{ ...sessionEndEvent({ ...run.ctx, now: () => endedAt }, { endedAt }), gitObservation: 'pending' }, ...transcript.events],
      record: (state) => {
        transcript.record(state);
        state.endedAt = endedAt;
      },
      transcriptAt: transcript.stoodAt,
      ends: 'session-end',
    };
  });
}
