import { describe, it, expect } from 'bun:test';
import { StandardJsonlParser } from '@myco/symbionts/parsers/standard-jsonl.js';
import { claudeCodeAdapter } from '@myco/symbionts/claude-code.js';

/**
 * Build a JSONL string from an array of entry objects.
 */
function toJsonl(entries: Record<string, unknown>[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

describe('StandardJsonlParser', () => {
  describe('Claude Code JSONL (type-based roles)', () => {
    const parser = new StandardJsonlParser({
      roleField: 'type',
      extractTimestamp: true,
      skipToolResultUsers: true,
      stripImageTextRefs: true,
    });

    it('skips tool_result user messages when skipToolResultUsers is true', () => {
      const content = toJsonl([
        {
          type: 'user',
          message: { content: [{ type: 'text', text: 'Fix the bug' }] },
          timestamp: '2026-03-15T10:00:00Z',
        },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/foo.ts' } },
            ],
          },
          timestamp: '2026-03-15T10:00:10Z',
        },
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 't1', content: 'file contents here' },
            ],
          },
          timestamp: '2026-03-15T10:00:11Z',
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Fixed the null check.' }] },
          timestamp: '2026-03-15T10:00:30Z',
        },
      ]);

      const turns = parser.parseTurns(content);

      expect(turns).toHaveLength(1);
      expect(turns[0].prompt).toBe('Fix the bug');
      expect(turns[0].toolCount).toBe(1);
      expect(turns[0].aiResponse).toBe('Fixed the null check.');
    });
  });

  describe('edge cases', () => {
    const parser = new StandardJsonlParser({
      roleField: 'type',
      extractTimestamp: true,
      skipToolResultUsers: true,
      stripImageTextRefs: false,
    });

    it('handles invalid JSON lines gracefully', () => {
      const content = 'not json\n{"type":"user","message":{"content":[{"type":"text","text":"Hello"}]},"timestamp":"2026-01-01T00:00:00Z"}\n{broken\n';

      const turns = parser.parseTurns(content);

      expect(turns).toHaveLength(1);
      expect(turns[0].prompt).toBe('Hello');
    });

    it('handles turn without AI response (trailing user)', () => {
      const content = toJsonl([
        {
          type: 'user',
          message: { content: [{ type: 'text', text: 'Do something' }] },
          timestamp: '2026-03-15T10:00:00Z',
        },
      ]);

      const turns = parser.parseTurns(content);

      expect(turns).toHaveLength(1);
      expect(turns[0].prompt).toBe('Do something');
      expect(turns[0].aiResponse).toBeUndefined();
    });

    // Surfaced 2026-05-28 via live capture audit: Claude Code's Esc→queue
    // prompts arrive as `attachment` / `attachment.type: queued_command`
    // entries (no UserPromptSubmit, no role:user message). The prompt-kind
    // walker captures them as steering batches via the queued_command shape,
    // but this parser — which drives response attribution — ignored attachment
    // entries entirely, so the assistant text after a queued prompt globbed
    // onto the PRECEDING turn and the steering batch got a NULL response.
    // The parser must open a new turn on the queued_command, keyed on the same
    // `attachment.prompt` the walker uses, so populateBatchResponses can
    // prefix-match the response onto the steering batch.
    it('treats queued_command attachments as turn boundaries so the response attaches to the queued prompt', () => {
      const content = toJsonl([
        {
          type: 'user',
          message: { content: [{ type: 'text', text: 'initial request' }] },
          timestamp: '2026-05-28T10:00:00Z',
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'working on it' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
          timestamp: '2026-05-28T10:00:05Z',
        },
        // Queued mid-turn steering prompt — attachment entry, not role:user.
        {
          type: 'attachment',
          attachment: { type: 'queued_command', prompt: 'actually also handle the edge case' },
          uuid: 'queued-1',
          timestamp: '2026-05-28T10:00:10Z',
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'edge case handled' }] },
          timestamp: '2026-05-28T10:00:20Z',
        },
      ]);

      const turns = parser.parseTurns(content);

      expect(turns).toHaveLength(2);
      // Initial turn keeps only its own pre-queue response.
      expect(turns[0].prompt).toBe('initial request');
      expect(turns[0].aiResponse).toBe('working on it');
      // Queued prompt opens its own turn and claims the response that follows it.
      expect(turns[1].prompt).toBe('actually also handle the edge case');
      expect(turns[1].aiResponse).toBe('edge case handled');
    });
  });
});

/**
 * The Claude Code adapter's own binding of the parser: 2.0 capture reads Claude
 * image attachments through it, and `hooks/stop.ts` falls back to its last turn
 * for the assistant's text. These cases are Claude transcripts as written.
 */
describe('claudeCodeAdapter.parseTurns', () => {
  const assistant = (content: unknown[], timestamp: string) => ({ type: 'assistant', message: { content }, timestamp });

  it('carries an attached image and drops the text reference Claude writes beside it', () => {
    const turns = claudeCodeAdapter.parseTurns(toJsonl([
      {
        type: 'user',
        message: { content: [
          { type: 'text', text: '[Image: source: /tmp/screenshot.png]\nFix this layout' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc123' } },
        ] },
        timestamp: '2026-03-15T10:00:00Z',
      },
      assistant([{ type: 'text', text: 'Adjusted the grid.' }], '2026-03-15T10:00:30Z'),
    ]));
    expect(turns).toHaveLength(1);
    expect(turns[0].prompt).toBe('Fix this layout');
    expect(turns[0].images).toEqual([{ data: 'abc123', mediaType: 'image/png' }]);
    expect(turns[0].aiResponse).toBe('Adjusted the grid.');
  });
});
