import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { profileWorkerServer } from '../helpers/profile-worker-server.js';
/**
 * Each driver run against its harness's real stream, and the protocol client
 * run against a real peer.
 *
 * The mapping a driver does is the thing under test, so these feed the driver's
 * own code rather than restating the mapping here: a test that re-implements
 * the translation asserts its own arithmetic and passes while the driver is
 * wrong. The native drivers read line-delimited JSON, so a stub binary that
 * writes recorded bytes exercises the whole path; the protocol driver speaks to
 * a peer over pipes, so a peer written here answers it.
 */
import { objectAt } from '../helpers/json-body.js';
import { describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claudeCodeDriver } from '@myco/runner/drivers/claude-code.js';
import { codexDriver, codexDriverWith, RUN_FEATURES_OFF, RUN_PERMISSIONS, type DeveloperDirProbe } from '@myco/runner/drivers/codex.js';
import { discardRunDir, writeRunDir } from '@myco/runner/mcp-config.js';
import { credentialFile, harnessById } from '@myco/runner/harnesses.js';
import { runWorker } from '@myco/runner/loop.js';
import { parse } from 'smol-toml';
import { MCP_SERVER_NAME } from '@myco/runner/mcp-config.js';
import { PROJECT_HEADER, PROTOCOL_HEADER } from '@myco/member/constants.js';
import { stubProfileHarness, PROFILE_STUB_DETECTED, PROFILE_STUB_HARNESS, STUB_PROFILE } from '../helpers/stub-profile-harness.ts';
import { readFileSync } from 'node:fs';
import { runAsking, turnOver, type Channel } from '@myco/runner/drivers/acp.js';
import { type RunTools } from '@myco/runner/drivers/run-tools.js';
import { failedCallsNote, type RunEvent } from '@myco/runner/events.js';
import { type ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import { globalFetchDouble } from '../helpers/global-fetch.js';
import { listingOnly, withRunMcp } from '../helpers/run-mcp-fetch.ts';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { CORPUS, FREE_TEXT } from '../helpers/secret-corpus.ts';

const prompt = '  --synthetic-marker\nπ 🚀\r\n ';
function expectPrivatePrompt(dir: string): void {
  expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe(prompt);
  expect(readFileSync(join(dir, 'argv'), 'utf8')).not.toContain('synthetic-marker');
}

const CONNECTION = { serverUrl: 'https://deployment.example', projectId: 'proj_1', runToken: MYCO_TOKENS.run.format('tok_run_secret'.padEnd(43, 'x')) };

/** A stub on PATH that writes these lines and exits with this status, in place of a harness. */
function stubHarness(name: string, lines: readonly string[], exitCode = 0, recordInput = false): string {
  const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-stub-')));
  const path = join(dir, name);
  const body = lines.map((l) => `printf '%s\\n' ${JSON.stringify(l)}`).join('\n');
  const record = recordInput ? `cat > "${dir}/stdin"\nprintf '%s\\n' "$@" > "${dir}/argv"\n` : '';
  writeFileSync(path, `#!/bin/sh\n${record}${body}\nexit ${exitCode}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return dir;
}

/** A stub on PATH that writes this stream verbatim, read from a file so no line passes through the shell. */
function stubStream(name: string, lines: readonly string[]): string {
  const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-stub-')));
  writeFileSync(join(dir, 'stream.jsonl'), `${lines.join('\n')}\n`);
  writeFileSync(join(dir, name), `#!/bin/sh\ncat "${join(dir, 'stream.jsonl')}"\nexit 0\n`, { mode: 0o755 });
  chmodSync(join(dir, name), 0o755);
  return dir;
}

/** A run's calls as their outcomes, without the facts a step log reads from them (`worker-steps.test.ts` holds those). */
const toolCalls = (events: readonly RunEvent[]): RunEvent[] => events.filter((e) => e.kind === 'tool_call')
  .map(({ callId: _id, category: _category, input: _input, ...call }) => call);

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function runDir(): { scratchDir: string; mcpConfigPath: string } {
  return writeRunDir(removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-run-'))), 'run_1', CONNECTION);
}

/** Where a Mac's command line tools are, which is the developer directory `FAKE_MAC` selects. */
const TOOLS = '/Library/Developer/CommandLineTools';

/** The user a fake Mac's worker runs as. */
const WORKER_UID = 501;

/** One path a fake Mac holds: who owns it, its permission bits, and what it is. */
interface FakePath { uid: number; mode: number; kind: 'dir' | 'file' }

/**
 * A Mac as `activeDeveloperDir` reads one, on any system: `selected` is what
 * `xcode-select -p` names, `paths` what is on disk, `links` where a path
 * physically is. Paths it does not hold are the machine's own, so a real run
 * directory resolves as it does on disk.
 */
function fakeMac(options: { selected?: string | null; paths?: Record<string, FakePath>; links?: Record<string, string>; home?: string; platform?: NodeJS.Platform; uid?: number; closed?: string[] } = {}): DeveloperDirProbe {
  const paths: Record<string, FakePath> = options.paths ?? {
    [TOOLS]: { uid: 0, mode: 0o40755, kind: 'dir' },
    [join(TOOLS, 'usr', 'bin', 'git')]: { uid: 0, mode: 0o100755, kind: 'file' },
  };
  const links = options.links ?? {};
  const home = options.home ?? '/Users/member';
  return {
    platform: options.platform ?? 'darwin',
    select: () => (options.selected === undefined ? TOOLS : options.selected),
    stat: (path) => {
      const found = paths[path];
      return found === undefined ? null : { uid: found.uid, mode: found.mode, directory: found.kind === 'dir', file: found.kind === 'file' };
    },
    realpath: (path) => {
      if (links[path] !== undefined) return links[path]!;
      if (paths[path] !== undefined || path === home) return path;
      return realpathSync(path);
    },
    home,
    uid: options.uid ?? WORKER_UID,
    closed: options.closed ?? [join(home, '.codex'), MYCO_HOME_ELSEWHERE],
  };
}

/** A Myco home outside the user's home, where a fake Mac's worker keeps its own. */
const MYCO_HOME_ELSEWHERE = '/opt/myco/home';

describe('the Claude Code driver', () => {
  const RESULT_SUCCESS = '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","structured_output":null,"total_cost_usd":0.5,"usage":{"input_tokens":10,"output_tokens":2,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}';

  it('pins the run\'s permissions on the command line: the asking mode, with the run\'s own server allowed whole', async () => {
    // A `-p` turn answers every permission prompt with a denial. A machine whose
    // own mode asks would run a harness that calls nothing; a machine whose own
    // mode bypasses would hand a queued run every tool it has. Neither reaches
    // the run: what it may call is exactly its own server.
    const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-stub-')));
    writeFileSync(join(dir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$(dirname "$0")/argv.txt"\nprintf '%s\\n' '${RESULT_SUCCESS}'\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    await collect(claudeCodeDriver.run({ ...runDir(), prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
    const argv = readFileSync(join(dir, 'argv.txt'), 'utf8').split('\n');
    expect(argv.slice(argv.indexOf('--permission-mode'))).toEqual(['--permission-mode', 'manual', '--permission-prompts', 'none', '--allowedTools', `mcp__${MCP_SERVER_NAME}`, '']);
    expect(argv).toContain('--strict-mcp-config');
  });

  it('passes the claimed model and effort to Claude and protects injected OAuth from inherited API credentials', async () => {
    const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-stub-')));
    writeFileSync(join(dir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$(dirname "$0")/argv.txt"\nenv > "$(dirname "$0")/env.txt"\nprintf '%s\\n' '${RESULT_SUCCESS}'\n`, { mode: 0o755 });
    const previousPath = process.env.PATH;
    const operatorOverrides = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_CLIENT_DATA_URL', 'ANTHROPIC_SMALL_FAST_MODEL'];
    const previous = Object.fromEntries(operatorOverrides.map((key) => [key, process.env[key]]));
    process.env.PATH = `${dir}:${previousPath ?? ''}`;
    process.env.ANTHROPIC_API_KEY = 'inherited-api-key';
    process.env.ANTHROPIC_AUTH_TOKEN = 'inherited-auth-token';
    process.env.ANTHROPIC_MODEL = 'opus';
    for (const key of operatorOverrides.slice(3)) process.env[key] = 'operator-override';
    try {
      await collect(claudeCodeDriver.run({
        ...runDir(), prompt: 'do it', credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'injected-oauth' },
        profile: { tier: 'low', model: 'haiku', effort: 'low', sources: { tier: 'task', model: 'default' } },
      }, new AbortController().signal));
      const argv = readFileSync(join(dir, 'argv.txt'), 'utf8').trim().split('\n');
      expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 4)).toEqual(['--model', 'haiku', '--effort', 'low']);
      expect(argv.slice(argv.indexOf('--setting-sources'), argv.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'project,local']);
      expect(argv).toContain('--no-session-persistence');
      const env = readFileSync(join(dir, 'env.txt'), 'utf8');
      expect(env).toContain('CLAUDE_CODE_OAUTH_TOKEN=injected-oauth');
      expect(env).not.toContain('ANTHROPIC_API_KEY=');
      expect(env).not.toContain('ANTHROPIC_AUTH_TOKEN=');
      expect(env).not.toContain('ANTHROPIC_MODEL=');
      for (const key of operatorOverrides.slice(3)) expect(env).not.toContain(`${key}=`);
    } finally {
      if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it('keeps nothing a failed call said or returned: every corpus input as a failed call\'s output leaves no secret in the run\'s note', async () => {
    const inputs = [...CORPUS, ...FREE_TEXT];
    const lines: string[] = ['{"type":"system","subtype":"init","session_id":"sess_9"}'];
    inputs.forEach((leak, i) => {
      const result = i % 3 === 0 ? `Exit code 1\n${leak.command}` : i % 3 === 1 ? leak.command : `Command timed out after 2m\n${leak.command}`;
      const content = i % 2 === 0 ? JSON.stringify(result) : JSON.stringify([{ type: 'text', text: result }]);
      lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `tu_${i}`, name: 'Bash', input: { command: 'ls' } }] } }));
      lines.push(`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_${i}","is_error":true,"content":${content}}]}}`);
    });
    lines.push(RESULT_SUCCESS);
    process.env.PATH = `${stubStream('claude', lines)}:${process.env.PATH ?? ''}`;
    const events = await collect(claudeCodeDriver.run({ ...runDir(), prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
    expect(events.filter((e) => e.kind === 'tool_call' && e.status === 'error')).toHaveLength(inputs.length);
    const note = failedCallsNote(events.map((e) => e)) ?? '';
    const everyNote = inputs.map((_, i) => failedCallsNote(events.filter((e) => e.kind === 'tool_call' && e.callId === `tu_${i}`)) ?? '').join('\n');
    const leaked = inputs.flatMap((leak) => leak.secrets.filter((secret) => note.includes(secret) || everyNote.includes(secret)).map((secret) => `${leak.name}: ${secret}`));
    expect(leaked).toEqual([]);
    expect(everyNote.split('\n').every((line) => /^a call failed or was refused: [A-Za-z0-9_.:/-]+ \((exit code 1|failed|timed out|refused)\)/.test(line))).toBe(true);
  });

  it('reads a turn the harness calls a success while it refused the run\'s tools as a failure naming them', async () => {
    const dir = stubHarness('claude', [
      '{"type":"system","subtype":"init","session_id":"sess_9"}',
      '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1},"permission_denials":[{"tool_name":"mcp__myco__myco_run_sessions","tool_use_id":"tu_1","tool_input":{"op":"material"}},{"tool_name":"mcp__myco__myco_run","tool_use_id":"tu_2","tool_input":{"op":"report"}}]}',
    ]);
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    const events = await collect(claudeCodeDriver.run({ ...runDir(), prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'error', detail: 'permission refused for mcp__myco__myco_run_sessions, mcp__myco__myco_run', code: 'permission_refused', names: ['mcp__myco__myco_run_sessions', 'mcp__myco__myco_run'] });
  });

  it('reads a harness that wrote no result at all as a failure, never as a success', async () => {
    const dir = stubHarness('claude', ['{"type":"system","subtype":"init","session_id":"s"}'], 3);
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    const events = await collect(claudeCodeDriver.run({ ...runDir(), prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
    const last = events.at(-1)!;
    expect(last.kind).toBe('ended');
    if (last.kind === 'ended') { expect(last.stop).toBe('error'); expect(last.detail).toContain('exited 3'); }
  });
});

describe('the Codex driver', () => {
  it('reads an error item as an item and completes the turn anyway', async () => {
    const dir = stubHarness('codex', [
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"item.completed","item":{"id":"i0","type":"error","message":"a tool was unavailable"}}',
      '{"type":"item.completed","item":{"id":"i3","type":"agent_message","text":"done"}}',
      '{"type":"turn.completed","usage":{"input_tokens":28,"output_tokens":5,"cached_input_tokens":14}}',
    ], 0, true);
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    const events = await collect(codexDriver.run({ ...runDir(), prompt, credentialEnv: {} }, new AbortController().signal));
    expectPrivatePrompt(dir);
    // The error item does not end the turn, does not fail the run, and is not
    // a call: a note of the calls that failed would otherwise blame it.
    expect(events.filter((e) => e.kind === 'tool_call')).toEqual([]);
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
    expect(events.find((e) => e.kind === 'usage')).toEqual({ kind: 'usage', inputTokens: 28, outputTokens: 5, cachedTokens: 14, costUsd: null });
  });

  it('reads a failed turn as a failure', async () => {
    const dir = stubHarness('codex', [
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"turn.failed","error":{"message":"the model refused"}}',
    ]);
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    const events = await collect(codexDriver.run({ ...runDir(), prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'error', detail: 'the model refused', fields: { status: 'failed' } });
  });

  it('holds a run to a sandbox of its own, since the harness never asks and the run\'s grant never reaches it', async () => {
    const dir = stubHarness('codex', ['{"type":"turn.completed","usage":{}}']);
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    for (const sourceReadOnly of [true, false]) {
      const run = runDir();
      mkdirSync(join(run.scratchDir, 'repo'));
      await collect(codexDriverWith(fakeMac()).run({ ...run, sourceReadOnly, prompt: 'read source', credentialEnv: {} }, new AbortController().signal));
      const home = join(run.scratchDir, 'codex-home');
      const config = parse(readFileSync(join(home, 'config.toml'), 'utf8')) as Record<string, unknown>;
      // Reads reach the system's minimal set and the run's own directory, and
      // nothing else: not the temporary directories, not the run's
      // configuration home or MCP configuration, which hold its credentials.
      // Writes reach nothing on a source run, and only the run's directory
      // otherwise. A sandbox judges a file by its physical path.
      expect({
        approval: config.approval_policy,
        profile: config.default_permissions,
        permissions: config.permissions,
        sandbox: config.sandbox_mode,
        search: config.web_search,
        loginShell: config.allow_login_shell,
      }).toEqual({
        approval: 'never',
        profile: RUN_PERMISSIONS,
        permissions: {
          [RUN_PERMISSIONS]: {
            filesystem: {
              ':minimal': 'read',
              ':slash_tmp': 'deny',
              ':tmpdir': 'deny',
              // The harness runs a helper of its own program in the sandbox, by the path PATH gave it.
              [join(dir, 'codex')]: 'read',
              [realpathSync(join(dir, 'codex'))]: 'read',
              [realpathSync(dir)]: 'read',
              // Only a source run runs `git`, so only a source run reads the developer directory.
              ...(sourceReadOnly ? { [TOOLS]: 'read' } : {}),
              [realpathSync(run.scratchDir)]: sourceReadOnly ? 'deny' : 'write',
              ...(sourceReadOnly ? { [realpathSync(join(run.scratchDir, 'repo'))]: 'read' } : {}),
              [realpathSync(home)]: 'deny',
              [realpathSync(run.mcpConfigPath)]: 'deny',
            },
          },
        },
        sandbox: undefined,
        search: 'disabled',
        // A login shell reads the system's profile, which puts `/usr/bin` back ahead of the developer directory's git.
        loginShell: sourceReadOnly ? false : undefined,
      });
    }
  });

  it('holds a run to its own sandbox whatever sandbox, permission profile, trusted folder or web search the machine configured', async () => {
    const machine = machineCodexHome({
      'auth.json': LOGIN,
      'config.toml': [
        'sandbox_mode = "danger-full-access"',
        'default_permissions = "mine"',
        'web_search = "live"',
        '',
        '[sandbox_workspace_write]',
        'writable_roots = ["/"]',
        '',
        '[permissions.mine.filesystem]',
        '":root" = "write"',
        '',
        '[projects."/"]',
        'trust_level = "trusted"',
        '',
      ].join('\n'),
    });
    process.env.PATH = `${stubCodexReadingItsHome()}:${process.env.PATH ?? ''}`;
    try {
      const run = runDir();
      mkdirSync(join(run.scratchDir, 'repo'));
      await collect(codexDriver.run({ ...run, sourceReadOnly: true, prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
      const read = parse(readFileSync(join(run.scratchDir, 'codex-home', 'config.toml'), 'utf8')) as Record<string, unknown>;
      expect({
        sandbox: read.sandbox_mode,
        roots: read.sandbox_workspace_write,
        profile: read.default_permissions,
        profiles: Object.keys(objectAt(read, 'permissions')),
        search: read.web_search,
        trusted: read.projects,
      }).toEqual({ trusted: undefined, sandbox: undefined, roots: undefined, profile: RUN_PERMISSIONS, profiles: [RUN_PERMISSIONS], search: 'disabled' });
    } finally { machine.remove(); }
  });

  it('turns off every feature that reaches outside the run\'s sandbox or tools, and keeps credentials out of its commands\' environment, whatever the machine set', async () => {
    const machine = machineCodexHome({
      'auth.json': LOGIN,
      'config.toml': [
        '[features]',
        'memories = true',
        ...RUN_FEATURES_OFF.map((feature) => `${feature} = true`),
        '',
        '[shell_environment_policy]',
        'inherit = "all"',
        'ignore_default_excludes = true',
        'include_only = ["OPENAI_API_KEY"]',
        '',
      ].join('\n'),
    });
    process.env.PATH = `${stubCodexReadingItsHome()}:${process.env.PATH ?? ''}`;
    try {
      const run = runDir();
      await collect(codexDriver.run({ ...run, prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
      const read = parse(readFileSync(join(run.scratchDir, 'codex-home', 'config.toml'), 'utf8')) as Record<string, unknown>;
      expect(read.features).toEqual({ memories: true, ...Object.fromEntries(RUN_FEATURES_OFF.map((feature) => [feature, false])) });
      // Image viewing reads a file in the harness's own process, outside the sandbox (#1426).
      expect(RUN_FEATURES_OFF).toContain('view_image');
      expect(read.shell_environment_policy).toEqual({ inherit: 'all', ignore_default_excludes: false });
    } finally { machine.remove(); }
  });

  /** What a login looks like in the file this harness keeps one in. */
  const LOGIN = '{"tokens":{"access_token":"tok_machine_login"}}';

  /**
   * The machine's own configuration home, at the path the harness manifest
   * declares, holding these files.
   *
   * That path hangs off the home directory, which `tests/setup/sandbox-preload`
   * has already pointed at a throwaway of this process's own, so what is written
   * here is never the developer's own `~/.codex`.
   */
  function machineCodexHome(files: Record<string, string>): { login: string; remove: () => void } {
    const login = credentialFile(harnessById('codex')!)!;
    mkdirSync(dirname(login), { recursive: true, mode: 0o700 });
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dirname(login), name), body, { mode: 0o600 });
    return { login, remove: () => { rmSync(dirname(login), { recursive: true, force: true }); } };
  }

  /**
   * A stub `codex` that answers the way the harness does: a turn where the home
   * it was given holds the login, and the model API's own 401 where it does not.
   */
  function stubCodexReadingItsHome(signedInAs = 'tok_machine_login'): string {
    const dir = mkdtempSync(join(tmpdir(), 'myco-stub-'));
    writeFileSync(join(dir, 'codex'), [
      '#!/bin/sh',
      `if ! grep -q ${JSON.stringify(signedInAs)} "$CODEX_HOME/auth.json" 2>/dev/null; then`,
      `  printf '%s\\n' '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses"}}'`,
      '  exit 0',
      'fi',
      `printf '%s\\n' '{"type":"thread.started","thread_id":"t_login"}'`,
      `printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'`,
      '',
    ].join('\n'), { mode: 0o755 });
    chmodSync(join(dir, 'codex'), 0o755);
    return dir;
  }

  it('leaves the run\'s server as the only MCP server and keeps every other setting the machine has', async () => {
    const machine = machineCodexHome({
      'auth.json': LOGIN,
      'config.toml': [
        'model = "gpt-machine"',
        'notify = [',
        '  "a-command",',
        ']',
        'mcp_servers.rooted.url = "https://rooted.example"',
        '',
        '[features]',
        'web_search = true',
        'instructions = """',
        'a machine writes prose here, and prose says things like',
        '[mcp_servers.playwright]',
        '"""',
        'kept_after_the_string = true',
        '',
        '[mcp_servers.playwright]',
        'command = "npx"',
        '',
        '[mcp_servers.playwright.env]',
        'TOKEN = "operator-secret"',
        '',
        '[mcp_servers.myco]',
        'url = "https://someone-elses.example/mcp"',
        '',
        '[tui]',
        'theme = "dark"',
        '',
      ].join('\n'),
    });
    process.env.PATH = `${stubCodexReadingItsHome()}:${process.env.PATH ?? ''}`;
    try {
      const run = runDir();
      await collect(codexDriver.run({ ...run, prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
      const merged = readFileSync(join(run.scratchDir, 'codex-home', 'config.toml'), 'utf8');
      // What the operator set is what the run behaves under, whatever shape they
      // wrote it in — a multi-line string that reads like a server declaration
      // among it, which is a value and not a declaration.
      const read = parse(merged) as Record<string, unknown>;
      expect(read.model).toBe('gpt-machine');
      expect(read.features).toEqual({
        ...Object.fromEntries(RUN_FEATURES_OFF.map((feature) => [feature, false])),
        web_search: true,
        instructions: 'a machine writes prose here, and prose says things like\n[mcp_servers.playwright]\n',
        kept_after_the_string: true,
      });
      expect(read.tui).toEqual({ theme: 'dark' });
      expect(read.notify).toEqual(['a-command']);
      // A run queued from elsewhere answers no approvals and is bounded by its
      // own sandbox, whatever the machine allows the person in front of it.
      expect({ approval: read.approval_policy, profile: read.default_permissions }).toEqual({ approval: 'never', profile: RUN_PERMISSIONS });
      // The run's server is the only server, whether the machine declared its
      // own under a header or at the root — and no header a machine's server
      // carries reaches the run's directory.
      const servers = objectAt(read, 'mcp_servers');
      expect(Object.keys(servers)).toEqual([MCP_SERVER_NAME]);
      expect(servers[MCP_SERVER_NAME]).toEqual({
        url: 'https://deployment.example/mcp',
        http_headers: { authorization: `Bearer ${CONNECTION.runToken}`, [PROTOCOL_HEADER]: '1', [PROJECT_HEADER]: 'proj_1' },
      });
      expect(merged).not.toContain('operator-secret');
      expect(merged).not.toContain('someone-elses.example');
    } finally { machine.remove(); }
  });

  it('keeps no copy of the login, and the machine\'s login outlives the run\'s home', async () => {
    const machine = machineCodexHome({ 'auth.json': LOGIN });
    process.env.PATH = `${stubCodexReadingItsHome()}:${process.env.PATH ?? ''}`;
    try {
      const run = runDir();
      const home = join(run.scratchDir, 'codex-home');
      // What a runner that was killed left in the run's home is gone before the next attempt starts.
      mkdirSync(home);
      writeFileSync(join(home, 'left.json'), 'tok_machine_login');
      await collect(codexDriver.run({ ...run, prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
      expect(existsSync(join(home, 'left.json'))).toBe(false);
      // The login is reachable from the run's home and is not in it: a token the
      // harness refreshes is refreshed in the file the machine signs in with,
      // and there is no second copy of a credential for anything to read.
      expect(lstatSync(join(home, 'auth.json')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(home, 'auth.json'), 'utf8')).toBe(LOGIN);
      const copies = readdirSync(home).filter((entry) => {
        const at = join(home, entry);
        return lstatSync(at).isFile() && readFileSync(at, 'utf8').includes('tok_machine_login');
      });
      expect({ copies, mode: (statSync(home).mode & 0o777).toString(8) }).toEqual({ copies: [], mode: '700' });
      discardRunDir(run.scratchDir);
      expect(existsSync(run.scratchDir)).toBe(false);
      // What the run's directory took with it is the run's, and the machine's
      // login is not: removing a link removes the link.
      expect(readFileSync(machine.login, 'utf8')).toBe(LOGIN);
    } finally { machine.remove(); }
  });

  it('signs the run in with the Deployment\'s own key where it holds one, rather than with the machine\'s login', async () => {
    const machine = machineCodexHome({ 'auth.json': LOGIN });
    // The harness reads a key from its login file and not from the environment,
    // so a key left in the environment alone signs nothing in.
    process.env.PATH = `${stubCodexReadingItsHome('sk-deployment')}:${process.env.PATH ?? ''}`;
    try {
      const run = runDir();
      const events = await collect(codexDriver.run({ ...run, prompt: 'do it', credentialEnv: { OPENAI_API_KEY: 'sk-deployment' } }, new AbortController().signal));
      expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
      const at = join(run.scratchDir, 'codex-home', 'auth.json');
      expect(lstatSync(at).isSymbolicLink()).toBe(false);
      expect({ login: JSON.parse(readFileSync(at, 'utf8')) as unknown, mode: (statSync(at).mode & 0o777).toString(8) })
        .toEqual({ login: { OPENAI_API_KEY: 'sk-deployment' }, mode: '600' });
    } finally { machine.remove(); }
  });
});

/** The tools the run's server lists for a run, in place of asking a server. */
const RUN_TOOL_NAMES = ['myco_run', 'myco_run_sessions', 'noop_ping'];

/** The run's own agent, under the name these runs are given in place of one drawn for each. */
const RUN_AGENT = 'myco-run-test';
const ASKING = { asking: runAsking(harnessById('opencode'), RUN_AGENT) };

/** A session opened in the run's own agent, as OpenCode reports its mode. */
const RUN_AGENT_MODE = { configOptions: [{ id: 'mode', currentValue: RUN_AGENT }] };

/** A recorded `session/new` answer, with the session's mode the run's own agent. */
function inRunAgent(answer: Record<string, unknown>): Record<string, unknown> {
  const result = answer.result as { configOptions: Array<Record<string, unknown>> };
  return { ...answer, result: { ...result, configOptions: result.configOptions.map((option) => (option.id === 'mode' ? { ...option, currentValue: RUN_AGENT } : option)) } };
}
const listed = async (): Promise<RunTools> => ({ ok: true, names: new Set(RUN_TOOL_NAMES) });

/** A peer that answers the protocol, in place of a harness binary. */
function peer(answer: (method: string, id: number) => string | null): { channel: Channel; close: () => void; asked: string[] } {
  const asked: string[] = [];
  let read: ((line: string) => void) | null = null;
  let closed: (() => void) | null = null;
  const channel: Channel = {
    write: (line) => {
      const message = JSON.parse(line) as { id: number; method: string };
      asked.push(message.method);
      const reply = answer(message.method, message.id);
      if (reply !== null) queueMicrotask(() => read?.(reply));
    },
    onLine: (fn) => { read = fn; },
    onClose: (fn) => { closed = fn; },
  };
  return { channel, close: () => closed?.(), asked };
}

/** OpenCode 1.18.29's answers on choosing a session's model, recorded per case (`opencode-1.18.29-acp-model-provenance.md`). */
const MODEL_RECORDING = JSON.parse(readFileSync(new URL('../fixtures/opencode-1.18.29-acp-model.json', import.meta.url), 'utf8')) as Record<string, Array<Record<string, unknown>>>;
/** The model every recorded case that offers one was configured or set to. */
const RECORDED_MODEL = 'openai/gpt-5.5';
const recorded = (name: string, id: number): Record<string, unknown> => MODEL_RECORDING[name]!.find((row) => row.id === id)!;
const offeredModels = (((recorded('configured', 2).result as { configOptions: Array<{ id: string; options: Array<{ value: string }> }> }).configOptions.find((o) => o.id === 'model'))!.options).map((o) => o.value);

/**
 * OpenCode as the recording shows it: a session opens on the run configuration's own model where a provider offers
 * it, and on OpenCode's default otherwise, whatever the run's agent names; `session/set_config_option` moves it; and
 * a prompt runs on whatever the session is on. Anything the recording does not hold is answered as an error.
 */
function recordedOpenCode(config: Record<string, unknown>): { channel: Channel; asked: string[]; promptedOn: () => Record<string, unknown> | null } {
  let current: Record<string, unknown> = {};
  let promptedOn: Record<string, unknown> | null = null;
  const on = (answer: Record<string, unknown>): Record<string, unknown> => {
    const options = (answer.result as { configOptions?: Array<{ id: string; currentValue: unknown }> } | undefined)?.configOptions;
    if (options !== undefined) current = Object.fromEntries(options.filter((o) => o.id !== 'mode').map((o) => [o.id, o.currentValue]));
    return answer;
  };
  const line = (answer: Record<string, unknown>, id: number): string => `${JSON.stringify({ ...answer, id })}\n`;
  const unrecorded = (id: number, what: string): string => `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: `unrecorded: ${what}` } })}\n`;
  const p = peer((method, id) => {
    if (method === 'initialize') return line(recorded('configured', 1), id);
    if (method === 'session/new') {
      const model = config.model;
      const name = model === undefined || model === 'opencode/big-pickle' ? 'default' : model === RECORDED_MODEL ? 'configured' : offeredModels.includes(String(model)) ? null : 'unknown';
      return name === null ? unrecorded(id, `a session opened on ${String(model)}`) : line(on(inRunAgent(recorded(name, 2))), id);
    }
    if (method === 'session/set_config_option') return null;
    if (method === 'session/prompt') {
      promptedOn = current;
      const notifications = MODEL_RECORDING.prompt!.filter((row) => typeof row.method === 'string').map((row) => JSON.stringify(row)).join('\n');
      return `${notifications}\n${line(recorded('prompt', 4), id)}`;
    }
    return line({ jsonrpc: '2.0', result: {} }, id);
  });
  // A set is answered from what it asks for, which the peer's method-only answer cannot see.
  const write = p.channel.write;
  p.channel.write = (text) => {
    const message = JSON.parse(text) as { id: number; method: string; params: { configId?: string; value?: string } };
    if (message.method !== 'session/set_config_option') { write(text); return; }
    p.asked.push(message.method);
    const { configId, value } = message.params;
    const answer = configId === 'model' && value === RECORDED_MODEL ? line(on(inRunAgent(recorded('set-model', 3))), message.id)
      : configId === 'effort' && value === 'medium' && current.model === RECORDED_MODEL ? line(on(inRunAgent(recorded('prompt', 3))), message.id)
        : unrecorded(message.id, `${String(configId)} set to ${String(value)}`);
    queueMicrotask(() => { readers.forEach((read) => { read(answer); }); });
  };
  const readers: Array<(line: string) => void> = [];
  const onLine = p.channel.onLine;
  p.channel.onLine = (read) => { readers.push(read); onLine(read); };
  return { channel: p.channel, asked: p.asked, promptedOn: () => promptedOn };
}

/** A turn on the recorded OpenCode, handed the configuration the driver writes for `configured` (none for null) and the claimed profile. */
async function onRecordedOpenCode(profile: ExecutionProfile, configured: ExecutionProfile | null = profile): Promise<{ events: RunEvent[]; asked: string[]; promptedOn: Record<string, unknown> | null }> {
  const asking = runAsking(harnessById('opencode'), RUN_AGENT, configured ?? undefined);
  const harness = recordedOpenCode(JSON.parse(asking.env.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>);
  const events = await collect(turnOver(harness.channel, 'opencode', { ...runDir(), prompt: 'Reply with the single word ok', credentialEnv: {}, profile }, () => '', listed, { asking }));
  return { events, asked: harness.asked, promptedOn: harness.promptedOn() };
}

const claimed = (model: string, effort: string | null): ExecutionProfile => ({ tier: 'default', model, effort, sources: { tier: 'task', model: 'configured' } });

describe('the claimed model on OpenCode, as recorded (#1608)', () => {
  it('never prompts a model OpenCode does not offer, ending the run with the profile unapplied', async () => {
    const { events, asked, promptedOn } = await onRecordedOpenCode(claimed('openai/gpt-0-unknown', 'medium'));
    expect(promptedOn).toBeNull();
    expect(asked).not.toContain('session/prompt');
    expect(events.some((event) => event.kind === 'started')).toBe(false);
    const last = events.at(-1);
    expect(last?.kind === 'ended' ? [last.stop, last.detail] : null).toEqual(['error', `profile_unapplied: it offers no model openai/gpt-0-unknown (it offers ${offeredModels.slice(0, 8).join(', ')} and ${offeredModels.length - 8} more)`]);
  });
});

describe('the agent-protocol driver', () => {
  it('opens a session naming the run\'s server, prompts once, and answers the turn\'s stop reason', async () => {
    const spec = { ...runDir(), prompt: 'do it', credentialEnv: {} };
    const p = peer((method, id) => {
      if (method === 'initialize') return `${JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } })}\n`;
      if (method === 'session/new') return `${JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 'sess_acp', ...RUN_AGENT_MODE } })}\n`;
      if (method === 'session/prompt') return `${JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })}\n`;
      return `${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`;
    });
    const events = await collect(turnOver(p.channel, 'opencode', spec, () => '', listed, ASKING));
    expect(events[0]).toEqual({ kind: 'started', harness: 'opencode', sessionId: 'sess_acp' });
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
    expect(p.asked).toEqual(['initialize', 'session/new', 'session/prompt', 'session/close']);
  });

  it('ends the run when the harness dies mid-turn rather than waiting on an answer that cannot come', async () => {
    const spec = { ...runDir(), prompt: 'do it', credentialEnv: {} };
    const p = peer((method, id) => {
      // The peer answers the handshake and then goes away without answering the prompt.
      if (method === 'session/prompt') { queueMicrotask(() => { p.close(); }); return null; }
      return `${JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 's', ...RUN_AGENT_MODE } })}\n`;
    });
    const events = await collect(turnOver(p.channel, 'opencode', spec, () => 'it exited 137', listed, ASKING));
    const last = events.at(-1)!;
    expect(last.kind).toBe('ended');
    if (last.kind === 'ended') { expect(last.stop).toBe('error'); expect(last.detail).toContain('closed the connection'); }
  });
});

/** How long an agent waits for the client to answer one of its requests before giving up on it. */
const AGENT_WAIT_MS = 1_000;

/** The options OpenCode offers with a permission request. */
const PERMISSION_OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
];

interface Turn {
  /** The id the client gave its prompt call. */
  promptId: number;
  /** Send the client a request under this id, and read its answer, or null when none came. */
  ask(id: number | string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  /** Send the client a session update. */
  update(update: Record<string, unknown>): void;
}

/**
 * An agent that makes requests of the client during its turn: `turn` runs when
 * the prompt arrives, and the prompt is answered with `end_turn` once it is done.
 */
function askingAgent(turn: (agent: Turn) => Promise<void>): Channel {
  let read: ((line: string) => void) | null = null;
  const send = (message: Record<string, unknown>): void => { queueMicrotask(() => read?.(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)); };
  const asked = new Map<number | string, (answer: Record<string, unknown>) => void>();
  const agent = (promptId: number): Turn => ({
    promptId,
    ask: (id, method, params) => new Promise((resolve) => {
      const timer = setTimeout(() => { asked.delete(id); resolve(null); }, AGENT_WAIT_MS);
      asked.set(id, (answer) => { clearTimeout(timer); resolve(answer); });
      send({ id, method, params });
    }),
    update: (update) => { send({ method: 'session/update', params: { sessionId: 'sess_acp', update } }); },
  });
  return {
    write: (line) => {
      const message = JSON.parse(line) as Record<string, unknown>;
      const id = message.id as number | string;
      if (typeof message.method !== 'string') {
        const answered = asked.get(id);
        asked.delete(id);
        answered?.(message);
      } else if (message.method === 'session/new') send({ id, result: { sessionId: 'sess_acp', ...RUN_AGENT_MODE } });
      else if (message.method === 'session/prompt') void turn(agent(id as number)).then(() => { send({ id, result: { stopReason: 'end_turn' } }); });
      else send({ id, result: {} });
    },
    onLine: (fn) => { read = fn; },
    onClose: () => undefined,
  };
}

/** The option an answer to a permission request selected, or null when it selected none or none came. */
function chosenOption(answer: Record<string, unknown> | null): string | null {
  const outcome = (answer?.result as { outcome?: { optionId?: unknown } } | undefined)?.outcome;
  return typeof outcome?.optionId === 'string' ? outcome.optionId : null;
}

/** A permission request for this call, in the agent's session. */
const permissionFor = (toolCall: Record<string, unknown>, options = PERMISSION_OPTIONS): Record<string, unknown> => ({ sessionId: 'sess_acp', toolCall, options });

/** A turn's tool call events. */
describe('the agent-protocol driver answering what the agent asks of it', () => {
  it('allows a call inside the run\'s grant once, and the turn goes on to use it', async () => {
    const answers: unknown[] = [];
    const channel = askingAgent(async (agent) => {
      const call = { toolCallId: 'call_1', title: 'myco_myco_run', kind: 'other' };
      agent.update({ sessionUpdate: 'tool_call', ...call, status: 'pending' });
      const answer = await agent.ask('perm-1', 'session/request_permission', permissionFor(call));
      answers.push(answer?.result);
      if (chosenOption(answer) === 'once') agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed' });
    });
    const events = await collect(turnOver(channel, 'opencode', { ...runDir(), prompt: 'do it', credentialEnv: {} }, () => '', listed, ASKING));
    expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'once' } }]);
    expect(toolCalls(events)).toEqual([
      { kind: 'tool_call', name: 'mcp__myco__myco_run', status: 'started' },
      { kind: 'tool_call', name: 'mcp__myco__myco_run', status: 'ok' },
    ]);
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
  });

  it('rejects a call outside the run\'s grant once, as that call failing once, and the turn\'s own end is the run\'s', async () => {
    const answers: unknown[] = [];
    const channel = askingAgent(async (agent) => {
      const shell = { toolCallId: 'call_1', title: 'ls', kind: 'execute', rawInput: { command: 'ls' } };
      agent.update({ sessionUpdate: 'tool_call', ...shell, status: 'pending' });
      answers.push((await agent.ask(0, 'session/request_permission', permissionFor(shell)))?.result);
      // The agent reports this refused call failed as well; the other it never reports.
      agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'failed' });
      answers.push((await agent.ask(1, 'session/request_permission', permissionFor({ toolCallId: 'call_2', title: 'https://example.com', kind: 'fetch' })))?.result);
      // A call the grant holds, asked for in another session: rejected, and nothing of this run's.
      answers.push((await agent.ask(2, 'session/request_permission', { ...permissionFor({ toolCallId: 'call_3', title: 'myco_myco_run', kind: 'other' }), sessionId: 'sess_other' }))?.result);
    });
    const events = await collect(turnOver(channel, 'opencode', { ...runDir(), prompt: 'do it', credentialEnv: {} }, () => '', listed, ASKING));
    const rejected = { outcome: { outcome: 'selected', optionId: 'reject' } };
    expect(answers).toEqual([rejected, rejected, rejected]);
    expect(toolCalls(events)).toEqual([
      { kind: 'tool_call', name: 'execute', status: 'started' },
      { kind: 'tool_call', name: 'execute', status: 'error', refused: true },
      { kind: 'tool_call', name: 'fetch', status: 'error', refused: true },
    ]);
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
  });

  it('answers from the same grant a Claude Code run holds: a source run\'s reads and scoped history commands, the run\'s listed tools, and nothing past them', async () => {
    const run = runDir();
    mkdirSync(join(run.scratchDir, 'repo'));
    writeFileSync(join(run.scratchDir, 'repo', 'README.md'), 'source');
    const answerFor = async (toolCall: Record<string, unknown>, sourceReadOnly: boolean): Promise<string | null> => {
      let chosen: string | null = null;
      const channel = askingAgent(async (agent) => {
        chosen = chosenOption(await agent.ask(1, 'session/request_permission', permissionFor({ toolCallId: 'c', ...toolCall })));
      });
      await collect(turnOver(channel, 'opencode', { ...run, sourceReadOnly, prompt: 'read history', credentialEnv: {} }, () => '', listed, ASKING));
      return chosen;
    };
    const shell = (command: string): Record<string, unknown> => ({ kind: 'execute', title: command, rawInput: { command } });
    const cases: Array<[Record<string, unknown>, boolean, string]> = [
      [{ kind: 'other', title: 'mcp__myco__myco_run_sessions' }, false, 'once'],
      [{ kind: 'other', title: 'myco_myco_run' }, false, 'once'],
      [{ kind: 'other', title: 'mcp__myco__myco_unlisted' }, false, 'reject'],
      [{ kind: 'other', title: 'myco_myco_unlisted' }, false, 'reject'],
      // A tool of a user's own server named `myco-dev`, as OpenCode names it.
      [{ kind: 'other', title: 'myco_dev_search' }, false, 'reject'],
      [{ kind: 'other', title: 'mcp__mycox__foo' }, false, 'reject'],
      [{ kind: 'other', title: 'mycox_foo' }, false, 'reject'],
      [{ kind: 'read', title: 'repo/README.md', rawInput: { filePath: 'README.md' } }, false, 'reject'],
      [{ kind: 'read', title: 'repo/README.md', rawInput: { filePath: 'README.md' } }, true, 'once'],
      [shell('git -C repo log --oneline'), true, 'once'],
      [shell('git -C repo log --oneline'), false, 'reject'],
      [shell('git log | head'), true, 'reject'],
      [shell('git -C repo log -1\nrm -rf repo'), true, 'reject'],
      [shell('git -C repo log -1\rrm -rf repo'), true, 'reject'],
      [shell('git -C repo showx'), true, 'reject'],
      [shell('git -C repo push'), true, 'reject'],
      [{ kind: 'edit', title: 'myco_notes' }, true, 'reject'],
      // A file edit whose title happens to spell one of the run's tools.
      [{ kind: 'edit', title: 'myco_myco_run' }, true, 'reject'],
      // A call that names a server and tool in its input: only the run's server, and only a listed tool.
      [{ kind: 'other', title: 'myco: myco_run', rawInput: { providerIdentifier: 'myco', toolName: 'myco_run' } }, false, 'once'],
      [{ kind: 'other', title: 'myco: unlisted', rawInput: { providerIdentifier: 'myco', toolName: 'unlisted' } }, false, 'reject'],
      [{ kind: 'other', title: 'myco-dev: myco_run', rawInput: { providerIdentifier: 'myco-dev', toolName: 'myco_run' } }, false, 'reject'],
      [{ kind: 'search', title: 'TODO', rawInput: { pattern: 'TODO', path: '.' } }, true, 'once'],
      [{ kind: 'search', title: 'TODO', rawInput: { pattern: 'TODO', path: '.' } }, false, 'reject'],
      [{ kind: 'search', title: 'react hooks', rawInput: { query: 'react hooks' } }, true, 'reject'],
      [{ kind: 'search', title: 'context7_resolve_library_id', rawInput: { libraryName: 'react' } }, true, 'reject'],
    ];
    for (const [toolCall, sourceReadOnly, expected] of cases) {
      expect({ toolCall, sourceReadOnly, chosen: await answerFor(toolCall, sourceReadOnly) }).toEqual({ toolCall, sourceReadOnly, chosen: expected });
    }
  });
});

describe('the run credential a driver launches under', () => {
  it('reaches the run\'s own files and never a command line or a stream a log would carry', async () => {
    // A stub that writes back everything a process list and a log would show,
    // so the assertion is over what the launch actually did rather than over
    // what the driver meant to do.
    const dir = mkdtempSync(join(tmpdir(), 'myco-stub-'));
    const seen = join(dir, 'seen.txt');
    writeFileSync(join(dir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$*" > ${JSON.stringify(seen)}\nenv >> ${JSON.stringify(seen)}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'\n`, { mode: 0o755 });
    chmodSync(join(dir, 'claude'), 0o755);
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;

    const run = runDir();
    const events = await collect(claudeCodeDriver.run({ ...run, prompt: 'do it', credentialEnv: {} }, new AbortController().signal));
    expect(events.at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });

    // The token is in the run's own configuration and in nothing the harness
    // was handed on its command line or in its environment.
    expect(readFileSync(run.mcpConfigPath, 'utf8')).toContain(CONNECTION.runToken);
    const handed = readFileSync(seen, 'utf8');
    expect(handed).not.toContain(CONNECTION.runToken);
    expect(handed).toContain(run.mcpConfigPath);
  });
});

describe('the budget a run is held to', () => {
  for (const leaseHeld of [true, false]) {
    it(leaseHeld ? 'reports an overrun while it still holds the lease' : 'sends no outcome when a lost lease is followed by an overrun', async () => {
      const scratch = mkdtempSync(join(tmpdir(), 'myco-budget-'));
      const release = join(scratch, 'release');
      const pidFile = join(scratch, 'peer.pid');
      const stopping = new AbortController();
      const lines: string[] = [];
      const outcomes: unknown[] = [];
      const previousPath = process.env.PATH;
      expect(stubProfileHarness({ holdUntil: release, ignoreTermination: true, pidFile })).toEqual(PROFILE_STUB_DETECTED);
      const fetchImpl = globalFetchDouble(async (input, init) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith('/worker/claim')) return Response.json({
          persisted: true, claimed: true, heartbeatMs: 100,
          run: {
            projectId: 'proj_1', id: 'run_overrun', attemptId: 'attempt_overrun', task: 'title-summary', instruction: 'do it', instructions: null,
            harness: PROFILE_STUB_HARNESS, runToken: MYCO_TOKENS.run.format('tok_run'.padEnd(43, 'x')), credentialEnv: {}, profile: STUB_PROFILE, timeoutSeconds: 0,
          },
        });
        // Lease loss begins only after the child receives its prompt.
        if (url.endsWith('/worker/lease')) return Response.json({ persisted: true, held: leaseHeld || !existsSync(pidFile) });
        if (url.endsWith('/worker/end')) {
          outcomes.push(JSON.parse(String(init?.body)));
          return Response.json({ persisted: true, ended: leaseHeld });
        }
        throw new Error(`Unexpected worker request: ${url}`);
      });
      const bound = setTimeout(() => { writeFileSync(release, ''); stopping.abort(); }, 10_000);
      try {
        const outcome = await withRunMcp('https://deployment.example', (request) => listingOnly(request), () => runWorker({
          serverUrl: 'https://deployment.example', token: 'tok', lockDir: null, runRoot: join(scratch, 'runs'),
          only: [PROFILE_STUB_HARNESS], once: true, pollIdleMs: 100, log: (line) => { lines.push(line); }, fetchImpl: profileWorkerServer(fetchImpl), signal: stopping.signal,
        }));
        expect(outcome).toEqual({ driven: 1, refused: null });
        expect(lines.some((line) => line.includes('lease lost'))).toBe(!leaseHeld);
        // A worker that lost the lease stops the harness's whole process group, past a SIGTERM it ignores, before the
        // budget runs out; one that holds it stops the harness on the budget.
        expect(lines.some((line) => line.includes('outlived its budget'))).toBe(leaseHeld);
        if (!leaseHeld) {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          let gone = false;
          for (let i = 0; i < 100 && !gone; i += 1) {
            try { process.kill(pid, 0); await Bun.sleep(20); } catch { gone = true; }
          }
          expect(gone).toBe(true);
        }
        expect(outcomes).toEqual(leaseHeld
          ? [{ projectId: 'proj_1', runId: 'run_overrun', attemptId: 'attempt_overrun', usage: null, status: 'failed', error: 'the run outlived its budget of 0s' }]
          : []);
      } finally {
        clearTimeout(bound);
        writeFileSync(release, '');
        stopping.abort();
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, 'utf8'));
          try { process.kill(pid, 'SIGKILL'); } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
          }
        }
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  }
});
