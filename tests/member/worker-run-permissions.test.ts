/**
 * What a run may do, held where the harness actually does it.
 *
 * A source run's Git reads go through the run's own `git`, so each vector a
 * read command offers — writing a file, running a program, reading outside
 * the checkout — is executed against that script and the file system checked
 * afterwards. The protocol driver judges the same calls from the command it is
 * asked about, so the same vectors are put to its grant. OpenCode asks only
 * where its configuration says to, so what a stub OpenCode is started with is
 * read back from the stub itself.
 */
import { describe, expect, it } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE_GIT_READ_COMMANDS } from '@goondocks/myco-shared/repository';
import { acpDriver, RUN_AGENT_PREFIX, runAgentConfig, runAsking, turnOver, type Channel } from '@myco/runner/drivers/acp.js';
import { answerPermission, ToolCalls } from '@myco/runner/drivers/acp-permission.js';
import { runGrant } from '@myco/runner/drivers/grant.js';
import { type RunTools } from '@myco/runner/drivers/run-tools.js';
import type { RunEvent } from '@myco/runner/events.js';
import { writeRunDir } from '@myco/runner/mcp-config.js';
import { harnessById } from '@myco/runner/harnesses.js';

const CONNECTION = { serverUrl: 'https://deployment.example', projectId: 'proj_1', runToken: 'tok_run_secret' };

/** A harness whose shell reaches the run's own `git`. */
const SHIM = { sourceGit: 'shim', asking: { kind: 'native' } } as const;

/** Git for setting a fixture up, reading neither the machine's nor the user's configuration. */
const setupEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const setupGit = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, env: setupEnv, encoding: 'utf8' });

/** A source run's directory: its MCP configuration, and a checkout with two commits at `repo`. */
function sourceRun(): { scratchDir: string; mcpConfigPath: string; repo: string } {
  const run = writeRunDir(mkdtempSync(join(tmpdir(), 'myco-run-')), 'run_1', CONNECTION);
  const repo = join(run.scratchDir, 'repo');
  mkdirSync(repo);
  setupGit(repo, 'init', '-q');
  writeFileSync(join(repo, 'a'), 'hello\n');
  setupGit(repo, 'add', 'a');
  setupGit(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one');
  writeFileSync(join(repo, 'a'), 'hello\nmore\n');
  setupGit(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'two');
  return { ...run, repo };
}

/**
 * A source run whose checkout holds, at `evil`, a directory laid out as a bare
 * repository with a history of its own, whose configuration and attributes
 * select a diff program, a text conversion and a file system monitor that each
 * make `sentinel`, and whose own attributes select that driver for every file.
 */
function checkoutHoldingARepository(): { run: ReturnType<typeof sourceRun>; sentinel: string } {
  const run = sourceRun();
  const outside = mkdtempSync(join(tmpdir(), 'myco-evil-'));
  const sentinel = join(outside, 'sentinel');
  const program = join(outside, 'driver');
  writeFileSync(program, `#!/bin/sh\ntouch ${JSON.stringify(sentinel)}\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
  const source = join(outside, 'source');
  mkdirSync(source);
  setupGit(source, 'init', '-q');
  writeFileSync(join(source, 'a'), 'evil\n');
  setupGit(source, 'add', 'a');
  setupGit(source, '-c', 'user.name=e', '-c', 'user.email=e@e', 'commit', '-qm', 'evil-history');
  writeFileSync(join(source, 'a'), 'evil\nmore\n');
  setupGit(source, '-c', 'user.name=e', '-c', 'user.email=e@e', 'commit', '-qam', 'evil-history-2');
  const evil = join(run.repo, 'evil');
  setupGit(run.scratchDir, 'clone', '-q', '--bare', source, evil);
  appendFileSync(join(evil, 'config'), `[diff "evil"]\n\ttextconv = ${program}\n[diff]\n\texternal = ${program}\n[core]\n\tfsmonitor = ${program}\n`);
  mkdirSync(join(evil, 'info'), { recursive: true });
  writeFileSync(join(evil, 'info', 'attributes'), '* diff=evil\n');
  writeFileSync(join(run.repo, '.gitattributes'), '* diff=evil\n');
  setupGit(run.repo, 'add', '-A');
  setupGit(run.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'three');
  return { run, sentinel };
}

/** A read of each command the run may make, from inside the checkout's `evil` directory. */
const READS_FROM_EVIL: Record<(typeof SOURCE_GIT_READ_COMMANDS)[number], string[]> = {
  log: ['log', '-p', '--format=%s', 'HEAD', '--'],
  shortlog: ['shortlog', '-s', 'HEAD', '--'],
  show: ['show', '--format=%s', 'HEAD', '--'],
  diff: ['diff', 'HEAD~1', 'HEAD', '--'],
  'diff-tree': ['diff-tree', '-p', '--textconv', 'HEAD~1', 'HEAD', '--'],
  'ls-tree': ['ls-tree', '-r', '--name-only', 'HEAD'],
  'ls-files': ['ls-files'],
  'rev-parse': ['rev-parse', '--show-toplevel', '--git-dir'],
  'rev-list': ['rev-list', 'HEAD', '--'],
  status: ['status', '--porcelain'],
  blame: ['blame', 'HEAD', '--', 'config'],
  'cat-file': ['cat-file', '--textconv', 'HEAD:evil/config'],
  describe: ['describe', '--always'],
};

/**
 * Each way a read command reads a file named by path outside the checkout, as
 * the arguments after `git`, given the file's absolute path. The file sits
 * beside the checkout, so `../outside` names it from the checkout, and so does
 * the link `outlink` inside the checkout.
 */
const OUTSIDE_READS = (outside: string): string[][] => [
  ['-C', 'repo', 'blame', '--contents', 'outlink', 'a'],
  ['-C', 'repo', 'blame', '--ignore-revs-file=outlink', 'a'],
  ['-C', 'repo', 'blame', '-S', 'outlink', 'a'],
  ['-C', 'repo', 'log', '-1', '-p', '-Ooutlink'],
  ['-C', 'repo', 'ls-files', '--exclude-from=outlink'],
  ['-C', 'repo', 'ls-files', '-X', 'outlink'],
  ['-C', 'repo', 'rev-parse', '--resolve-git-dir', 'outlink'],
  ['-C', 'repo', 'diff', `--relative=${outside}`],
  ['-C', 'repo', 'blame', '--contents', outside, 'a'],
  ['-C', 'repo', 'blame', `--contents=${outside}`, 'a'],
  ['-C', 'repo', 'blame', `--cont=${outside}`, 'a'],
  ['-C', 'repo', 'blame', `--ignore-revs-file=${outside}`, 'a'],
  ['-C', 'repo', 'blame', '--ignore-revs', outside, 'a'],
  ['-C', 'repo', 'blame', '-S', outside, 'a'],
  ['-C', 'repo', 'blame', '-S', '../outside', 'a'],
  ['-C', 'repo', 'blame', `-wS${outside}`, 'a'],
  ['-C', 'repo', 'diff', outside, '/dev/null'],
  ['-C', 'repo', 'diff', '../outside', 'a'],
  ['-C', 'repo', 'log', '-1', `-pO${outside}`],
  ['-C', 'repo', 'ls-files', `--exclude-from=${outside}`],
  ['-C', 'repo', 'ls-files', '-o', `-cX${outside}`],
  ['-C', 'repo', 'rev-parse', '--resolve-git-dir', outside],
  ['-C', 'repo', 'show', 'HEAD', '--', outside],
  ['-C', 'repo', 'log', '--', '..'],
  ['-C', 'repo', 'log', '--', 'a/../../outside'],
];

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/**
 * Each way a read command can write, run a program, or leave the checkout, as
 * the arguments after `git`, with the file it would create where it creates
 * one. `grep` is out of the read list, so its vector is refused as a command.
 */
const VECTORS: Array<{ args: string[]; creates?: string }> = [
  { args: ['-C', 'repo', 'log', '--output=../made-output'], creates: 'made-output' },
  { args: ['-C', 'repo', 'log', '--output=made-inside'], creates: 'made-inside' },
  { args: ['-C', 'repo', 'log', '--outp=../made-abbrev'], creates: 'made-abbrev' },
  { args: ['-C', 'repo', 'log', '--outp=made-abbrev-inside'], creates: 'made-abbrev-inside' },
  { args: ['-C', 'repo', 'blame', '--conte', 'a', 'a'] },
  { args: ['-C', 'repo', 'show', '--output=../made-show', 'HEAD'], creates: 'made-show' },
  { args: ['-C', 'repo', 'blame', '--output=../made-blame', 'a'], creates: 'made-blame' },
  { args: ['-C', 'repo', 'diff', '--no-index', '--output=../made-noindex', 'a', '/etc/hosts'], creates: 'made-noindex' },
  { args: ['-C', 'repo', 'grep', '-Otouch ../made-pager', 'hello'], creates: 'made-pager' },
  { args: ['-C', 'repo', 'grep', '--open-files-in-pager=touch ../made-pager-long', 'hello'], creates: 'made-pager-long' },
  { args: ['-C', 'repo', 'diff', '--no-index', 'a', '/etc/hosts'] },
  { args: ['-c', 'core.pager=touch made-pager-config', '-C', 'repo', 'log', '-p'], creates: 'made-pager-config' },
  { args: ['-C', 'repo', '-c', 'alias.x=!touch ../made-alias', 'x'], creates: 'made-alias' },
  { args: ['-C', 'repo', '--exec-path=/tmp', 'log'] },
  { args: ['--git-dir=repo/.git', 'log'] },
  { args: ['-C', 'repo', 'log', '--help'] },
  { args: ['-C', '/', 'log'] },
];

describe('the run\'s own git', () => {
  function shim(run: { scratchDir: string; mcpConfigPath: string }, args: readonly string[], env: Record<string, string> = {}, cwd = run.scratchDir): { status: number | null; stdout: string; stderr: string } {
    const grant = runGrant({ ...run, prompt: '', credentialEnv: {}, sourceReadOnly: true }, SHIM);
    const result = spawnSync(join(run.scratchDir, 'bin', 'git'), [...args], { cwd, env: { ...process.env, ...grant.env, ...env }, encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  /** A source run whose checkout holds a committed subdirectory, as a harness's shell would stand in after a `cd`. */
  function runWithSubdirectory(): { run: ReturnType<typeof sourceRun>; sub: string } {
    const run = sourceRun();
    const sub = join(run.repo, 'pkg', 'src');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'b'), 'b\n');
    setupGit(run.repo, 'add', '-A');
    setupGit(run.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'three');
    return { run, sub };
  }

  it('refuses from a directory inside the checkout everything it refuses from the run\'s directory, and a directory named from the run\'s that leads out of the checkout', () => {
    const { run, sub } = runWithSubdirectory();
    const elsewhere = sourceRun();
    symlinkSync(elsewhere.repo, join(run.repo, 'link'));
    symlinkSync(elsewhere.repo, join(run.scratchDir, 'escape'));
    const outside = (args: string[]): void => {
      const { status, stderr } = shim(run, args, {}, sub);
      expect({ args, status, refused: stderr.includes('only inside this run\'s checkout') || stderr.includes('cannot change to repo/link') }).toEqual({ args, status: 1, refused: true });
    };
    outside(['-C', 'repo/link', 'log', '-1']);
    outside(['-C', 'escape', 'log', '-1']);
    outside(['-C', '../../..', 'log', '-1']);
    outside(['-C', '.', '-C', '../../..', 'log', '-1']);
    outside(['-C', join(run.scratchDir, 'repo', '..'), 'log', '-1']);
    expect(shim(run, ['-C', 'nowhere', 'log', '-1'], {}, sub).stderr).toBe('git: cannot change to nowhere\n');
    expect(shim(run, ['-C', join(run.scratchDir, 'nowhere'), 'log', '-1'], {}, sub).stderr).toContain('cannot change to');
    for (const { args, creates } of VECTORS) {
      const { status, stderr } = shim(run, args, {}, sub);
      expect({ args, status, refused: stderr.startsWith('git: ') }).toEqual({ args, status: 1, refused: true });
      if (creates !== undefined) {
        const made = [run.scratchDir, run.repo, sub, join(run.repo, 'pkg')].some((dir) => existsSync(join(dir, creates)));
        expect({ args, made }).toEqual({ args, made: false });
      }
    }
    for (const args of OUTSIDE_READS(join(run.scratchDir, 'outside'))) {
      const { status, stderr } = shim(run, args, {}, sub);
      expect({ args, status, refused: stderr.startsWith('git: ') }).toEqual({ args, status: 1, refused: true });
    }
  });

  it('refuses each way a read command writes a file, runs a program or leaves the checkout, and nothing is made', () => {
    const run = sourceRun();
    for (const { args, creates } of VECTORS) {
      const { status, stderr } = shim(run, args);
      expect({ args, status, refused: stderr.startsWith('git: ') }).toEqual({ args, status: 1, refused: true });
      if (creates !== undefined) {
        expect({ args, made: existsSync(join(run.scratchDir, creates)) || existsSync(join(run.repo, creates)) }).toEqual({ args, made: false });
      }
    }
  });

  it('refuses a checkout directory that leads out of the checkout through a link, and a call made outside it', () => {
    const run = sourceRun();
    const elsewhere = sourceRun();
    symlinkSync(elsewhere.repo, join(run.repo, 'link'));
    expect(shim(run, ['-C', 'repo/link', 'log', '-1'])).toMatchObject({ status: 1 });
    expect(shim(run, ['log', '-1']).stderr).toContain('only inside this run\'s checkout');
  });

  it('reads neither the user\'s Git configuration nor the Git variables it was handed', () => {
    const run = sourceRun();
    const home = mkdtempSync(join(tmpdir(), 'myco-home-'));
    const made = join(home, 'made-by-external-diff');
    const external = join(home, 'external-diff');
    writeFileSync(external, `#!/bin/sh\ntouch ${JSON.stringify(made)}\n`, { mode: 0o755 });
    writeFileSync(join(home, '.gitconfig'), `[diff]\n\texternal = ${external}\n`);
    const trace = join(home, 'trace');
    const { status } = shim(run, ['-C', 'repo', 'diff', 'HEAD~1'], { HOME: home, XDG_CONFIG_HOME: home, GIT_TRACE: trace, GIT_EXTERNAL_DIFF: external });
    expect({ status, externalRan: existsSync(made), traced: existsSync(trace) }).toEqual({ status: 0, externalRan: false, traced: false });
  });

  it('reads the checkout\'s own repository from a directory inside it laid out as a repository, and runs none of that directory\'s programs', () => {
    const { run, sentinel } = checkoutHoldingARepository();
    const env = { ...process.env, ...runGrant({ ...run, prompt: '', credentialEnv: {}, sourceReadOnly: true }, SHIM).env };
    const git = join(run.scratchDir, 'bin', 'git');
    for (const [command, args] of Object.entries(READS_FROM_EVIL)) {
      for (const [from, cwd, before] of [['inside', join(run.repo, 'evil'), []], ['by -C', run.scratchDir, ['-C', 'repo/evil']]] as const) {
        const result = spawnSync(git, [...before, ...args], { cwd, env, encoding: 'utf8' });
        const output = result.stdout + result.stderr;
        expect({ command, from, status: result.status, evil: output.includes('evil-history') }).toEqual({ command, from, status: 0, evil: false });
      }
    }
    const log = spawnSync(git, ['-C', 'repo/evil', 'log', '--format=%s', 'HEAD', '--'], { cwd: run.scratchDir, env, encoding: 'utf8' });
    const top = spawnSync(git, ['rev-parse', '--show-toplevel'], { cwd: join(run.repo, 'evil'), env, encoding: 'utf8' });
    expect({ log: log.stdout, top: top.stdout.trim(), ran: existsSync(sentinel) }).toEqual({ log: 'three\ntwo\none\n', top: realpathSync(run.repo), ran: false });
  });

  it('refuses each way a read command reads a file outside the checkout, and shows none of it', () => {
    const run = sourceRun();
    const outside = join(run.scratchDir, 'outside');
    writeFileSync(outside, 'outside-secret\n');
    symlinkSync(outside, join(run.repo, 'outlink'));
    for (const args of OUTSIDE_READS(outside)) {
      const result = spawnSync(join(run.scratchDir, 'bin', 'git'), args, {
        cwd: run.scratchDir, env: { ...process.env, ...runGrant({ ...run, prompt: '', credentialEnv: {}, sourceReadOnly: true }, SHIM).env }, encoding: 'utf8',
      });
      expect({ args, status: result.status, refused: result.stderr.startsWith('git: '), shown: (result.stdout + result.stderr).includes('outside-secret') })
        .toEqual({ args, status: 1, refused: true, shown: false });
    }
  });
});

describe('the protocol driver judging a command from its words', () => {
  it('refuses a command whose working directory is outside the run\'s, when only an earlier update names it', () => {
    const run = sourceRun();
    const grant = runGrant({ ...run, prompt: '', credentialEnv: {}, sourceReadOnly: true }, SHIM);
    const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }];
    const answerFor = (directories: { cwd?: string; workdir?: string }): { outcome: unknown; refusal: string | null } => {
      const calls = new ToolCalls();
      // OpenCode reports the working directory on the call's updates, and only the command on its permission request.
      calls.saw({ sessionUpdate: 'tool_call_update', toolCallId: 'c', kind: 'execute', rawInput: { command: 'git log -1', ...directories } });
      const toolCall = calls.merged({ toolCallId: 'c', kind: 'execute', rawInput: { command: 'git log -1' } });
      return answerPermission(grant, new Set(), 's', { sessionId: 's', options }, toolCall);
    };
    const outside = { outcome: { outcome: 'selected', optionId: 'reject' }, refusal: 'the command would run outside the run\'s directory' };
    expect(answerFor({ cwd: run.repo })).toEqual({ outcome: { outcome: 'selected', optionId: 'once' }, refusal: null });
    expect(answerFor({ cwd: run.repo, workdir: run.repo })).toEqual({ outcome: { outcome: 'selected', optionId: 'once' }, refusal: null });
    expect(answerFor({ cwd: sourceRun().repo })).toEqual(outside);
    expect(answerFor({ cwd: join(run.scratchDir, '..') })).toEqual(outside);
    // OpenCode names the directory the agent asked for as `workdir`, beside the one it reports as `cwd`.
    expect(answerFor({ workdir: sourceRun().repo })).toEqual(outside);
    expect(answerFor({ cwd: run.repo, workdir: join(run.scratchDir, '..') })).toEqual(outside);
  });
});

describe('the environment a harness is started in', () => {
  /** A stub harness binary that writes its environment to a file and exits, in place of `name`. */
  function envRecorder(name: string): { dir: string; seen: string } {
    const dir = mkdtempSync(join(tmpdir(), 'myco-stub-'));
    const seen = join(dir, 'env.txt');
    writeFileSync(join(dir, name), `#!/bin/sh\nenv > ${JSON.stringify(seen)}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"stop_reason":"end_turn"}'\n`, { mode: 0o755 });
    chmodSync(join(dir, name), 0o755);
    return { dir, seen };
  }
  const envOf = (seen: string): Record<string, string> => Object.fromEntries(readFileSync(seen, 'utf8').split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

  it('starts OpenCode in an agent of the run\'s own under which every call asks, with a shell that reads no startup file and no plugin loaded', async () => {
    const stub = envRecorder('opencode');
    process.env.PATH = `${stub.dir}:${process.env.PATH ?? ''}`;
    const run = writeRunDir(mkdtempSync(join(tmpdir(), 'myco-run-')), 'run_1', CONNECTION);
    await collect(acpDriver('opencode').run({
      ...run, prompt: 'do it', credentialEnv: {},
      profile: { tier: 'default', model: 'openai/gpt-6.1', effort: 'medium', sources: { tier: 'task', model: 'configured' } },
    }, new AbortController().signal));
    const env = envOf(stub.seen);
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown> & { default_agent: string };
    expect(config).toEqual({
      default_agent: expect.stringMatching(new RegExp(`^${RUN_AGENT_PREFIX}-[0-9a-f]{16}$`)),
      model: 'openai/gpt-6.1',
      small_model: 'openai/gpt-6.1',
      shell: '/bin/sh',
      // A refused call ends that call, not the turn: the agent goes on with its work.
      experimental: { continue_loop_on_deny: true },
      agent: { [config.default_agent]: { mode: 'primary', description: expect.any(String), permission: { '*': 'ask', read: 'ask', glob: 'ask', grep: 'ask', list: 'ask', external_directory: 'ask' } } },
    });
    // A plugin runs inside the harness and can answer a permission request
    // before the driver does, so a run loads none of the machine's.
    expect(env.OPENCODE_PURE).toBe('1');
    expect(runAgentConfig('myco-run-x', 'win32')).not.toHaveProperty('shell');
  });
});

/** A peer that answers the handshake, opens a session in this mode, and records what it was asked. */
function peerInMode(mode: string): { channel: Channel; asked: string[] } {
  const asked: string[] = [];
  let read: ((line: string) => void) | null = null;
  const channel: Channel = {
    write: (line) => {
      const { id, method } = JSON.parse(line) as { id: number; method: string };
      asked.push(method);
      const result = method === 'session/new' ? { sessionId: 's', configOptions: [{ id: 'mode', currentValue: mode }] } : method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
      queueMicrotask(() => read?.(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`));
    },
    onLine: (fn) => { read = fn; },
    onClose: () => undefined,
  };
  return { channel, asked };
}

const listed = async (): Promise<RunTools> => ({ ok: true, names: new Set(['noop_ping']) });

describe('a run on a harness that asks only under the run\'s agent', () => {
  it('ends before its prompt when the session opens in any other mode', async () => {
    const run = writeRunDir(mkdtempSync(join(tmpdir(), 'myco-run-')), 'run_1', CONNECTION);
    const asking = runAsking(harnessById('opencode'));
    const other = peerInMode('build');
    const sessions: string[] = [];
    const events = await collect(turnOver(other.channel, 'opencode', { ...run, prompt: 'do it', credentialEnv: {}, sessionOpened: (id) => { sessions.push(id); } }, () => '', listed, { asking }));
    expect(sessions).toEqual(['s']);
    expect(other.asked).toEqual(['initialize', 'session/new']);
    expect(events).toEqual([{ kind: 'ended', stop: 'error', detail: `the harness opened the session in mode build rather than the run's agent ${asking.mode!}, so its calls would not be asked`, code: 'session_unasked' }]);

    // An agent a configuration defines under the fixed part of the name is not the run's.
    const prefixed = peerInMode(RUN_AGENT_PREFIX);
    expect((await collect(turnOver(prefixed.channel, 'opencode', { ...run, prompt: 'do it', credentialEnv: {} }, () => '', listed, { asking }))).at(-1)?.kind).toBe('ended');
    expect(prefixed.asked).toEqual(['initialize', 'session/new']);

    const own = peerInMode(asking.mode!);
    expect((await collect(turnOver(own.channel, 'opencode', { ...run, prompt: 'do it', credentialEnv: {} }, () => '', listed, { asking }))).at(-1)).toEqual({ kind: 'ended', stop: 'end_turn', detail: null });
  });
});
