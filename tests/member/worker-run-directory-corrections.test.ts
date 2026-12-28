import { describe, expect, it, spyOn } from 'bun:test';
import fs from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from '../support/fenced-fs.mjs';
import { writeRunDir, discardRunDir } from '@myco/runner/mcp-config.js';
import * as directories from '@myco/runner/run-directory.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

const CONNECTION = { serverUrl: 'https://deployment.example', projectId: 'project-test', runToken: 'synthetic-run-secret' };
const root = () => removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-home-corrections-')));

describe('run home correction gates', () => {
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
    directories.recoverAbandonedRunDirectories(runs);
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
      expect(existsSync(join(path, directories.RUN_DIRECTORY_MANIFEST))).toBe(true);
    } finally { removal.mockRestore(); }
    discardRunDir(path);
    expect(existsSync(path)).toBe(false);
  });
});
