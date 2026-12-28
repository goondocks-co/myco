import { describe, it, expect } from 'bun:test';
import { CodexJsonlParser } from '@myco/symbionts/parsers/codex-jsonl.js';
import { systemEnvelopePrefixes, systemEnvelopeTags } from '@myco/symbionts/envelope-prefixes.js';

/**
 * Build a JSONL string from an array of entry objects.
 */
function toJsonl(entries: Record<string, unknown>[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

/** Helper to build a Codex response_item with a message payload. */
function messageItem(role: string, blocks: Array<{ type: string; text?: string }>, timestamp?: string): Record<string, unknown> {
  return {
    type: 'response_item',
    payload: { type: 'message', role, content: blocks },
    ...(timestamp ? { timestamp } : {}),
  };
}

/** Helper to build a Codex response_item with a function_call payload. */
function functionCallItem(name: string, args: string, timestamp?: string): Record<string, unknown> {
  return {
    type: 'response_item',
    payload: { type: 'function_call', name, arguments: args },
    ...(timestamp ? { timestamp } : {}),
  };
}

describe('CodexJsonlParser', () => {
  const parser = new CodexJsonlParser();

  it('handles multiple user-assistant turns', () => {
    const content = toJsonl([
      messageItem('user', [{ type: 'input_text', text: 'First question' }], '2026-04-12T10:00:00Z'),
      messageItem('assistant', [{ type: 'output_text', text: 'First answer' }], '2026-04-12T10:00:30Z'),
      messageItem('user', [{ type: 'input_text', text: 'Second question' }], '2026-04-12T10:01:00Z'),
      functionCallItem('read_file', '{"path":"/bar.ts"}', '2026-04-12T10:01:10Z'),
      messageItem('assistant', [{ type: 'output_text', text: 'Second answer' }], '2026-04-12T10:01:30Z'),
      messageItem('user', [{ type: 'input_text', text: 'Third question' }], '2026-04-12T10:02:00Z'),
      messageItem('assistant', [{ type: 'output_text', text: 'Third answer' }], '2026-04-12T10:02:30Z'),
    ]);

    const turns = parser.parseTurns(content);

    expect(turns).toHaveLength(3);
    expect(turns[0].prompt).toBe('First question');
    expect(turns[0].aiResponse).toBe('First answer');
    expect(turns[0].toolCount).toBe(0);
    expect(turns[1].prompt).toBe('Second question');
    expect(turns[1].aiResponse).toBe('Second answer');
    expect(turns[1].toolCount).toBe(1);
    expect(turns[2].prompt).toBe('Third question');
    expect(turns[2].aiResponse).toBe('Third answer');
    expect(turns[2].toolCount).toBe(0);
  });

  it('skips malformed JSON lines', () => {
    const validEntry = JSON.stringify(
      messageItem('user', [{ type: 'input_text', text: 'Hello' }], '2026-04-12T10:00:00Z'),
    );
    const content = `not json\n${validEntry}\n{broken\n`;

    const turns = parser.parseTurns(content);

    expect(turns).toHaveLength(1);
    expect(turns[0].prompt).toBe('Hello');
  });

  it('strips image wrapper tags from prompts', () => {
    const content = toJsonl([
      {
        type: 'response_item',
        timestamp: '2026-04-13T10:00:00Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Look at this' },
            { type: 'input_text', text: '<image name=[Image #1]>' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
            { type: 'input_text', text: '</image>' },
          ],
        },
      },
      messageItem('assistant', [{ type: 'output_text', text: 'Got it.' }], '2026-04-13T10:00:30Z'),
    ]);

    const turns = parser.parseTurns(content);

    expect(turns).toHaveLength(1);
    expect(turns[0].prompt).toBe('Look at this');
    // Image wrapper tags should not appear in the prompt
    expect(turns[0].prompt).not.toContain('<image');
    expect(turns[0].prompt).not.toContain('</image>');
  });
});

describe('CodexJsonlParser — system envelope folding (RC-B)', () => {
  const envelopeParser = new CodexJsonlParser({
    envelopePrefixes: systemEnvelopePrefixes('codex'),
    envelopeTags: systemEnvelopeTags('codex'),
  });

  it('folds a skill-expansion user message into the current turn (production shape)', () => {
    // Production shape from session 019ebc34: real prompt → $skill expansion
    // (second user-role response_item) → assistant output. Pre-fix the
    // expansion opened a NEW turn that absorbed the assistant text, closing
    // the real prompt's turn responseless.
    const content = toJsonl([
      messageItem('user', [{ type: 'input_text', text: 'Run the review skill on this diff' }], '2026-06-12T10:00:00Z'),
      messageItem('user', [{ type: 'input_text', text: '<skill>\n# Review skill\nDo the steps…\n</skill>' }], '2026-06-12T10:00:01Z'),
      messageItem('assistant', [{ type: 'output_text', text: 'Review complete: two findings.' }], '2026-06-12T10:00:30Z'),
    ]);

    const turns = envelopeParser.parseTurns(content);

    expect(turns).toHaveLength(1);
    expect(turns[0].prompt).toBe('Run the review skill on this diff');
    expect(turns[0].aiResponse).toBe('Review complete: two findings.');
  });
});
