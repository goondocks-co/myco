import { describe, it, expect } from 'bun:test';
import {
  evaluateUserPromptRules,
  evaluateSessionStartRules,
  resolveSubagentThread,
  type UserPromptRuleContext,
} from '@myco/hooks/capture-rules.js';
import type { SymbiontManifest } from '@myco/symbionts/manifest-schema.js';

/**
 * Minimal manifest factory — only the fields the evaluator actually reads.
 * Using `as unknown as SymbiontManifest` keeps the test focused on rule
 * behavior rather than the surrounding manifest shape.
 */
function manifestWithRules(name: string, rules: unknown[]): SymbiontManifest {
  return {
    name,
    displayName: name,
    binary: name,
    configDir: `.${name}`,
    pluginRootEnvVar: `${name.toUpperCase()}_PLUGIN_ROOT`,
    hookFields: {
      sessionId: 'session_id',
      transcriptPath: 'transcript_path',
      lastResponse: 'last_assistant_message',
      prompt: 'prompt',
      toolName: 'tool_name',
      toolInput: 'tool_input',
      toolOutput: 'tool_output',
    },
    capture: { planDirs: [], rules: rules as never },
  } as unknown as SymbiontManifest;
}

/** Helper — build a context with defaults, override only what the test cares about. */
function ctx(partial: Partial<UserPromptRuleContext> = {}): UserPromptRuleContext {
  return {
    prompt: partial.prompt ?? 'default prompt text',
    transcriptPath: partial.transcriptPath,
    transcriptMeta: partial.transcriptMeta,
  };
}

describe('evaluateUserPromptRules', () => {
  describe('structural condition: transcript_path_missing', () => {
    const missingRule = manifestWithRules('codex', [
      {
        event: 'user_prompt',
        scope: 'any_agent',
        when: { transcript_path_missing: true },
        action: 'drop',
        reason: 'ephemeral-sub-invocation',
        trim: true,
      },
    ]);

    it('drops when transcript_path is undefined', () => {
      const result = evaluateUserPromptRules([missingRule], 'codex', ctx({ prompt: 'anything' }));
      expect(result).toEqual({ action: 'drop', reason: 'ephemeral-sub-invocation' });
    });

    it('does NOT drop when transcript_path is populated', () => {
      const result = evaluateUserPromptRules(
        [missingRule],
        'codex',
        ctx({
          prompt: 'anything',
          transcriptPath: '/Users/me/.codex/sessions/2026/04/11/rollout-abc.jsonl',
        }),
      );
      expect(result).toEqual({ action: 'pass', prompt: 'anything' });
    });
  });
});

describe('transcript_meta_field_exists condition', () => {
  const subagentRule = manifestWithRules('codex', [
    {
      event: 'session_start',
      scope: 'this_agent',
      when: { transcript_meta_field_exists: 'source.subagent' },
      action: 'drop',
      reason: 'subagent-thread-spawn',
      trim: true,
    },
  ]);

  const subagentMeta = {
    source: { subagent: { thread_spawn: { parent_thread_id: 'abc', depth: 1 } } },
  };
  const userMeta = { source: 'vscode' };

  describe('evaluateSessionStartRules', () => {
    it('drops when the meta field exists (sub-agent session)', () => {
      const result = evaluateSessionStartRules([subagentRule], 'codex', {
        transcriptPath: '/some/path.jsonl',
        transcriptMeta: subagentMeta,
      });
      expect(result).toEqual({ action: 'drop', reason: 'subagent-thread-spawn' });
    });

    it('passes when the meta field does not exist (user session)', () => {
      const result = evaluateSessionStartRules([subagentRule], 'codex', {
        transcriptPath: '/some/path.jsonl',
        transcriptMeta: userMeta,
      });
      expect(result).toEqual({ action: 'pass' });
    });
  });
});

describe('rewrite_prompt with strip_envelope', () => {
  const envelopeRule = manifestWithRules('cursor', [
    {
      event: 'user_prompt',
      scope: 'this_agent',
      when: { prompt_starts_with: '<user_query>' },
      action: 'rewrite_prompt',
      strip_envelope: { open: '<user_query>', close: '</user_query>' },
      reason: 'strip Cursor user_query envelope',
      trim: true,
    },
  ]);

  // The exact wrapped shape stored by the 2026-06-11 Cursor smoke session
  // (64465029…): open tag, newline, verbatim text, newline, close tag.
  const inner = 'This repo is myco’s capture pipeline project. Read the file README.md and tell me its first heading, then write a new file /tmp/smoke-v2-cursor.txt containing exactly: smoke-v2 cursor verified';
  const wrapped = `<user_query>\n${inner}\n</user_query>`;

  it('strips the envelope and keeps the inner text verbatim', () => {
    const result = evaluateUserPromptRules([envelopeRule], 'cursor', ctx({ prompt: wrapped }));
    expect(result).toEqual({
      action: 'rewrite',
      prompt: inner,
      reason: 'strip Cursor user_query envelope',
    });
  });
});

describe('structural envelope predicates — fail-safe classifier', () => {
  it('a human prompt merely mentioning <tag> stays human under the fail-safe', () => {
    const manifests = [{ name: 'x', capture: { rules: [
      { event: 'user_prompt', scope: 'this_agent', when: { prompt_is_enclosing_envelope: true }, action: 'classify', set_origin: 'system' },
    ] } }] as any;
    const d = evaluateUserPromptRules(manifests, 'x', { prompt: 'why does <div> break here? explain.' });
    expect(d).toEqual({ action: 'pass', prompt: 'why does <div> break here? explain.' });
  });
});

// Regression coverage for the real claude-code manifest (via the generated
// hook config, not a synthetic stand-in). The renamed `<agent-message
// from="…">` envelope (successor to `<teammate-message>`) previously matched
// no `prompt_starts_with` rule and fell through to `pass` with the default
// 'human' origin — a real teammate report leaking into the Sessions UI as a
// human prompt. Structural `prompt_envelope_tag_in` classification plus the
// `prompt_is_enclosing_envelope` fail-safe closes that gap for any future
// rename too.
describe('claude-code manifest — structural envelope classification (real config)', () => {
  // A populated transcriptPath is required in every case here: with it
  // missing/undefined, codex's own `any_agent`-scoped ephemeral-sub-invocation
  // rule (packages/myco/src/symbionts/manifests/codex.yaml Layer 2) fires
  // first, because `claude-code` is DEFAULT_SYMBIONT_NAME and that rule's
  // scope crosses manifest boundaries specifically for the default agent.
  const transcriptPath = '/Users/me/.claude/projects/foo/transcript.jsonl';

  it('claude <agent-message from=…> classifies agent_dispatch (the leak)', () => {
    const d = evaluateUserPromptRules('claude-code', {
      prompt: '<agent-message from="rev-consplan">verdict</agent-message>',
      transcriptPath,
    });
    expect(d).toMatchObject({ origin: 'agent_dispatch' });
  });
  it('claude <task-notification> stays system (origin preserved)', () => {
    const d = evaluateUserPromptRules('claude-code', {
      prompt: '<task-notification>done</task-notification>',
      transcriptPath,
    });
    expect(d).toMatchObject({ origin: 'system' });
  });
});

// Same regression shape for codex: the `<subagent_notification>` classify
// rule must still tag agent_dispatch, the AGENTS.md drop and file-preamble
// rewrite must still run ahead of the fail-safe, and an unrecognized
// whole-message envelope must fall through to the system fail-safe rather
// than leaking as a human prompt.
describe('codex manifest — structural envelope classification (real config)', () => {
  // A populated transcriptPath is required here too: codex's own Layer 2
  // ephemeral-sub-invocation rule (transcript_path_missing: true) applies
  // whenever owningAgent === detectedAgent, regardless of its any_agent
  // scope, and would otherwise drop every case below before reaching the
  // classify/drop/rewrite rules under test.
  const transcriptPath = '/Users/me/.codex/sessions/2026/04/11/rollout-abc.jsonl';

  it('codex <subagent_notification> classifies agent_dispatch', () => {
    const d = evaluateUserPromptRules('codex', {
      prompt: '<subagent_notification>done</subagent_notification>',
      transcriptPath,
    });
    expect(d).toMatchObject({ origin: 'agent_dispatch' });
  });
  it('codex AGENTS.md injection still drops (drop wins, ordered first)', () => {
    const d = evaluateUserPromptRules('codex', { prompt: '# AGENTS.md instructions\n...', transcriptPath });
    expect(d).toEqual({ action: 'drop', reason: 'agents-md-context-injection' });
  });
});

// resolveSubagentThread reads the generated HOOK_CONFIG's
// subagentParentPath/subagentThreadIdPath/subagentLabelPath for the
// detected agent — real config (via `npm run codegen`), not a hand-built
// manifest, so this also exercises the codex.yaml declarations directly.
// Meta shape below is the real session_meta.payload observed on a live
// child rollout (rollout-2026-07-12T14-51-20-019f57ab-…jsonl):
// `payload.id` matches the filename UUID, `payload.source.subagent.
// thread_spawn.parent_thread_id` is the parent thread, and `agent_nickname`/
// `agent_path` live on the same thread_spawn object.
describe('resolveSubagentThread', () => {
  it('resolves parent/thread/label from codex-shaped meta', () => {
    const meta = {
      id: '019f57ab-6e01-7700-a829-6ea63d50cdc1',
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: '019f4cc0-be39-70d2-829d-bb92981279ab',
            depth: 1,
            agent_path: '/root/task_6_reviewer',
            agent_nickname: 'Peirce',
            agent_role: null,
          },
        },
      },
    };
    expect(resolveSubagentThread('codex', meta)).toEqual({
      parentSessionId: '019f4cc0-be39-70d2-829d-bb92981279ab',
      threadId: '019f57ab-6e01-7700-a829-6ea63d50cdc1',
      threadLabel: 'Peirce',
    });
  });
});
