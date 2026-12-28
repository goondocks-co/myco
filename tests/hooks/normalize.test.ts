import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { normalizeHookInput } from '@myco/hooks/normalize.js';
import { BUNDLED_MANIFESTS } from '@myco/symbionts/manifests.generated.js';

// Normalization reads the build-time generated hook config; mock it with a
// mutable table so each test declares exactly the symbionts it needs.
const HOOK_CONFIG: Record<string, unknown> = {};
await mock.module('@myco/hooks/hook-config.generated.js', () => ({ HOOK_CONFIG }));

interface TestSymbiont {
  name: string;
  configDir: string;
  pluginRootEnvVar: string;
  hookFields: Record<string, unknown>;
  promptIdentity?: Record<string, unknown>;
}

/** Replace the mocked generated config with entries for the given symbionts. */
function setHookConfig(symbionts: TestSymbiont[]): void {
  for (const key of Object.keys(HOOK_CONFIG)) delete HOOK_CONFIG[key];
  for (const m of symbionts) {
    HOOK_CONFIG[m.name] = {
      pluginRootEnvVar: m.pluginRootEnvVar,
      configDir: m.configDir,
      hookFields: m.hookFields,
      hookEvents: {},
      planDirs: [],
      planTags: [],
      capabilities: { preToolUseInjection: false, sessionStartInjection: false, subagentStartInjection: false },
      promptIdentity: m.promptIdentity ?? { kind: 'hook-owned', scheme: 'hook-mint-v1' },
    };
  }
}

const FIELDS = {
  sessionId: 'session_id',
  transcriptPath: 'transcript_path',
  lastResponse: 'last_assistant_message',
  prompt: 'prompt',
  toolName: 'tool_name',
  toolInput: 'tool_input',
  toolOutput: ['tool_output', 'tool_response'],
};
const claudeManifest = {
  name: 'claude-code', configDir: '.claude', pluginRootEnvVar: 'CLAUDE_PLUGIN_ROOT', hookFields: FIELDS,
  promptIdentity: { kind: 'harness-key', scheme: 'claude-v1', hookKey: 'prompt_id', transcriptKey: 'promptId' },
};
const codexManifest = { name: 'codex', configDir: '.codex', pluginRootEnvVar: 'CODEX_PLUGIN_ROOT', hookFields: FIELDS };
const windsurfManifest = { name: 'windsurf', configDir: '.windsurf', pluginRootEnvVar: 'WINDSURF_PLUGIN_ROOT', hookFields: { ...FIELDS, sessionId: 'trajectory_id' } };
const geminiManifest = { name: 'gemini', configDir: '.gemini', pluginRootEnvVar: 'GEMINI_PLUGIN_ROOT', hookFields: { ...FIELDS, sessionIdEnv: 'GEMINI_SESSION_ID' } };
const cursorManifest = {
  name: 'cursor', configDir: '.cursor', pluginRootEnvVar: 'CURSOR_PLUGIN_ROOT',
  hookFields: {
    ...FIELDS,
    sessionId: ['conversation_id', 'session_id'],
    // Where Cursor's own manifest says its transcript path holds the session id.
    sessionIdFromTranscriptPath: BUNDLED_MANIFESTS.find((m) => m.name === 'cursor')!.hookFields.sessionIdFromTranscriptPath,
  },
};

const ENV_SIGNALS = ['MYCO_SESSION_ID', 'CLAUDE_PLUGIN_ROOT', 'CODEX_PLUGIN_ROOT', 'GEMINI_SESSION_ID', 'WINDSURF_PLUGIN_ROOT', 'CURSOR_PLUGIN_ROOT'];
const originalArgv = process.argv;
/** A hook process whose command names `harness`, or none. */
const named = (harness?: string): void => {
  process.argv = ['node', 'myco', 'hook', 'session-start', ...(harness === undefined ? [] : ['--symbiont', harness])];
};

describe('normalizeHookInput', () => {
  beforeEach(() => {
    setHookConfig([claudeManifest, codexManifest, windsurfManifest, geminiManifest, cursorManifest]);
    for (const name of ENV_SIGNALS) delete process.env[name];
  });
  afterEach(() => {
    process.argv = originalArgv;
    for (const name of ENV_SIGNALS) delete process.env[name];
  });

  describe('the harness a hook runs for', () => {
    it('is the one its command names', () => {
      named('codex');
      expect(normalizeHookInput({ session_id: 'abc' }).agent).toBe('codex');
    });
  });

  describe('field mapping, from the named harness\'s manifest', () => {
    it('maps the session, transcript, response, prompt and tool fields', () => {
      named('claude-code');
      const raw = { session_id: 's1', transcript_path: '/t', last_assistant_message: 'r', prompt: 'p', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_output: 'out', custom: 'v' };
      expect(normalizeHookInput(raw)).toEqual({
        agent: 'claude-code', sessionId: 's1', transcriptPath: '/t', lastResponse: 'r', prompt: 'p', toolName: 'Bash', toolInput: { command: 'ls' }, toolOutput: 'out', raw,
      });
    });

    it('maps trajectory_id to sessionId for Windsurf, and fabricates none for an empty payload', () => {
      named('windsurf');
      expect(normalizeHookInput({ trajectory_id: 'traj-42' }).sessionId).toBe('traj-42');
      expect(normalizeHookInput({ prompt: 'x' })).toMatchObject({ agent: 'windsurf', sessionId: undefined });
    });

    it('derives Cursor\'s session id from its transcript path where the payload carries none', () => {
      named('cursor');
      expect(normalizeHookInput({
        transcript_path: '/Users/chris/.Cursor/projects/Users-chris-Repos-myco/agent-transcripts/94f4087c-1121-463e-bc1b-9d5248e48d27/94f4087c-1121-463e-bc1b-9d5248e48d27.jsonl',
      }).sessionId).toBe('94f4087c-1121-463e-bc1b-9d5248e48d27');
      // The flat layout, on Windows too.
      expect(normalizeHookInput({ transcript_path: 'C:\\Users\\chris\\.cursor\\projects\\x\\agent-transcripts\\abc-123.txt' }).sessionId).toBe('abc-123');
      expect(normalizeHookInput({ transcript_path: '/fixture/not-a-cursor-transcript.jsonl' }).sessionId).toBeUndefined();
    });
  });
});
