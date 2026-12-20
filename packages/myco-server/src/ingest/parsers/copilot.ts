import { RecordSourceAbsent, RecordSourceInvalid } from '@goondocks/myco-shared/record-identity';
/** Copilot CLI's persisted session events: https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/streaming-events */
import {
  recordedPromptLabel, callForResult, isBlock, lineTime, optionalRecordSource, parserContinuation, promptIdentity, recordId, recordSource, str,
  TOOL_OUTPUT_PREVIEW_CHARS, type DerivedEvent, type ParsedLine, type TranscriptParser,
} from './index.js';

export const copilotParser: TranscriptParser = {
  agent: 'copilot',
  fidelity: 'full',
  schemes: ['member-transcript-v1'],
  planTags: [],
  endsTurn(value, _session, { copilotMessage }) {
    if (value.type !== 'assistant.turn_end' || !copilotMessage) return false;
    if (value.data === undefined) return true;
    return isBlock(value.data) && (value.data.originatingMessageId === undefined
      || value.data.originatingMessageId === copilotMessage.origin);
  },
  async parse(input) {
    const events: DerivedEvent[] = [];
    const continuation = parserContinuation(input);
    const pending = continuation.pending;
    const promptFor = (key: string, position: number) => promptIdentity(input, {
      scheme: 'member-transcript-v1', sessionId: input.sessionId, dedupeKey: key, position,
    });
    const retainCall = async (line: ParsedLine, call: Record<string, unknown>, at: { offset: number; createdAt: number; promptId?: string }) => {
      const source = optionalRecordSource(input, this.agent, { kind: 'tool-call', record: line.value, call, role: 'call' });
      const name = str(call.name);
      if (name === undefined) return input.onSetAside?.(line, 'unnamed_tool');
      if (source === undefined || !('key' in source)) return input.onSetAside?.(line, 'no_record_id');
      const toolCallId = await recordId(input, this.agent, { kind: 'tool-call', source, offset: at.offset });
      if (at.promptId !== undefined) input.toolPrompts?.set(toolCallId, at.promptId);
      const prior = pending.get(source.key);
      if (prior !== undefined) {
        if (prior.promptId !== undefined && at.promptId !== undefined && prior.promptId !== at.promptId) throw new RecordSourceInvalid();
        prior.promptId ??= at.promptId;
        return;
      }
      pending.set(source.key, { toolCallId,
        toolName: name.slice(0, 64), input: call.arguments ?? {}, ...at });
    };
    for (const line of input.lines) {
      const { value, offset, undatedAt } = line;
      if (input.state) delete input.state.copilotMessage;
      if (!isBlock(value.data)) continue;
      const data = value.data;
      const createdAt = lineTime(value, input.now, undatedAt);
      if (value.type === 'user.message') {
        const text = str(data.content);
        if (data.source !== undefined || !text?.trim()) continue;
        const key = str(data.messageId);
        if (key === undefined || key === '') throw new RecordSourceAbsent();
        const promptId = await promptFor(key, offset);
        const label = recordedPromptLabel({ agent: this.agent, input, record: value, text, label: { origin: 'user', kind: 'user_prompt' } });
        events.push({ kind: 'prompt', offset, createdAt, payload: { promptId, text, origin: label.origin, promptKind: label.kind } });
      } else if (value.type === 'assistant.message') {
        const origin = str(data.originatingMessageId);
        const promptId = origin ? await promptFor(origin, offset) : undefined;
        const text = str(data.content);
        if (input.state && text?.trim() && (data.originatingMessageId === undefined || origin?.trim())
          && (data.toolRequests === undefined || (Array.isArray(data.toolRequests) && !data.toolRequests.length))) {
          input.state.copilotMessage = { origin };
        }
        if (text?.trim()) events.push({ kind: 'response', offset, createdAt,
          source: recordSource(input, this.agent, { kind: 'response', record: value, block: 0 }), payload: { promptId, text } });
        for (const call of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
          if (!isBlock(call)) continue;
          await retainCall(line, call, { promptId, offset, createdAt });
        }
      } else if (value.type === 'tool.execution_start') {
        await retainCall(line, { toolCallId: data.toolCallId, name: data.toolName, arguments: data.arguments }, { offset, createdAt });
      } else if (value.type === 'tool.execution_complete') {
        const source = recordSource(input, this.agent, { kind: 'tool-call', record: value, result: data, role: 'result' });
        const call = await callForResult(input, this.agent, source, pending, { offset, createdAt });
        const failed = data.success === false;
        const result = isBlock(data.result) ? str(data.result.content) : undefined;
        const error = isBlock(data.error) ? str(data.error.message) : str(data.error);
        const output = (result ?? error)?.slice(0, input.view ? undefined : TOOL_OUTPUT_PREVIEW_CHARS);
        events.push({ kind: failed ? 'tool.failure' : 'tool.use', source, offset, createdAt,
          payload: { toolCallId: call.toolCallId, promptId: call.promptId, toolName: call.toolName, input: call.input, output, success: !failed,
            ...(failed ? { resultReason: 'reported', errorMessage: error ?? 'tool call failed' } : {}) } });
      }
    }
    continuation.save(continuation.position);
    return events;
  },
};
