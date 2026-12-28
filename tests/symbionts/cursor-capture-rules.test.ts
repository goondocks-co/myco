import { describe, it, expect } from 'bun:test';
import { loadManifests } from '@myco/symbionts/detect.js';
import { evaluateUserPromptRules } from '@myco/hooks/capture-rules.js';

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
