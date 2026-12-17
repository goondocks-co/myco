import { runMemberHook, type HookMainOptions } from '../member/capture.js';
import { subagentIdentity, subagentStartEvent } from '../member/envelope.js';
import { renderedBlock, type ContextAskRequest } from '../member/context-cache.js';
import { readSessionState } from '../member/session-state.js';
import { sessionInjectionKind } from '@goondocks/myco-shared/recall';
import { HOOK_CONFIG } from './hook-config.generated.js';
import { hookShipsSubagentStarts, transcriptWritesTurnRows } from './turn-rows.js';
import { hookPromptIdentity } from '../member/prompt-context.js';

/**
 * The Project's instructions, framed for a delegated agent, as this machine holds them.
 *
 * Every subagent is served: the block is remembered against the delegation's own id, and against its type only where
 * the harness names no id, so two delegations of one type are two subagents rather than one.
 */
export async function main(opts: HookMainOptions = {}) {
  await runMemberHook('subagent-start', opts, (run) => {
    const state = readSessionState(run.spool.dir, run.sessionId);
    // A symbiont whose harness discards a SubagentStart answer is served nothing, and nothing is fetched for it.
    const takesInjection = HOOK_CONFIG[run.agent]?.capabilities.subagentStartInjection === true;
    const identity = subagentIdentity(run.ctx, run.input);
    const ask = { kind: 'subagent', ...identity, at: run.now() } satisfies ContextAskRequest;
    const delivered = sessionInjectionKind(ask);
    // Served once per delegation, and asked for by the delegation that renders it: the Deployment's record of having
    // served it names the session it reached.
    const due = takesInjection && !state.delivered.includes(delivered);
    const served = due ? renderedBlock(run.spool.dir, run.credential.projectId, 'subagent') : undefined;
    // Delivered once the Deployment's block was: a delegation told its Project alone is served the block if it starts again.
    return {
      events: hookShipsSubagentStarts(run.agent) ? [subagentStartEvent(run.ctx, run.input, {
        identity, parentPromptId: transcriptWritesTurnRows(run.agent) ? hookPromptIdentity(run, 'subagent', state)?.renderedIn : state.promptId,
      })] : [],
      response: served === undefined ? undefined : { additionalContext: served.text },
      ask: due ? ask : undefined,
      record: served?.complete !== true ? undefined : (next) => { if (!next.delivered.includes(delivered)) next.delivered.push(delivered); },
    };
  });
}
