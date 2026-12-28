import { describe, it, expect } from 'bun:test';
import { windsurfAdapter } from '@myco/symbionts/windsurf.js';

// Transcript step shape: https://docs.windsurf.com/de/windsurf/cascade/hooks#post_cascade_response_with_transcript
/** Build a JSONL string from an array of objects. */
function toJsonl(entries: Record<string, unknown>[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n');
}

describe('windsurfAdapter', () => {
  describe('parseTurns', () => {
    it('parses user_input and planner_response entries', () => {
      const content = toJsonl([
        { type: 'user_input', user_response: 'Fix the login bug' },
        { type: 'planner_response', response: 'I will fix the login handler.' },
      ]);

      const turns = windsurfAdapter.parseTurns(content);
      expect(turns).toHaveLength(1);
      expect(turns[0].prompt).toBe('Fix the login bug');
      expect(turns[0].aiResponse).toBe('I will fix the login handler.');
      expect(turns[0].toolCount).toBe(0);
    });
  });
});
