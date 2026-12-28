import { describe, it, expect } from 'bun:test';
import { copilotAdapter } from '@myco/symbionts/copilot.js';
import {
  buildCopilotSourcedUserMessageTranscript,
  COPILOT_SOURCED_USER_MESSAGE_PROMPT,
  COPILOT_SOURCED_USER_MESSAGE_RESPONSE,
} from '../helpers/copilot-transcript.js';

/**
 * Copilot CLI event-log JSONL: one chronological { id, parentId, timestamp, type, data } per line.
 * Schema: https://github.com/github/copilot-sdk/blob/main/nodejs/src/generated/session-events.ts
 */
function buildCopilotTranscript(
  turns: Array<{
    prompt: string;
    timestamp?: string;
    assistantText?: string;
    toolCalls?: Array<{ toolName: string; success?: boolean }>;
  }>,
): string {
  const lines: string[] = [];
  let id = 0;
  const nextId = () => `evt-${id++}`;

  lines.push(JSON.stringify({
    id: nextId(),
    type: 'session.start',
    timestamp: '2026-05-23T18:00:00.000Z',
    data: { sessionId: 'test-session', version: 1, producer: 'copilot-agent' },
  }));

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const turnId = String(i);
    const ts = turn.timestamp ?? `2026-05-23T18:0${i}:00.000Z`;

    lines.push(JSON.stringify({
      id: nextId(),
      timestamp: ts,
      type: 'user.message',
      data: { content: turn.prompt, attachments: [] },
    }));
    lines.push(JSON.stringify({
      id: nextId(),
      timestamp: ts,
      type: 'assistant.turn_start',
      data: { turnId },
    }));

    for (const tool of turn.toolCalls ?? []) {
      const toolCallId = `call-${nextId()}`;
      lines.push(JSON.stringify({
        id: nextId(),
        timestamp: ts,
        type: 'tool.execution_start',
        data: { toolCallId, toolName: tool.toolName, arguments: {} },
      }));
      lines.push(JSON.stringify({
        id: nextId(),
        timestamp: ts,
        type: 'tool.execution_complete',
        data: { toolCallId, success: tool.success ?? true },
      }));
    }

    if (turn.assistantText) {
      lines.push(JSON.stringify({
        id: nextId(),
        timestamp: ts,
        type: 'assistant.message',
        data: { messageId: `msg-${i}`, content: turn.assistantText, toolRequests: [] },
      }));
    }

    lines.push(JSON.stringify({
      id: nextId(),
      timestamp: ts,
      type: 'assistant.turn_end',
      data: { turnId },
    }));
  }

  return lines.join('\n');
}

describe('copilotAdapter', () => {
  describe('parseTurns — event-log format', () => {
    it('parses a single user prompt', () => {
      const content = buildCopilotTranscript([
        { prompt: 'Do a full code review' },
      ]);
      const turns = copilotAdapter.parseTurns(content);
      expect(turns).toHaveLength(1);
      expect(turns[0].prompt).toBe('Do a full code review');
    });

    it('keeps sourced user.message records inside the active human turn', () => {
      const content = buildCopilotSourcedUserMessageTranscript('test-session');

      const turns = copilotAdapter.parseTurns(content);
      expect(turns).toHaveLength(1);
      expect(turns[0].prompt).toBe(COPILOT_SOURCED_USER_MESSAGE_PROMPT);
      expect(turns[0].toolCount).toBe(1);
      expect(turns[0].aiResponse).toBe(COPILOT_SOURCED_USER_MESSAGE_RESPONSE);
    });
  });
});
