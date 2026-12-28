import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { vi } from '../helpers/vi-shim.js';
import { writeHookResponse } from '@myco/hooks/response.js';

describe('writeHookResponse (manifest-driven)', () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let captured: string;

  beforeEach(() => {
    captured = '';
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      captured += chunk.toString();
      return true;
    });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
  });

  describe('cursor (declares format: json)', () => {
    it('emits {} for an empty response (valid JSON — avoids the "invalid JSON" failure)', () => {
      writeHookResponse('cursor', 'stop');
      expect(captured).toBe('{}');
      expect(() => JSON.parse(captured)).not.toThrow();
    });
  });

  describe('claude-code / codex / windsurf hook response shapes', () => {
    it('emits UserPromptSubmit additionalContext as plain text for Claude Code', () => {
      writeHookResponse('claude-code', 'user-prompt-submit', { additionalContext: 'inject this' });
      expect(captured).toBe('inject this');
    });
  });

  it('returns CLI post-tool context in Copilot\'s documented flat output', () => {
    // https://docs.github.com/en/copilot/reference/hooks-reference#posttooluse-output
    writeHookResponse('copilot', 'post-tool-use', { additionalContext: 'memory' });
    expect(JSON.parse(captured)).toEqual({ additionalContext: 'memory' });
  });

  describe('subagent-start envelope is capability-driven', () => {
    it('Claude Code emits SubagentStart context in hookSpecificOutput JSON', () => {
      writeHookResponse('claude-code', 'subagent-start', { additionalContext: 'myco primer' });
      expect(JSON.parse(captured)).toEqual({
        hookSpecificOutput: {
          hookEventName: 'SubagentStart',
          additionalContext: 'myco primer',
        },
      });
    });
  });

  describe('antigravity inject-steps response', () => {
    it('renders multiple additionalSteps as separate injectSteps entries', () => {
      writeHookResponse('antigravity', 'session-start', {
        additionalSteps: ['<cortex>cortex text</cortex>', '<spores>spore text</spores>'],
      });
      const parsed = JSON.parse(captured) as { injectSteps: Array<{ userMessage: string }> };
      expect(parsed.injectSteps).toHaveLength(2);
      expect(parsed.injectSteps[0].userMessage).toBe('<cortex>cortex text</cortex>');
      expect(parsed.injectSteps[1].userMessage).toBe('<spores>spore text</spores>');
    });
  });
});
