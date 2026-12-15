import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { runLaunchPreamble, type LaunchPreambleDeps } from '@myco/cli/launch-preamble.js';
import { PROJECT_DIR_ENV_VARS } from '@myco/cli/launch-preamble.generated.js';
import { readStdin, setBufferedStdin } from '@myco/hooks/read-stdin.js';
import { recordStartingJob, startingJobEnv, STARTING_JOB_ENV } from '@myco/runtime/spawn-detached.js';
import { runHook } from '@myco/hooks/entry.js';
import { readRefusedHook } from '@myco/member/refused-hooks.js';
import { refusedHookChecks } from '@myco/cli/member-doctor.js';

/** A drained fd 0: a test never reads its own process's stdin, which a caller may hold open without end. */
const EMPTY_FD0 = (): Buffer => Buffer.alloc(0);

it('routes an unknown harness hook through its runtime pin and records an unhandled invocation without output', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-unknown-hook-'));
  process.env.MYCO_HOME = home;
  const harness = makeHarness({ pin: '/opt/future/myco' });
  const preamble: typeof runLaunchPreamble = (command, args) => runLaunchPreamble(command, args, withInjectedFd0(null, harness.deps));
  const args = ['future-hook', '--symbiont', 'claude-code', '--credential', 'registry'];
  const writes: string[] = [];
  const output = [process.stdout, process.stderr].map(stream => spyOn(stream, 'write').mockImplementation(chunk => { writes.push(String(chunk)); return true; }));
  const exit = spyOn(process, 'exit').mockImplementation(code => { throw new ExitSignal(Number(code ?? 0)); });
  try {
    await expect(runHook(args, { preamble })).rejects.toMatchObject({ code: 0 });
    expect(harness.execCalls[0]).toMatchObject({ file: '/opt/future/myco', args: ['hook', ...args] });
    expect(readRefusedHook('unknown-hook', home, Date.now())).toBeNull();
    harness.pinReturns = null;
    await runHook(args, { preamble }).catch(error => {
      if (!(error instanceof ExitSignal && error.code === 0)) throw error;
    });
    expect(writes).toEqual([]);
    expect(readRefusedHook('unknown-hook', home, Date.now())).toMatchObject({ count: 1, lastHook: 'future-hook' });
    expect(refusedHookChecks(home, Date.now())).toEqual([expect.objectContaining({ status: 'warn', detail: expect.stringContaining('future-hook') })]);
  } finally { exit.mockRestore(); for (const stream of output) stream.mockRestore(); fs.rmSync(home, { recursive: true, force: true }); }
});

/**
 * Sentinel thrown by the injected `exit` stub so a test can observe the exit
 * code without the process actually terminating. runLaunchPreamble's exit
 * decisions all flow through `deps.exit`, which the real entry point binds to
 * `process.exit` (never-returns); under test it throws this instead.
 */
class ExitSignal extends Error {
  constructor(public readonly code: number) {
    super(`exit(${code})`);
    this.name = 'ExitSignal';
  }
}

interface ExecCall {
  file: string;
  args: string[];
  options: { input?: Buffer; stdio?: unknown; env?: NodeJS.ProcessEnv };
}

interface Harness {
  deps: LaunchPreambleDeps;
  execCalls: ExecCall[];
  chdirCalls: string[];
  cwd: string;
  pinReturns: string | null;
}

it('selects the explicit MCP folder before resolving its runtime pin without changing process cwd', () => {
  const harness = makeHarness();
  const seen: string[] = [];
  harness.deps.resolveRuntimePin = folder => { seen.push(folder); return null; };
  const folder = path.resolve(os.tmpdir(), 'myco-explicit-project');
  runLaunchPreamble('mcp', ['--credential', 'registry', '--root', folder], harness.deps);
  expect(seen).toEqual([folder]);
  expect(harness.chdirCalls).toEqual([]);
});

/**
 * Build a deps harness with every side-effecting seam stubbed. `pin` is what
 * the runtime-pin resolver returns; `execResult` simulates the re-exec child's
 * exit (numeric status, or an Error to model ENOENT/signal).
 */
function makeHarness(opts: {
  pin?: string | null;
  execPath?: string;
  realpaths?: Record<string, string>;
  execResult?: { status?: number } | Error;
  /** Simulated host platform; defaults to `'darwin'` so POSIX paths run. */
  platform?: NodeJS.Platform;
  /** Set of paths that `existsSync` should report present (Windows resolver). */
  existing?: string[];
  /** PATH search dirs for the bare-alias resolver. */
  pathDirs?: string[];
  /** PATHEXT extensions (lowercased) for the Windows resolver. */
  pathExts?: string[];
} = {}): Harness {
  const execCalls: ExecCall[] = [];
  const chdirCalls: string[] = [];
  const h: Harness = {
    execCalls,
    chdirCalls,
    cwd: '/start/cwd',
    pinReturns: opts.pin ?? null,
    deps: {} as LaunchPreambleDeps,
  };

  const existing = new Set(opts.existing ?? []);
  h.deps = {
    readFd0: () => Buffer.alloc(0),
    execPath: opts.execPath ?? '/usr/local/bin/myco',
    cwd: () => h.cwd,
    chdir: (dir: string) => { chdirCalls.push(dir); h.cwd = dir; },
    exit: (code: number) => { throw new ExitSignal(code); },
    resolveRuntimePin: () => h.pinReturns,
    realpathSync: (p: string) => {
      if (opts.realpaths && p in opts.realpaths) return opts.realpaths[p];
      return p;
    },
    execFileSync: (file: string, args: string[], options: ExecCall['options']) => {
      execCalls.push({ file, args, options });
      if (opts.execResult instanceof Error) throw opts.execResult;
      if (opts.execResult && typeof opts.execResult.status === 'number') {
        const err = new Error('child exited nonzero') as Error & { status: number };
        err.status = opts.execResult.status;
        throw err;
      }
      return Buffer.alloc(0);
    },
    platform: opts.platform ?? 'darwin',
    existsSync: (p: string) => existing.has(p),
    pathDirs: () => opts.pathDirs ?? [],
    pathExts: () => opts.pathExts ?? ['.com', '.exe', '.bat', '.cmd'],
  };
  return h;
}

/** Read fd 0 (Antigravity path) from an injected buffer for the test. */
function withInjectedFd0(buf: Buffer | null, deps: LaunchPreambleDeps): LaunchPreambleDeps {
  return { ...deps, readFd0: () => (buf === null ? Buffer.alloc(0) : buf) };
}

const SAVED_ENV = { ...process.env };
/** Every variable the preamble reads before a hook runs: the manifests' project directories among them. */
const PREAMBLE_ENV = ['MYCO_HOME', 'MYCO_AGENT_SESSION', 'MYCO_TRAMPOLINED', ...Object.values(PROJECT_DIR_ENV_VARS), 'MYCO_PROJECT_ROOT'];
beforeEach(() => {
  for (const k of PREAMBLE_ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of PREAMBLE_ENV) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
  setBufferedStdin(null);
});

describe('runLaunchPreamble — recursion guard is hook-only (MYCO_AGENT_SESSION)', () => {
  it('hook exits 0 when MYCO_AGENT_SESSION is set', () => {
    process.env.MYCO_AGENT_SESSION = '1';
    const h = makeHarness();
    expect(() => runLaunchPreamble('hook', ['session-start', '--symbiont', 'claude-code'], h.deps))
      .toThrow(/exit\(0\)/);
  });

  it('tool still reaches the binary under a Myco agent session (no guard)', () => {
    process.env.MYCO_AGENT_SESSION = '1';
    const h = makeHarness({ pin: null });
    // No pin → falls through and returns; never calls exit.
    expect(() => runLaunchPreamble('tool', ['call', 'myco_search'], h.deps)).not.toThrow();
    expect(h.execCalls).toHaveLength(0);
  });

  it('mcp still reaches the binary under a Myco agent session (no guard)', () => {
    process.env.MYCO_AGENT_SESSION = '1';
    const h = makeHarness({ pin: null });
    expect(() => runLaunchPreamble('mcp', [], h.deps)).not.toThrow();
    expect(h.execCalls).toHaveLength(0);
  });
});

describe('runLaunchPreamble — cwd anchor (hook only)', () => {
  it('chdirs to CLAUDE_PROJECT_DIR when set', () => {
    process.env.CLAUDE_PROJECT_DIR = '/work/project';
    const h = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'claude-code'], h.deps);
    expect(h.chdirCalls).toContain('/work/project');
  });

  it('the project directory the named harness sets wins over another harness\'s', () => {
    process.env.CURSOR_PROJECT_DIR = '/work/cursor';
    process.env.CLAUDE_PROJECT_DIR = '/work/claude';
    for (const [harness, dir] of [['cursor', '/work/cursor'], ['claude-code', '/work/claude']] as const) {
      const h = makeHarness({ pin: null });
      runLaunchPreamble('hook', ['session-start', `--symbiont=${harness}`], h.deps);
      expect({ harness, chdir: h.chdirCalls }).toEqual({ harness, chdir: [dir] });
    }
  });

  it('tries the other harnesses\' project directories in manifest-name order when the named harness sets none', () => {
    // The table's order is the manifests' (by name): Claude Code's before Cursor's before Windsurf's.
    expect(Object.keys(PROJECT_DIR_ENV_VARS)).toEqual([...Object.keys(PROJECT_DIR_ENV_VARS)].sort());
    process.env.WINDSURF_PROJECT_DIR = '/work/windsurf';
    process.env.CURSOR_PROJECT_DIR = '/work/cursor';
    process.env.CLAUDE_PROJECT_DIR = '/work/claude';
    const h = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'codex'], h.deps);
    expect(h.chdirCalls).toEqual(['/work/claude']);
    delete process.env.CLAUDE_PROJECT_DIR;
    const g = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'codex'], g.deps);
    expect(g.chdirCalls).toEqual(['/work/cursor']);
  });

  it('starts in any harness\'s project directory, then MYCO_PROJECT_ROOT, when the named harness sets none', () => {
    process.env.WINDSURF_PROJECT_DIR = '/work/windsurf';
    process.env.MYCO_PROJECT_ROOT = '/work/myco';
    const h = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'codex'], h.deps);
    expect(h.chdirCalls).toEqual(['/work/windsurf']);
    delete process.env.WINDSURF_PROJECT_DIR;
    const g = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'codex'], g.deps);
    expect(g.chdirCalls).toEqual(['/work/myco']);
  });

  it('ignores a "." project-dir value', () => {
    process.env.CLAUDE_PROJECT_DIR = '.';
    const h = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start'], h.deps);
    expect(h.chdirCalls).toHaveLength(0);
  });

  it('does NOT anchor cwd for mcp', () => {
    process.env.CLAUDE_PROJECT_DIR = '/work/project';
    const h = makeHarness({ pin: null });
    runLaunchPreamble('mcp', [], h.deps);
    expect(h.chdirCalls).toHaveLength(0);
  });

  it('does NOT anchor cwd for tool', () => {
    process.env.CLAUDE_PROJECT_DIR = '/work/project';
    const h = makeHarness({ pin: null });
    runLaunchPreamble('tool', ['call', 'myco_search'], h.deps);
    expect(h.chdirCalls).toHaveLength(0);
  });
});

describe('runLaunchPreamble — Antigravity stdin', () => {
  it('chdirs to workspacePaths[0] and re-injects the buffer for the handler', async () => {
    const payload = Buffer.from(JSON.stringify({ workspacePaths: ['/fixture/x'] }), 'utf-8');
    const h = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'antigravity'], withInjectedFd0(payload, h.deps));
    expect(h.chdirCalls).toContain('/fixture/x');
    // The handler's readStdin() must see the buffered payload, not a drained fd 0.
    expect(await readStdin(EMPTY_FD0)).toBe(payload.toString('utf-8'));
  });

  it('non-JSON stdin falls through silently (no chdir, no throw)', () => {
    const h = makeHarness({ pin: null });
    expect(() => runLaunchPreamble('hook', ['--symbiont', 'antigravity'], withInjectedFd0(Buffer.from('not json'), h.deps))).not.toThrow();
    expect(h.chdirCalls).toHaveLength(0);
  });

  it('only reads Antigravity stdin when --symbiont antigravity is present', () => {
    const payload = Buffer.from(JSON.stringify({ workspacePaths: ['/fixture/x'] }), 'utf-8');
    const h = makeHarness({ pin: null });
    runLaunchPreamble('hook', ['session-start', '--symbiont', 'claude-code'], withInjectedFd0(payload, h.deps));
    expect(h.chdirCalls).toHaveLength(0);
  });
});

describe('runLaunchPreamble — pin re-exec', () => {
  it('passes the caller home to the pinned command', () => {
    const home = path.join(os.tmpdir(), 'caller-home');
    process.env.MYCO_HOME = home;
    const h = makeHarness({ pin: '/opt/other/bin/myco' });
    expect(() => runLaunchPreamble('hook', ['session-start', '--symbiont', 'claude-code'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls).toHaveLength(1);
    expect(h.execCalls[0].options.env?.MYCO_HOME).toBe(home);
  });

  it('re-execs when the pin resolves to a different absolute path', () => {
    const h = makeHarness({
      pin: '/opt/myco-dev/bin/myco',
      execPath: '/usr/local/bin/myco',
    });
    expect(() => runLaunchPreamble('hook', ['session-start', '--symbiont', 'claude-code'], h.deps))
      .toThrow(/exit\(0\)/); // propagates child's clean exit
    expect(h.execCalls).toHaveLength(1);
    expect(h.execCalls[0].file).toBe('/opt/myco-dev/bin/myco');
    expect(h.execCalls[0].args).toEqual(['hook', 'session-start', '--symbiont', 'claude-code']);
    expect(h.execCalls[0].options.env?.MYCO_TRAMPOLINED).toBe('1');
  });

  it('tells the pinned binary the job this hook began in, which the binary started inside Bun\'s own job can no longer read', () => {
    for (const held of ['holds', 'free'] as const) {
      recordStartingJob({ [STARTING_JOB_ENV]: held });
      const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
      expect(() => runLaunchPreamble('hook', ['stop', '--symbiont', 'claude-code'], h.deps)).toThrow(/exit\(0\)/);
      expect(h.execCalls[0].options.env?.[STARTING_JOB_ENV]).toBe(held);
    }
  });

  it('records the job a hook began in before the preamble can re-exec', async () => {
    recordStartingJob({ [STARTING_JOB_ENV]: 'holds' });
    const saved = process.env[STARTING_JOB_ENV];
    process.env[STARTING_JOB_ENV] = 'free';
    let seen: string | undefined;
    const stop = new Error('the preamble was reached');
    try {
      await expect(runHook(['stop', '--symbiont', 'claude-code'], {
        preamble: () => {
          seen = startingJobEnv()[STARTING_JOB_ENV];
          throw stop;
        },
      })).rejects.toBe(stop);
    } finally {
      if (saved === undefined) delete process.env[STARTING_JOB_ENV];
      else process.env[STARTING_JOB_ENV] = saved;
    }
    expect(seen).toBe('free');
  });

  it('does NOT re-exec when the pin realpath equals this binary', () => {
    const h = makeHarness({
      pin: '/usr/local/bin/myco',
      execPath: '/opt/real/myco',
      realpaths: { '/usr/local/bin/myco': '/opt/real/myco', '/opt/real/myco': '/opt/real/myco' },
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).not.toThrow();
    expect(h.execCalls).toHaveLength(0);
  });

  it('re-execs a bare-alias pin ("myco-dev") so the PATH-resolved alias handles the hook (loop-guarded)', () => {
    // The runtime.command alias contract (hook-guard alias tests): a bare alias
    // redirects to its PATH-resolved binary, exactly as the retired launcher did.
    // We can't cheaply prove a bare alias resolves to self, so we exec it; the
    // MYCO_TRAMPOLINED guard the re-exec sets stops a self-alias from recursing.
    const h = makeHarness({ pin: 'myco-dev', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('hook', ['session-start', '--symbiont', 'codex'], h.deps))
      .toThrow(/exit\(0\)/);
    expect(h.execCalls).toHaveLength(1);
    expect(h.execCalls[0].file).toBe('myco-dev');
    expect(h.execCalls[0].args).toEqual(['hook', 'session-start', '--symbiont', 'codex']);
    expect(h.execCalls[0].options.env?.MYCO_TRAMPOLINED).toBe('1');
  });

  it('does NOT re-exec when MYCO_TRAMPOLINED is already set', () => {
    process.env.MYCO_TRAMPOLINED = '1';
    const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).not.toThrow();
    expect(h.execCalls).toHaveLength(0);
  });

  it('returns immediately when MYCO_TRAMPOLINED set and no pin (production idempotent path)', () => {
    process.env.MYCO_TRAMPOLINED = '1';
    const h = makeHarness({ pin: null });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).not.toThrow();
    expect(h.execCalls).toHaveLength(0);
  });

  it('re-exec for mcp passes [mcp, ...argv]', () => {
    const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('mcp', [], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].args).toEqual(['mcp']);
  });

  it('tool re-execs on a pin alone — the decision is vault-independent', () => {
    // The preamble consults only the runtime pin (a filesystem walk), never a
    // myco.yaml vault gate, so a pinned `myco tool call` re-execs even on a
    // host with no project vault. cli.ts runs this BEFORE its myco.yaml gate.
    const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('tool', ['call', 'myco_search', '--json'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe('/opt/myco-dev/bin/myco');
    expect(h.execCalls[0].args).toEqual(['tool', 'call', 'myco_search', '--json']);
    expect(h.execCalls[0].options.env?.MYCO_TRAMPOLINED).toBe('1');
  });

  it('feeds the Antigravity buffer to the child via input on re-exec', () => {
    const payload = Buffer.from(JSON.stringify({ workspacePaths: ['/fixture/x'] }), 'utf-8');
    const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('hook', ['--symbiont', 'antigravity'], withInjectedFd0(payload, h.deps)))
      .toThrow(/exit\(0\)/);
    expect(h.execCalls[0].options.input).toEqual(payload);
  });

  it('does NOT setBufferedStdin on the re-exec path (buffer goes to the child, not this process)', async () => {
    const payload = Buffer.from(JSON.stringify({ workspacePaths: ['/fixture/x'] }), 'utf-8');
    const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('hook', ['--symbiont', 'antigravity'], withInjectedFd0(payload, h.deps)))
      .toThrow(/exit\(0\)/);
    // This process re-exec'd, so no in-process buffer was set; readStdin falls
    // through to its fd-0 read, here a drained one → '{}'.
    expect(await readStdin(EMPTY_FD0)).toBe('{}');
  });
});

describe('runLaunchPreamble — Windows pin PATHEXT resolution', () => {
  it('resolves a bare-alias pin to <dir>/myco-dev.cmd on win32 and execs THAT', () => {
    // execFileSync with shell:false does not apply PATHEXT, so the bare alias
    // must be resolved to its `.cmd` shim before exec or it ENOENTs → exit(0)
    // → capture goes dark for the pinned project.
    const aliasDir = 'C:\\tools\\bin';
    const resolved = path.join(aliasDir, 'myco-dev.cmd');
    const h = makeHarness({
      pin: 'myco-dev',
      execPath: 'C:\\Program Files\\myco\\myco.exe',
      platform: 'win32',
      pathDirs: [aliasDir],
      existing: [resolved],
    });
    expect(() => runLaunchPreamble('hook', ['session-start', '--symbiont', 'codex'], h.deps))
      .toThrow(/exit\(0\)/);
    expect(h.execCalls).toHaveLength(1);
    expect(h.execCalls[0].file).toBe(resolved);
    expect(h.execCalls[0].args).toEqual(['hook', 'session-start', '--symbiont', 'codex']);
    expect(h.execCalls[0].options.env?.MYCO_TRAMPOLINED).toBe('1');
  });

  it('honors PATHEXT order — picks .exe over .cmd when both exist', () => {
    const aliasDir = 'C:\\tools\\bin';
    const exe = path.join(aliasDir, 'myco-dev.exe');
    const cmd = path.join(aliasDir, 'myco-dev.cmd');
    const h = makeHarness({
      pin: 'myco-dev',
      platform: 'win32',
      pathDirs: [aliasDir],
      pathExts: ['.exe', '.cmd'],
      existing: [exe, cmd],
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe(exe);
  });

  it('searches PATH dirs in order and stops at the first match', () => {
    const dir1 = 'C:\\a';
    const dir2 = 'C:\\b';
    const hit = path.join(dir2, 'myco-dev.cmd');
    const h = makeHarness({
      pin: 'myco-dev',
      platform: 'win32',
      pathDirs: [dir1, dir2],
      existing: [hit],
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe(hit);
  });

  it('resolves an extensionless absolute pin to pin + ext on win32', () => {
    const pin = 'C:\\opt\\myco-dev\\myco-dev';
    const resolved = pin + '.cmd';
    const h = makeHarness({
      pin,
      platform: 'win32',
      existing: [resolved],
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe(resolved);
  });

  it('leaves an absolute extensioned pin unchanged when it exists', () => {
    const pin = 'C:\\Program Files\\myco-dev\\myco.exe';
    const h = makeHarness({
      pin,
      platform: 'win32',
      existing: [pin],
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe(pin);
  });

  it('falls back to the original pin when nothing resolves (ENOENT path still applies)', () => {
    const h = makeHarness({
      pin: 'myco-dev',
      platform: 'win32',
      pathDirs: ['C:\\nowhere'],
      existing: [], // nothing on disk
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    // Original bare alias is exec'd unchanged, so the existing ENOENT→exit(0)
    // guard governs the outcome exactly as before.
    expect(h.execCalls[0].file).toBe('myco-dev');
  });

  it('POSIX: never juggles extensions — a bare-alias pin is exec\'d verbatim', () => {
    const h = makeHarness({
      pin: 'myco-dev',
      platform: 'darwin',
      // existing/pathDirs present but must be ignored off-Windows.
      pathDirs: ['/usr/local/bin'],
      existing: ['/usr/local/bin/myco-dev.cmd'],
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe('myco-dev');
  });

  it('POSIX: an absolute extensionless pin is exec\'d verbatim', () => {
    const pin = '/opt/myco-dev/bin/myco';
    const h = makeHarness({ pin, platform: 'darwin', existing: [pin + '.cmd'] });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
    expect(h.execCalls[0].file).toBe(pin);
  });
});

describe('runLaunchPreamble — re-exec exit semantics', () => {
  it('propagates a numeric child status', () => {
    const h = makeHarness({
      pin: '/opt/myco-dev/bin/myco',
      execPath: '/usr/local/bin/myco',
      execResult: { status: 3 },
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(3\)/);
  });

  it('ENOENT on a hook re-exec exits 0 (fail-open)', () => {
    const enoent = new Error('spawn ENOENT') as Error & { code: string };
    enoent.code = 'ENOENT';
    const h = makeHarness({
      pin: '/opt/myco-dev/bin/myco',
      execPath: '/usr/local/bin/myco',
      execResult: enoent,
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
  });

  it('ENOENT on a tool re-exec exits 1', () => {
    const enoent = new Error('spawn ENOENT') as Error & { code: string };
    enoent.code = 'ENOENT';
    const h = makeHarness({
      pin: '/opt/myco-dev/bin/myco',
      execPath: '/usr/local/bin/myco',
      execResult: enoent,
    });
    expect(() => runLaunchPreamble('tool', ['call', 'x'], h.deps)).toThrow(/exit\(1\)/);
  });

  it('a signal/spawn failure (no numeric status) exits 0 for hook', () => {
    const h = makeHarness({
      pin: '/opt/myco-dev/bin/myco',
      execPath: '/usr/local/bin/myco',
      execResult: new Error('killed by signal'),
    });
    expect(() => runLaunchPreamble('hook', ['session-start'], h.deps)).toThrow(/exit\(0\)/);
  });

  it('a signal/spawn failure (no numeric status) exits 1 for mcp', () => {
    const h = makeHarness({
      pin: '/opt/myco-dev/bin/myco',
      execPath: '/usr/local/bin/myco',
      execResult: new Error('killed by signal'),
    });
    expect(() => runLaunchPreamble('mcp', [], h.deps)).toThrow(/exit\(1\)/);
  });
});

it('ignores incidental launch-directory runtime pins for client-root MCP connections', () => {
  const harness = makeHarness();
  harness.deps.resolveRuntimePin = () => { throw new Error('Client roots have not arrived'); };
  runLaunchPreamble('mcp', ['--credential', 'registry', '--client-roots'], harness.deps);
  expect(harness.execCalls).toEqual([]);
  expect(harness.chdirCalls).toEqual([]);
});
