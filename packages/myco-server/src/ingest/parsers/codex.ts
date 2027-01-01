import { isInstructionOrigin } from '../../read/extraction-origins.js';
/**
 * Codex's rollout file: one JSON object per line, wrapping a `response_item`.
 *
 *   payload.type = 'message'        role `user` carries `input_text` blocks,
 *                                   role `assistant` carries `output_text`.
 *   payload.type = 'function_call' or 'custom_tool_call': `call_id` links
 *                  the call to its corresponding output item.
 *
 * `session_meta` supplies capture-rule context. Developer and system messages
 * carry no response row. Assistant `proposed_plan` envelopes produce plans.
 *
 * A prompt's id follows the transcript's pinned scheme. Under `offset-v1` it is
 * the user message's byte position. Under `codex-turn-v1` it is its place in
 * its turn: a `turn_context` or `task_started` record names the turn
 * (`payload.turn_id`, the prompt hook's `turn_id`), the turn's first message the
 * capture rules keep as a person's prompt is its opener, named by the turn
 * alone, and every other kept user message of the turn is named by its
 * acceptance order (the line's `metadata.user_input_order`, one counter for the
 * whole session) or, where the rollout records none, its byte position. A
 * message outside any turn the window has read names no prompt.
 */
import { toolResultDeclarationOf, toolResultFailed, toolResultReportedError } from '@goondocks/myco-shared/tool-result';
import { sha256Hex } from '../../hash.js';
import { evaluatePromptRules, promptEnvelope } from '@goondocks/myco-shared/capture-rules';
import { mayHoldMessage } from '@goondocks/myco-shared/activity/messages';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { promptKeyHash, type PromptIdScheme, type TurnSubmission } from '@goondocks/myco-shared/prompt-identity';
import { completedTool } from './completed-tools.js';
import {
  promptIdentity, callForResult, recordId, recordSource, optionalRecordSource, promptIdAtOffset, parserContinuation, blocksOf, isBlock, lineTime, plansInText, pastedPlansInPrompt, str, TOOL_OUTPUT_PREVIEW_CHARS,
  type DerivedEvent, type ParsedLine, type ParserInput, type ParserState, type ReplyPart, type TranscriptParser, injectedPrompt, injectedWith,
} from './index.js';

const TOOL_NAME_CHARS = 64;

function codexHeaderContext(lines: readonly ParsedLine[]): Record<string, unknown> {
  const header = lines.find(({ value }) => value.type === 'session_meta')?.value.payload;
  return isBlock(header) ? header : {};
}

/** The text of a Codex content array: the block types that carry words. */
function codexText(content: unknown): string {
  return blocksOf(content)
    .filter((b) => b.type === 'input_text' || b.type === 'output_text' || b.type === 'text')
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .filter((t) => t !== '')
    .join('\n\n');
}

/** The turn a `turn_context` or `task_started` record opens, or undefined for any other line. */
function turnOpened(value: Record<string, unknown>): string | undefined {
  if (!isBlock(value.payload)) return undefined;
  if (!str(value.payload.turn_id)?.trim()) return undefined;
  if (str(value.type) === 'turn_context') return str(value.payload.turn_id);
  if (str(value.type) === 'event_msg' && str(value.payload.type) === 'task_started') return str(value.payload.turn_id);
  return undefined;
}

/** A user message's acceptance order in its session, where the rollout records one. */
function acceptanceOrder(value: Record<string, unknown>): number | undefined {
  const order = isBlock(value.metadata) ? value.metadata.user_input_order : undefined;
  return typeof order === 'number' && Number.isSafeInteger(order) && order >= 0 ? order : undefined;
}

/** A kept user message's place in its turn under `codex-turn-v1`, moving the turn's opener once it is taken. */
function submissionIn(turn: NonNullable<ParserState['turn']>, human: boolean, order: number | undefined, offset: number): TurnSubmission {
  if (human && !turn.opened) {
    turn.opened = true;
    return { opener: true };
  }
  return order === undefined ? { offset } : { order };
}

async function promptIdUnder(scheme: PromptIdScheme, sessionId: string, offset: number, turn: () => { turnId: string; submission: TurnSubmission }, input:ParserInput): Promise<string> {
  if (scheme === 'offset-v1' || scheme === 'offset-v2') return promptIdAtOffset('codex-prompt', sessionId, offset, input);
  if (scheme !== 'codex-turn-v1') throw new Error(`the Codex parser derives no prompt id under ${scheme}`);
  return promptIdentity(input, { scheme, sessionId, ...turn() });
}

/** A function call's arguments, which Codex ships as a JSON string. */
function argumentsOf(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { arguments: raw };
  }
}

export const codexParser: TranscriptParser = {
  agent: 'codex',
  // Direct calls are response items; the commands, patches and MCP calls run inside one are the completed items the manifest declares.
  fidelity: 'full',
  schemes: ['offset-v1', 'offset-v2', 'codex-turn-v1'],
  planTags: ['proposed_plan'],
  replyMetadataTags: ['oai-mem-citation'],
  headerContext: codexHeaderContext,

  endsTurn(value, _session, { turn }) {
    if (!turn?.id.trim()) return false;
    const opened = turnOpened(value);
    if (opened !== undefined) return opened !== turn.id;
    return value.type === 'event_msg' && isBlock(value.payload) && value.payload.turn_id === turn.id
      && (value.payload.type === 'task_complete' || value.payload.type === 'turn_aborted');
  },

  async parse(input: ParserInput): Promise<DerivedEvent[]> {
    const { lines, sessionId, now, openPromptId, transcriptMeta, scheme } = input;
    const events: DerivedEvent[] = [];
    const held: ParserState = input.state ?? {};
    const continuation = parserContinuation(input);
    const pending = continuation.pending;
    const capture = CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === this.agent);
    let promptId: string | undefined = openPromptId;
    let reply: { parts: ReplyPart[]; promptId?: string } | null = null;
    let planPosition = continuation.position;
    const metadata = transcriptMeta ?? codexHeaderContext(lines);

    const flushReply = async (): Promise<void> => {
      if (reply === null) return;
      const held = reply;
      reply = null;
      for (const chunk of held.parts) {
        events.push({
          kind: 'response',
          payload: { promptId: held.promptId, text: chunk.text },
          source: chunk.source,
          createdAt: chunk.createdAt,
          offset: chunk.offset,
        });
      }
    };

    for (const line of lines) {
      const { value, offset, undatedAt } = line;
      const opened = turnOpened(value);
      if (opened !== undefined && held.turn?.id !== opened) {
        // A turn cut off before its user's message and its end leaves its hook text with the turn before, not with the next person's words.
        if (promptId !== undefined) events.push(...injectedWith(held, { createdAt: lineTime(value, now, undatedAt), offset }));
        held.turn = { id: opened, opened: false };
      }
      const completed = await completedTool(input, capture, { value, offset, undatedAt }, { promptId, turnId: held.turn?.id, directCalls: pending });
      if (completed !== null) { events.push(completed); continue; }
      // A turn that was answered or ended without a user's message has none to come: its hook text joins the turn before.
      const payloadRole = isBlock(value.payload) ? str(value.payload.role) : undefined;
      if (promptId !== undefined && held.injected !== undefined && (payloadRole === 'assistant' || this.endsTurn!(value, sessionId, held))) {
        events.push(...injectedWith(held, { createdAt: lineTime(value, now, undatedAt), offset }));
      }
      if (str(value.type) !== 'response_item' || !isBlock(value.payload)) continue;
      const payload = value.payload;
      const createdAt = lineTime(value, now, undatedAt);
      const kind = str(payload.type);

      if (kind === 'message') {
        const text = codexText(payload.content);
        if (text.trim() === '') continue;
        if (str(payload.role) === 'user') {
          await flushReply();
          // A capture rule's drop is declared not conversation, wherever it sits, so it is applied first.
          const decision = evaluatePromptRules(CAPTURE_RULE_BUNDLES, 'codex', { prompt: text, transcriptPath: sessionId, transcriptMeta: metadata, record: value });
          if (decision.action === 'drop') continue;
          // A turn-keyed message outside any turn the window has read names no prompt: only a reread starting past a
          // pruned prefix reads one, and the rows the first read named stand.
          if (scheme === 'codex-turn-v1' && held.turn === undefined) {
            input.onSetAside?.(line, 'outside_turn');
            continue;
          }
          const origin = decision.origin === undefined || decision.origin === 'human' ? 'user' : decision.origin;
          const display = promptEnvelope(decision.prompt);
          const opensTurn = decision.opensTurn !== false && (display?.text ?? decision.prompt).trim() !== '' && (isInstructionOrigin(origin) || (held.turn !== undefined && !held.turn.opened && decision.opensTurn === true));
          if (scheme !== 'codex-turn-v1' && opensTurn && held.turn !== undefined) held.turn.opened = true;
          const capturedPromptId = await promptIdUnder(scheme, sessionId, offset,
            () => ({ turnId: held.turn!.id, submission: submissionIn(held.turn!, opensTurn, acceptanceOrder(value), offset) }), input);
          if (opensTurn) {
            promptId = capturedPromptId;
          }
          events.push({ kind: 'prompt', payload: { promptId: capturedPromptId, text: decision.prompt, origin,
            promptKind: 'message',
            ...(scheme === 'codex-turn-v1' ? { promptKeyHash: await promptKeyHash(sha256Hex, decision.prompt) } : {}) }, createdAt, offset, opensTurn });
          if (opensTurn) events.push(...injectedWith(held, { createdAt, offset }));
          if (opensTurn && isInstructionOrigin(origin)) events.push(...await pastedPlansInPrompt(decision.prompt, this.planTags, input, this.agent, value, { promptId: capturedPromptId, offset, createdAt }));
          continue;
        }
        if (str(payload.role) === 'developer' && mayHoldMessage(text) && (scheme !== 'codex-turn-v1' || held.turn !== undefined)) {
          const id = await promptIdUnder(scheme, sessionId, offset, () => ({ turnId: held.turn!.id, submission: { offset } }), input);
          events.push(...injectedPrompt(held, promptId !== undefined && held.turn?.opened !== false, id, text, { createdAt, offset }));
          continue;
        }
        if (str(payload.role) !== 'assistant') continue;
        if (reply === null) reply = { parts: [], promptId };
        reply.parts.push({ text, offset, createdAt, source: recordSource(input, this.agent, { kind: 'response', record: value, block: 0 }) });
        const plans = await plansInText(text, codexParser.planTags, input, this.agent, value, { promptId, offset, createdAt }, planPosition);
        events.push(...plans.events);
        planPosition = plans.next;
        continue;
      }

      if (kind === 'function_call' || kind === 'custom_tool_call') {
        const name = str(payload.name);
        if (name === undefined) {
          input.onSetAside?.(line, 'unnamed_tool');
          continue;
        }
        const source = optionalRecordSource(input, this.agent, { kind: 'tool-call', record: value, role: 'call' });
        if (source === undefined || !('key' in source)) {
          input.onSetAside?.(line, 'no_record_id');
          continue;
        }
        const callId = source.key;
        pending.set(callId, {
          toolCallId: await recordId(input, this.agent, { kind: 'tool-call', source, offset }),
          toolName: name.slice(0, TOOL_NAME_CHARS),
          toolRole: capture?.scriptTools === undefined ? undefined : capture.scriptTools.includes(name) ? 'script' : 'direct',
          input: kind === 'function_call' ? argumentsOf(payload.arguments) : payload.input,
          promptId,
          createdAt,
          offset,
        });
        continue;
      }

      if (kind === 'function_call_output' || kind === 'custom_tool_call_output') {
        const source = optionalRecordSource(input, this.agent, { kind: 'tool-call', record: value, role: 'result' });
        if (source === undefined) {
          input.onSetAside?.(line, 'no_record_id');
          continue;
        }
        const call = await callForResult(input, this.agent, source, pending, { promptId, createdAt, offset });
        const output = (typeof payload.output === 'string' ? payload.output : codexText(payload.output)).slice(0, input.view ? undefined : TOOL_OUTPUT_PREVIEW_CHARS);
        const failed = toolResultFailed({ declaration: toolResultDeclarationOf(CAPTURE_RULE_BUNDLES, this.agent), record: value, result: payload, toolName: call.toolName });
        const reportedError = toolResultReportedError({ declaration: toolResultDeclarationOf(CAPTURE_RULE_BUNDLES, this.agent), record: value, result: payload, toolName: call.toolName });
        events.push({
          toolRole: call.toolRole,
          kind: failed ? 'tool.failure' : 'tool.use', source, ...(input.view?{callOffset:call.toolName==='unknown'?undefined:call.offset,outcomeOffset:offset}:{}), legacyId: call.toolCallId,
          payload: {
            toolCallId: call.toolCallId,
            promptId: call.promptId,
            toolName: call.toolName,
            input: call.input,
            ...(output === '' ? {} : { output }),
            success: !failed,
            ...(reportedError ? { reportedError: true } : {}),
            ...(failed ? { resultReason: 'reported', errorMessage: output === '' ? 'tool failed' : output } : {}),
          },
          createdAt: call.createdAt,
          offset: input.state === undefined ? call.offset : offset,
        });
      }
    }

    await flushReply();

    continuation.save(planPosition);
    return events.sort((a, b) => a.offset - b.offset);
  },
};
