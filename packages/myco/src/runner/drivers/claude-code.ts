import { harnessStopFields } from '@goondocks/myco-shared/run-text';
import { sourceToolAllows } from './source-access.js';
import { startClaudeSource } from './claude-source-permission.js';
import { ClaudeAccounting } from './claude-accounting.js';
/**
 * Claude Code, driven natively.
 *
 * `--output-format stream-json` requires `--verbose` in print mode, and
 * `--strict-mcp-config` makes the run's own configuration the only source of
 * tools. `--bare` is not passed: it skips keychain reads, which is where this
 * harness keeps its login on macOS, so a run under it fails to authenticate on
 * a machine where the harness is logged in.
 *
 * Two shapes in this stream need care. The terminal `result` line carries
 * `structured_output` as a key that is present and null on an ordinary success,
 * so a reader that checks for the key rather than the value reads a value that
 * is not there. And a failed turn is reported in-band on an `assistant` line
 * with an `error` field while the process exits non-zero and still writes a
 * well-formed `result`; both are read.
 */
import { harnessById } from '../harnesses.js';
import { type Driver, type Launch, type LaunchSpec, type RunEvent, type RunSpec, type StopReason } from '../events.js';
import { runGrant, grantsWhole } from './grant.js';
import { jsonLines, launchEnvironment, recordOf, startHarness, stringOf } from './stream.js';

const STOP: Readonly<Record<string, StopReason>> = {
  end_turn: 'end_turn',
  max_tokens: 'max_tokens',
  max_turns: 'max_turn_requests',
  refusal: 'refusal',
  cancelled: 'cancelled',
  pause_turn: 'end_turn',
  stop_sequence: 'end_turn',
  tool_use: 'end_turn',
};

const ERROR_TERMINAL_REASONS = new Set([
  'blocking_limit', 'rapid_refill_breaker', 'prompt_too_long', 'image_error', 'model_error', 'api_error',
  'malformed_tool_use_exhausted', 'aborted_streaming', 'aborted_tools', 'max_turns', 'budget_exhausted',
  'structured_output_retry_exhausted', 'tool_deferred_unavailable', 'turn_setup_failed',
]);

/**
 * The permissions a run holds, pinned rather than inherited.
 *
 * There is nobody at a terminal to answer a permission prompt, so nobody is
 * declared to answer one and every tool that would have asked is refused. The
 * mode is the asking one, so the machine's own `bypassPermissions` or `auto`
 * does not reach a queued run. What the run may call is its grant
 * (`grantOf`), passed as `--allowedTools`.
 */
export const RUN_PERMISSIONS: readonly string[] = ['--permission-mode', 'manual', '--permission-prompts', 'none'];

/**
 * Removes the harness's own tools from what its model is offered, leaving the run's server. The asking mode does not ask
 * before a read: without this a model can read the run's directory, its credential included, with no rule granting it.
 */
const NO_HARNESS_TOOLS: readonly string[] = ['--tools', ''];

/**
 * The variable naming a script this harness sources before every shell
 * command, after the snapshot of the user's shell configuration, which sets
 * PATH as that configuration does.
 */
const SHELL_SETUP_VARIABLE = 'CLAUDE_ENV_FILE';
const INHERITED_CREDENTIAL_OVERRIDES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

/** A message's content blocks. */
function blocksOf(message: Record<string, unknown> | null): Record<string, unknown>[] {
  const content = message?.content;
  return Array.isArray(content) ? content.map(recordOf).filter((b): b is Record<string, unknown> => b !== null) : [];
}

/** What a call's result block says, from its text or its text blocks. */
function resultText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = content.map(recordOf).flatMap((block) => (block !== null && stringOf(block.type) === 'text' ? [stringOf(block.text)] : [])).filter((t): t is string => t !== null);
  return texts.length === 0 ? null : texts.join('\n');
}

/** A failed shell call's result opens with its exit code on a line of its own; what the command said follows it. */
const EXIT_CODE_LINE = /^Exit code (\d+)\r?\n/;
/** A shell call the harness stopped for running too long opens its result so. */
const TIMED_OUT = /^Command timed out\b/;

/** Whether a failed call's result says the harness stopped it for running too long; nothing else of it is read. */
const timedOutOf = (content: unknown): boolean => TIMED_OUT.test(resultText(content) ?? '');

/** A failed shell call's exit code, from the line its result opens with; undefined for any other result. */
function exitCodeOf(content: unknown): number | undefined {
  const said = resultText(content);
  const exit = said === null ? null : EXIT_CODE_LINE.exec(said);
  return exit === null ? undefined : Number(exit[1]);
}

/** A stream line's shape: its type, and its subtype where it carries one. */
const shapeOf = (line: Record<string, unknown>): string => {
  const subtype = stringOf(line.subtype);
  return `${stringOf(line.type) ?? 'untyped'}${subtype === null ? '' : `/${subtype}`}`;
};

/** The fields a call event carries where the harness gave them: its id. */
const callOf = (id: string | null): { callId?: string } => (id === null ? {} : { callId: id });

/** The calls a turn's result says were refused: the tool each named, and its call id where it carries one. */
function refusalsOf(result: Record<string, unknown>): { tool: string; id: string | null; input: Record<string, unknown> | null }[] {
  const denials = Array.isArray(result.permission_denials) ? result.permission_denials : [];
  return denials.flatMap((d) => {
    const denial = recordOf(d);
    const tool = stringOf(denial?.tool_name);
    return tool === null ? [] : [{ tool, id: stringOf(denial?.tool_use_id), input: recordOf(denial?.tool_input) }];
  });
}

/**
 * The Deployment's credential where it handed one, and none of the machine's variables that would pick another
 * model, provider or credential than the run's.
 */
function claudeLaunch(spec: LaunchSpec): Launch {
  return {
    program: { command: harnessById('claude-code')!.binary },
    env: { ...spec.credentialEnv },
    omitInherited: [...(harnessById('claude-code')!.omitInherited ?? []), ...(Object.keys(spec.credentialEnv).length > 0 ? INHERITED_CREDENTIAL_OVERRIDES : [])],
  };
}

export const claudeCodeDriver: Driver = {
  id: 'claude-code',
  launch: claudeLaunch,
  async *run(spec: RunSpec, signal: AbortSignal): AsyncIterable<RunEvent> {
    if (spec.singleAnswer && spec.sourceReadOnly) throw new Error('An answer-only run cannot read source.');
    const harness = harnessById('claude-code')!;
    const isolation = harness.isolation.kind === 'flag' ? harness.isolation.args : [];
    const permissions = runGrant(spec, harness);
    const { rules: grant, env, shellSetup } = permissions;
    const launch = claudeLaunch(spec);
    const omitInherited = launch.omitInherited;
    const harnessEnv = { ...launch.env, ...env, ...(spec.singleAnswer ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : {}), ...(shellSetup === null ? {} : { [SHELL_SETUP_VARIABLE]: shellSetup }) };
    const started = permissions.source === null ? startHarness(launch.program.command, [
      '-p',
      ...(spec.profile === undefined ? [] : ['--model', spec.profile.model, ...(spec.profile.effort === null ? [] : ['--effort', spec.profile.effort])]),
      '--setting-sources', spec.singleAnswer ? '' : 'project,local',
      ...(spec.singleAnswer ? ['--disable-slash-commands', '--system-prompt', 'You maintain project memory. Follow the task prompt and use only its answer tool.'] : []),
      '--no-session-persistence',
      '--output-format', 'stream-json',
      '--verbose',
      '--mcp-config', spec.mcpConfigPath,
      ...isolation,
      ...(spec.serverToolsOnly === true || spec.singleAnswer === true ? NO_HARNESS_TOOLS : []),
      ...RUN_PERMISSIONS,
      '--allowedTools', ...grant,
    ], { prompt: spec.prompt, cwd: spec.scratchDir, env: harnessEnv, signal, omitInherited }) : await startClaudeSource(spec, permissions, launchEnvironment(harnessEnv, omitInherited), signal);

    try {
      const accountingEnv = launchEnvironment({ ...launch.env, ...env }, omitInherited);
      const accounting = new ClaudeAccounting(harness, accountingEnv);
      let ended = false;
      let assistantError: string | null = null;
      /** The error code of the last request the harness retried, which is what its exit says nothing else about. */
      let retried: string | null = null;
      /** The tool each call id named, so a result can be read back as that call's outcome. */
      const calls = new Map<string, string>();
      /** Calls whose outcome has been reported: the harness reports a refusal on a system line, on the call's result and on the turn's result. */
      const reported = new Set<string>();
      /** Whether this is the first report of a call's outcome, recording it; a call with no id cannot be matched, so each of its reports is its own. */
      const firstReport = (id: string | null): boolean => {
        if (id === null) return true;
        if (reported.has(id)) return false;
        reported.add(id);
        return true;
      };
      for await (const line of jsonLines(started.lines)) {
        const type = stringOf(line.type);
        if (type === 'system' && stringOf(line.subtype) === 'init') {
          yield { kind: 'started', harness: harness.id, sessionId: stringOf(line.session_id) };
          yield* accounting.events(line);
        } else if (type === 'system' && stringOf(line.subtype) === 'permission_denied') {
          const id = stringOf(line.tool_use_id);
          if (firstReport(id)) yield { kind: 'tool_call', name: stringOf(line.tool_name) ?? 'tool', status: 'error', refused: true, ...callOf(id) };
        } else if (type === 'assistant') {
          // An in-band error carries its code, and on a request the harness gave up on, the harness's own words for it.
          const failed = stringOf(line.error);
          if (failed !== null) assistantError ??= line.is_api_error_message === true ? [failed, ...blocksOf(recordOf(line.message)).map((block) => stringOf(block.text)).filter((text): text is string => text !== null)].join(': ') : failed;
          yield* accounting.events(line);
          for (const block of blocksOf(recordOf(line.message))) {
            const kind = stringOf(block.type);
            if (kind === 'text') {
              const said = stringOf(block.text);
              if (said !== null) yield { kind: 'message', role: 'assistant', text: said };
            } else if (kind === 'tool_use') {
              const name = stringOf(block.name) ?? 'tool';
              const id = stringOf(block.id);
              const input = recordOf(block.input);
              if (id !== null) calls.set(id, name);
              yield { kind: 'tool_call', name, status: 'started', ...callOf(id), ...(input === null ? {} : { input }) };
            }
          }
        } else if (type === 'user') {
          for (const block of blocksOf(recordOf(line.message))) {
            if (stringOf(block.type) !== 'tool_result') continue;
            const id = stringOf(block.tool_use_id);
            if (!firstReport(id)) continue;
            const name = (id === null ? undefined : calls.get(id)) ?? 'tool';
            if (block.is_error !== true) { yield { kind: 'tool_call', name, status: 'ok', ...callOf(id) }; continue; }
            const exitCode = exitCodeOf(block.content);
            yield { kind: 'tool_call', name, status: 'error', ...callOf(id), ...(exitCode === undefined ? {} : { exitCode }), ...(timedOutOf(block.content) ? { timedOut: true as const } : {}) };
          }
        } else if (type === 'result') {
          yield* accounting.events(line);
          ended = true;
          // A refused call outside the grant is the harness keeping the run to
          // its tools, and is reported as that call's failure. A refusal of a
          // granted tool is the run kept from its own work, and ends the run.
          // File calls are classified by their physical targets; shell rules
          // leave argument refusals to the run's Git boundary.
          const refusals = refusalsOf(line);
          for (const { tool, id } of refusals) {
            if (firstReport(id)) yield { kind: 'tool_call', name: tool, status: 'error', refused: true, ...callOf(id) };
          }
          const refused = refusals.filter(({ tool, input }) => grantsWhole(grant, tool) || (permissions.source !== null && sourceToolAllows(permissions.source, tool, input ?? {}))).map(({ tool }) => tool);
          if (refused.length > 0) {
            const names = [...new Set(refused)];
            yield { kind: 'ended', stop: 'error', detail: `permission refused for ${names.join(', ')}`, code: 'permission_refused', names };
            break;
          }
          const subtype = stringOf(line.subtype);
          const terminal = stringOf(line.terminal_reason);
          const stop = line.is_error === true || subtype?.startsWith('error_') === true || (terminal !== null && ERROR_TERMINAL_REASONS.has(terminal)) ? 'error'
            : subtype === 'success' ? 'end_turn'
              : terminal === 'completed' ? 'end_turn' : STOP[stringOf(line.stop_reason) ?? ''] ?? 'error';
          const fields = harnessStopFields(line);
          yield { kind: 'ended', stop, detail: assistantError ?? (stop === 'error' ? terminal ?? subtype : null), ...(stop === 'error' && fields !== undefined ? { fields } : {}) };
        } else {
          if (type === 'system' && stringOf(line.subtype) === 'api_retry') retried = stringOf(line.error) ?? retried;
          yield { kind: 'unrecognized', shape: shapeOf(line) };
        }

      }
      const code = await started.exit;
      if (!ended) {
        const retrying = retried === null ? '' : ` after retrying on ${retried}`;
        const exitSignal = started.signal();
        yield { kind: 'ended', stop: 'error', detail: assistantError ?? `the harness wrote no result and exited ${code}${retrying}: ${started.errorText()}`, exitCode: code, ...(exitSignal === null ? {} : { signal: exitSignal }) };
      }
    } finally { await started.dispose(); }
  },
};
