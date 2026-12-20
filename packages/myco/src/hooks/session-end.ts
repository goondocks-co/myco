import { runMemberHook, type HookMainOptions } from '../member/capture.js';
import { sessionEndEvent } from '../member/envelope.js';
import { transcriptPhase } from './stop.js';

export async function main(opts: HookMainOptions = {}) {
  await runMemberHook('session-end', opts, (run, endedAt) => {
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
