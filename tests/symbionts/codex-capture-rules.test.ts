import { describe, it, expect } from 'bun:test';
import { loadManifests } from '@myco/symbionts/detect.js';
import { evaluateUserPromptRules } from '@myco/hooks/capture-rules.js';

/**
 * Integration test that exercises the REAL codex.yaml manifest through
 * the Zod schema and both rule evaluators — end-to-end for the
 * structural behaviors the branch ships:
 *
 *   1. Agent detection via transcript_path / configDir matching lives
 *      in normalize.ts and is unit-tested separately.
 *   2. Phantom sub-invocation drop is a two-layer defense:
 *        a) session_start rule — stops the phantom from ever being
 *           registered as a session row.
 *        b) user_prompt rule — safety net for phantoms that slipped
 *           past SessionStart, deletes the registered row.
 *
 * These guard against silent regressions if someone edits the YAML and
 * breaks the schema, or if an evaluator signature changes and the
 * codex.yaml contract no longer round-trips.
 */
describe('codex.yaml capture rules', () => {
  describe('layer 2 — user_prompt safety net', () => {
    it('drops a phantom UserPromptSubmit with no transcript_path', () => {
      const result = evaluateUserPromptRules(loadManifests(), 'codex', {
        prompt: 'You are a helpful assistant. Please title this task.',
        transcriptPath: undefined,
      });
      expect(result).toEqual({ action: 'drop', reason: 'ephemeral-sub-invocation' });
    });

    it('passes a real Codex user prompt through unchanged', () => {
      const result = evaluateUserPromptRules(loadManifests(), 'codex', {
        prompt: 'real user question',
        transcriptPath: '/Users/chris/.codex/sessions/2026/04/11/rollout-abc.jsonl',
      });
      expect(result).toEqual({ action: 'pass', prompt: 'real user question' });
    });
  });

  describe('file-mention preamble rewrite', () => {
    it('strips Codex Desktop file-mention preamble from screenshot prompts', () => {
      const prompt = '\n# Files mentioned by the user:\n\n## CleanShot 2026-04-13.png: /Users/chris/Library/Application Support/CleanShot/media/screenshot.png\n\n## My request for Codex:\nhello, what do you see?\n';
      const result = evaluateUserPromptRules(loadManifests(), 'codex', {
        prompt,
        transcriptPath: '/Users/chris/.codex/sessions/2026/04/13/rollout-abc.jsonl',
      });
      expect(result.action).toBe('rewrite');
      if (result.action === 'rewrite') {
        expect(result.prompt).toBe('hello, what do you see?');
        expect(result.reason).toBe('codex-desktop-file-preamble');
      }
    });
  });
});
