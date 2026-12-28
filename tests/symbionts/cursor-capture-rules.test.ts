import { describe, it, expect } from 'bun:test';
import { loadManifests } from '@myco/symbionts/detect.js';
import { evaluateUserPromptRules } from '@myco/hooks/capture-rules.js';
import { cursorAdapter } from '@myco/symbionts/cursor.js';

/**
 * Integration test that exercises the REAL cursor.yaml manifest through the
 * Zod schema and the user-prompt rule evaluator — the `<user_query>`
 * envelope strip end to end.
 *
 * New Cursor app payloads (observed live 2026-06-11, smoke session
 * 64465029-53bf-43c2-bb6a-aea6627f56f4) wrap the user's text in
 * `<user_query>\n…\n</user_query>`. The manifest rule strips the envelope
 * so the stored prompt is the user's verbatim text. Guards against a YAML
 * edit silently breaking the rule.
 */
describe('cursor.yaml capture rules', () => {
  it('strips the envelope from the exact smoke-run payload shape', () => {
    const inner = "This repo is myco's capture pipeline project. Read the file README.md and tell me its first heading, then write a new file /tmp/smoke-v2-cursor.txt containing exactly: smoke-v2 cursor verified";
    const result = evaluateUserPromptRules(loadManifests(), 'cursor', {
      prompt: `<user_query>\n${inner}\n</user_query>`,
    });
    expect(result.action).toBe('rewrite');
    expect((result as { prompt: string }).prompt).toBe(inner);
  });
});

// Cursor's JSONL transcript embeds literal `[REDACTED]` blocks for intermediate
// tool-reasoning / thinking turns. These MUST NOT leak into response_summary.

describe('cursorAdapter.parseTurns — [REDACTED] handling', () => {
  function build(lines: Array<Record<string, unknown>>): string {
    return lines.map((l) => JSON.stringify(l)).join('\n');
  }

  it('preserves substantive text fragments across multiple assistant entries, stripping interleaved [REDACTED] scratch', () => {
    // Real Cursor transcript shape: assistant entries appear line-by-line in a
    // multi-step turn (text → tool → text → tool → text). Before the
    // parser-concat fix the response was overwritten per entry so only the
    // trailing fragment survived; with concat both substantive fragments are
    // kept, and the redaction strip removes the [REDACTED] markers + collapses
    // the empty middle so the captured summary reads naturally.
    const content = build([
      { role: 'user', message: { content: [{ type: 'text', text: 'tell me about X' }] } },
      {
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Gathering info.\n\n[REDACTED]' },
            { type: 'tool_use', name: 'Shell', input: {} },
          ],
        },
      },
      {
        role: 'assistant',
        message: { content: [{ type: 'text', text: '[REDACTED]' }] },
      },
      {
        role: 'assistant',
        message: { content: [{ type: 'text', text: 'Here is the answer.' }] },
      },
    ]);
    const turns = cursorAdapter.parseTurns(content);
    expect(turns).toHaveLength(1);
    expect(turns[0].aiResponse).toBe('Gathering info.\nHere is the answer.');
  });
});
