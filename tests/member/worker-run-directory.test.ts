import { describe, expect, it, spyOn } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from '../support/fenced-fs.mjs';
import { discardRunDir, writeRunDir } from '@myco/runner/mcp-config.js';
import { beginRunProcess, recoverAbandonedRunDirectories, removeOwnedRunDirectoryEntry, RUN_DIRECTORY_MANIFEST } from '@myco/runner/run-directory.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

const CONNECTION = { serverUrl: 'https://deployment.example', projectId: 'project-test', runToken: 'synthetic-run-credential' };
const root = () => removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-recovery-')));

async function worker(runs: string, target: string, processGroup = false, serverUrl = CONNECTION.serverUrl): Promise<{ child: ChildProcess; scratchDir: string }> {
  const script = join(runs, '..', `worker-${crypto.randomUUID()}.ts`);
  writeFileSync(script, `import { writeRunDir } from ${JSON.stringify(resolve('packages/myco/src/runner/mcp-config.ts'))};
import fs from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { beginRunProcess } from ${JSON.stringify(resolve('packages/myco/src/runner/run-directory.ts'))};
const run = writeRunDir(${JSON.stringify(runs)}, 'run_test', ${JSON.stringify({ ...CONNECTION, serverUrl })});
fs.mkdirSync(join(run.scratchDir, 'codex'), { mode: 0o700 });
fs.writeFileSync(join(run.scratchDir, 'codex', 'auth.json'), 'synthetic-provider-credential');
fs.symlinkSync(${JSON.stringify(target)}, join(run.scratchDir, 'login-link'));
if (${processGroup}) {
  const launch = beginRunProcess(run.scratchDir);
  const harness = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: 'ignore', env: process.env });
  launch.started(harness.pid);
}
console.log(run.scratchDir);
setInterval(() => {}, 1000);
`);
  const child = spawn(process.execPath, ['--no-env-file', script], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  const [data] = await once(child.stdout!, 'data');
  return { child, scratchDir: String(data).trim() };
}

async function kill(child: ChildProcess): Promise<void> {
  const closed = once(child, 'close');
  child.kill('SIGKILL');
  await closed;
}

describe('run directory ownership and dead-worker recovery', () => {
  it('reclaims a SIGKILLed worker while preserving another active worker and credential symlink targets', async () => {
    const base = root();
    const runs = join(base, 'runs');
    mkdirSync(runs);
    const login = join(base, 'login.json');
    writeFileSync(login, 'synthetic-login-target');
    const abandoned = await worker(runs, login);
    const active = await worker(runs, login, false, 'https://other-deployment.example');
    try {
      await kill(abandoned.child);
      const recovered = recoverAbandonedRunDirectories(runs);
      expect(recovered.recovered).toBe(1);
      expect(existsSync(abandoned.scratchDir)).toBe(false);
      expect(readFileSync(join(active.scratchDir, 'codex', 'auth.json'), 'utf8')).toBe('synthetic-provider-credential');
      expect(readFileSync(login, 'utf8')).toBe('synthetic-login-target');
      expect(recoverAbandonedRunDirectories(runs).recovered).toBe(0);
    } finally {
      if (abandoned.child.signalCode === null) await kill(abandoned.child);
      await kill(active.child);
    }
    expect(recoverAbandonedRunDirectories(runs).recovered).toBe(1);
  });

  it('preserves unowned, malformed, foreign-machine, and symlinked directories', async () => {
    const runs = root();
    const target = root();
    writeFileSync(join(target, 'auth.json'), 'synthetic-target');
    mkdirSync(join(runs, 'unowned'));
    mkdirSync(join(runs, 'malformed'));
    writeFileSync(join(runs, 'malformed', RUN_DIRECTORY_MANIFEST), '{');
    symlinkSync(target, join(runs, 'linked'));
    const foreign = await worker(runs, target);
    await kill(foreign.child);
    const manifest = JSON.parse(readFileSync(join(foreign.scratchDir, RUN_DIRECTORY_MANIFEST), 'utf8'));
    writeFileSync(join(foreign.scratchDir, RUN_DIRECTORY_MANIFEST), JSON.stringify({ ...manifest, machineId: 'other-machine' }));
    expect(recoverAbandonedRunDirectories(runs).recovered).toBe(0);
    expect(existsSync(join(runs, 'unowned'))).toBe(true);
    expect(readFileSync(join(target, 'auth.json'), 'utf8')).toBe('synthetic-target');
    expect(existsSync(join(foreign.scratchDir, 'mcp.json'))).toBe(true);
  });

  it('refuses disposal with an active harness group or an unfinished launch', async () => {
    const run = writeRunDir(root(), 'run_owned', CONNECTION);
    const launch = beginRunProcess(run.scratchDir)!;
    expect(() => discardRunDir(run.scratchDir)).toThrow();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: 'ignore', env: process.env });
    launch.started(child.pid!);
    try { expect(() => discardRunDir(run.scratchDir)).toThrow(); }
    finally { await kill(child); }
    discardRunDir(run.scratchDir);
    discardRunDir(run.scratchDir);
    expect(existsSync(run.scratchDir)).toBe(false);
  });

  it('preserves a dead worker directory until its registered harness group is gone', async () => {
    const base = root();
    const runs = join(base, 'runs');
    mkdirSync(runs);
    const login = join(base, 'login.json');
    writeFileSync(login, 'synthetic-login-target');
    const abandoned = await worker(runs, login, true);
    const manifest = JSON.parse(readFileSync(join(abandoned.scratchDir, RUN_DIRECTORY_MANIFEST), 'utf8'));
    const pid = manifest.processGroups[0] as number;
    try {
      await kill(abandoned.child);
      expect(recoverAbandonedRunDirectories(runs).recovered).toBe(0);
      expect(existsSync(join(abandoned.scratchDir, 'mcp.json'))).toBe(true);
    } finally {
      process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL');
      if (abandoned.child.signalCode === null) await kill(abandoned.child);
    }
    const deadline = Date.now() + 2_000;
    let recovered = 0;
    while (Date.now() < deadline && recovered === 0) {
      recovered = recoverAbandonedRunDirectories(runs).recovered;
      if (recovered === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(recovered).toBe(1);
    expect(readFileSync(login, 'utf8')).toBe('synthetic-login-target');
  });

  it('keeps attempt metadata private and excludes credentials from ownership records', () => {
    const run = writeRunDir(root(), 'run_manifest', CONNECTION, null, 'attempt-2');
    const path = join(run.scratchDir, RUN_DIRECTORY_MANIFEST);
    const text = readFileSync(path, 'utf8');
    expect(JSON.parse(text)).toMatchObject({ runId: 'run_manifest', attemptId: 'attempt-2', projectId: CONNECTION.projectId, pid: process.pid });
    expect(text).not.toContain(CONNECTION.runToken);
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(run.scratchDir).mode & 0o777).toBe(0o700);
    }
    discardRunDir(run.scratchDir);
  });
});

describe('credentials left in run directories', () => {
  it.each(['symbolic', 'hard'])('leaves the login file a %s link leads to as it is where the link cannot be removed, and scrubs the rest', (kind) => {
    const path = writeRunDir(root(), 'run_link_locked', CONNECTION).scratchDir;
    const target = join(root(), 'auth.json');
    writeFileSync(target, 'synthetic-login-target');
    mkdirSync(join(path, 'codex-home'));
    const link = join(path, 'codex-home', 'auth.json');
    if (kind === 'hard') fs.linkSync(target, link); else symlinkSync(target, link);
    writeFileSync(join(path, 'codex-home', 'config.toml'), 'synthetic-provider-credential');
    const original = fs.unlinkSync;
    const unlink = spyOn(fs, 'unlinkSync').mockImplementation((at) => {
      if (String(at) === link) throw Object.assign(new Error('locked login link'), { code: 'EPERM' });
      return original(at);
    });
    try {
      expect(() => discardRunDir(path)).toThrow('Run credential cleanup failed');
      expect(readFileSync(target, 'utf8')).toBe('synthetic-login-target');
      expect(existsSync(join(path, 'mcp.json'))).toBe(false);
      expect(existsSync(join(path, 'codex-home', 'config.toml'))).toBe(false);
    } finally { unlink.mockRestore(); }
    discardRunDir(path);
  });

  it('sweeps only old legacy credential files under the run root and preserves unknown contents and symlink targets', () => {
    const runs = root();
    const outside = root();
    writeFileSync(join(outside, 'auth.json'), 'synthetic-login-target');
    const old = join(runs, 'run_legacy');
    const unknown = join(runs, 'run_unknown');
    const young = join(runs, 'run_young');
    const linkedHome = join(runs, 'run_linked_home');
    const homeFiles = ['grok-build-home/auth.json', 'grok-build-home/config.toml', 'cursor-home/cli-config.json', 'cursor-home/acp-config.json'];
    for (const path of [old, unknown, young]) {
      mkdirSync(join(path, 'codex-home'), { recursive: true });
      for (const file of homeFiles) {
        mkdirSync(dirname(join(path, file)), { recursive: true });
        writeFileSync(join(path, file), 'synthetic-provider-secret');
      }
      writeFileSync(join(path, 'mcp.json'), 'synthetic-run-secret');
      writeFileSync(join(path, 'codex-home', 'config.toml'), 'synthetic-run-secret');
      symlinkSync(join(outside, 'auth.json'), join(path, 'codex-home', 'auth.json'));
    }
    writeFileSync(join(unknown, 'keep.txt'), 'unknown-owned-content');
    mkdirSync(linkedHome);
    writeFileSync(join(linkedHome, 'mcp.json'), 'synthetic-run-secret');
    symlinkSync(outside, join(linkedHome, 'codex-home'));
    symlinkSync(outside, join(runs, 'linked'));
    const past = new Date(Date.now() - 7 * 24 * 60 * 60 * 1_000);
    for (const path of [old, unknown, linkedHome]) utimesSync(path, past, past);
    recoverAbandonedRunDirectories(runs);
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(join(unknown, 'keep.txt'), 'utf8')).toBe('unknown-owned-content');
    expect(existsSync(join(unknown, 'mcp.json'))).toBe(false);
    expect(existsSync(join(unknown, 'codex-home', 'config.toml'))).toBe(false);
    expect(homeFiles.filter((file) => existsSync(join(unknown, file)))).toEqual([]);
    expect(readFileSync(join(young, 'mcp.json'), 'utf8')).toBe('synthetic-run-secret');
    expect(existsSync(join(linkedHome, 'mcp.json'))).toBe(false);
    expect(readFileSync(join(outside, 'auth.json'), 'utf8')).toBe('synthetic-login-target');
  });

  it('scrubs credentials before an unrelated directory-removal failure and retains retry ownership', () => {
    const path = writeRunDir(root(), 'run_locked', CONNECTION).scratchDir;
    mkdirSync(join(path, 'codex-home'));
    writeFileSync(join(path, 'codex-home', 'config.toml'), 'synthetic-provider-secret');
    writeFileSync(join(path, 'locked.txt'), 'locked-unknown-content');
    const original = fs.rmSync;
    let scrubbedBeforeFailure = false;
    const removal = spyOn(fs, 'rmSync').mockImplementation((at, options) => {
      if (String(at) === join(path, 'locked.txt')) {
        scrubbedBeforeFailure = !existsSync(join(path, 'mcp.json')) && !existsSync(join(path, 'codex-home', 'config.toml'));
        throw Object.assign(new Error('locked entry'), { code: 'EPERM' });
      }
      return original(at, options);
    });
    try {
      expect(() => discardRunDir(path)).toThrow('Run directory cleanup failed');
      expect(scrubbedBeforeFailure).toBe(true);
      expect(existsSync(join(path, 'mcp.json'))).toBe(false);
      expect(existsSync(join(path, 'codex-home', 'config.toml'))).toBe(false);
      expect(existsSync(join(path, RUN_DIRECTORY_MANIFEST))).toBe(true);
    } finally { removal.mockRestore(); }
    discardRunDir(path);
    expect(existsSync(path)).toBe(false);
  });
});

it('removes only an owned direct child and refuses traversal, manifest deletion and foreign ownership', () => {
  const path = writeRunDir(root(), 'run_entry_validation', CONNECTION).scratchDir;
  const target = root();
  writeFileSync(join(target, 'keep.txt'), 'outside-content');
  symlinkSync(target, join(path, 'repo'));
  try {
    removeOwnedRunDirectoryEntry(path, 'repo');
    expect(existsSync(join(path, 'repo'))).toBe(false);
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('outside-content');
    expect(readFileSync(join(path, 'mcp.json'), 'utf8')).toContain(CONNECTION.runToken);
    for (const entry of ['', '.', '..', '../outside', 'repo/source.txt', 'repo\\source.txt', RUN_DIRECTORY_MANIFEST]) {
      expect(() => removeOwnedRunDirectoryEntry(path, entry)).toThrow('Invalid run directory entry');
    }
    expect(() => removeOwnedRunDirectoryEntry(target, 'keep.txt')).toThrow('belongs to another owner');
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('outside-content');
  } finally { discardRunDir(path); }
});
