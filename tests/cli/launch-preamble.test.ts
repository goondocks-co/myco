import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { runLaunchPreamble, type LaunchPreambleDeps } from '@myco/cli/launch-preamble.js';
import { PROJECT_DIR_ENV_VARS } from '@myco/cli/launch-preamble.generated.js';
import { readStdin, setBufferedStdin } from '@myco/hooks/read-stdin.js';
import { recordStartingJob, startingJobEnv, STARTING_JOB_ENV } from '@myco/runtime/spawn-detached.js';
import { runHook } from '@myco/hooks/entry.js';

/** A drained fd 0: a test never reads its own process's stdin, which a caller may hold open without end. */
const EMPTY_FD0 = (): Buffer => Buffer.alloc(0);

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
});

describe('runLaunchPreamble — cwd anchor (hook only)', () => {

  it('the project directory the named harness sets wins over another harness\'s', () => {
    process.env.CURSOR_PROJECT_DIR = '/work/cursor';
    process.env.CLAUDE_PROJECT_DIR = '/work/claude';
    for (const [harness, dir] of [['cursor', '/work/cursor'], ['claude-code', '/work/claude']] as const) {
      const h = makeHarness({ pin: null });
      runLaunchPreamble('hook', ['session-start', `--symbiont=${harness}`], h.deps);
      expect({ harness, chdir: h.chdirCalls }).toEqual({ harness, chdir: [dir] });
    }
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
});

describe('runLaunchPreamble — pin re-exec', () => {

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

  it('feeds the Antigravity buffer to the child via input on re-exec', () => {
    const payload = Buffer.from(JSON.stringify({ workspacePaths: ['/fixture/x'] }), 'utf-8');
    const h = makeHarness({ pin: '/opt/myco-dev/bin/myco', execPath: '/usr/local/bin/myco' });
    expect(() => runLaunchPreamble('hook', ['--symbiont', 'antigravity'], withInjectedFd0(payload, h.deps)))
      .toThrow(/exit\(0\)/);
    expect(h.execCalls[0].options.input).toEqual(payload);
  });
});

describe('runLaunchPreamble — re-exec exit semantics', () => {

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
});

it('ignores incidental launch-directory runtime pins for client-root MCP connections', () => {
  const harness = makeHarness();
  harness.deps.resolveRuntimePin = () => { throw new Error('Client roots have not arrived'); };
  runLaunchPreamble('mcp', ['--credential', 'registry', '--client-roots'], harness.deps);
  expect(harness.execCalls).toEqual([]);
  expect(harness.chdirCalls).toEqual([]);
});
