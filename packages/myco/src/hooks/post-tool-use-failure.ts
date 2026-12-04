import { runMemberHook, type HookMainOptions } from '../member/capture.js';
import { toolFailureEvent } from '../member/envelope.js';
import { hookPromptIdentity } from '../member/prompt-context.js';
import { readSessionState } from '../member/session-state.js';
import { hookShipsToolCalls, transcriptWritesTurnRows } from './turn-rows.js';

export async function main(opts: HookMainOptions = {}) {
  await runMemberHook('post-tool-use-failure', opts, (run) => {
    // The transcript already holds this failure for a symbiont whose transcript carries tool calls.
    if (!hookShipsToolCalls(run.agent)) return { events: [] };
    // A transcript-owned prompt is named as the agent's adapter reads it from the transcript, where it can.
    const state = readSessionState(run.spool.dir, run.sessionId);
    const promptId = transcriptWritesTurnRows(run.agent) ? hookPromptIdentity(run, 'tool', state)?.renderedIn : state.promptId;
    return { events: [toolFailureEvent(run.ctx, run.input, { promptId })] };
  });
}
