import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeApprovedProjectPin } from '../support/project-runtime-pin.js';

const MODULE_PATH = path.resolve('tests/fixtures/install/runtime-redirect.cjs');

type Helpers = {
  readRuntimeHomeBeside: (commandSource: string, traceRefusal?: (reason: string) => void) => string | null;
};

const POSIX = process.platform !== 'win32';

// Fresh require each test so module cache can't carry state between them.
function loadModule(): Helpers {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  delete require.cache[MODULE_PATH];
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(MODULE_PATH) as Helpers;
}

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-redirect-'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// readRuntimeHomeBeside — the runtime.home sibling of the winning command pin
// ---------------------------------------------------------------------------

describe('readRuntimeHomeBeside', () => {

  it('refuses (returns null + traces) a group-writable runtime.home', () => {
    if (!POSIX) return;
    fs.mkdirSync(path.join(tmpRoot, '.myco'));
    const commandSource = path.join(tmpRoot, '.myco', 'runtime.command');
    const homePin = path.join(tmpRoot, '.myco', 'runtime.home');
    writeApprovedProjectPin(tmpRoot, 'runtime.home', '/home/user/.myco-dev');
    fs.chmodSync(homePin, 0o664);
    const traces: string[] = [];
    const { readRuntimeHomeBeside } = loadModule();
    expect(readRuntimeHomeBeside(commandSource, (reason) => traces.push(reason))).toBeNull();
    expect(traces.some((t) => t.includes('writable by group/other'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// maybeRedirect — end-to-end via spawn (process.exit paths)
// ---------------------------------------------------------------------------

describe('maybeRedirect (integration)', () => {
  /** Build a self-contained shim fixture with our own runtime-redirect.cjs. */
  function makeShim(): { shimPath: string; runtimeRedirect: string } {
    const runtimeRedirect = path.join(tmpRoot, 'runtime-redirect.cjs');
    fs.copyFileSync(MODULE_PATH, runtimeRedirect);
    fs.copyFileSync(
      path.resolve('tests/fixtures/install/binary-resolution.cjs'),
      path.join(tmpRoot, 'binary-resolution.cjs'),
    );

    const shimPath = path.join(tmpRoot, 'shim.cjs');
    fs.writeFileSync(
      shimPath,
      [
        '#!/usr/bin/env node',
        `const { maybeRedirect } = require(${JSON.stringify(runtimeRedirect)});`,
        'if (process.env.MYCO_TEST_UNSET_HOME === "1") delete process.env.MYCO_HOME;',
        'maybeRedirect(__filename);',
        'process.stdout.write("shim:" + process.argv.slice(2).join(" "));',
      ].join('\n'),
      { mode: 0o755 },
    );
    return { shimPath, runtimeRedirect };
  }

  /** Make a fresh `~/.myco`-shaped MYCO_HOME and return its absolute path. */
  function makeMycoHome(): string {
    const home = fs.mkdtempSync(path.join(tmpRoot, 'myco-home-'));
    return home;
  }

  // -------------------------------------------------------------------------
  // runtime.home — the winning pin's sibling carries MYCO_HOME to the re-exec
  // -------------------------------------------------------------------------

  /** A pinned binary that prints the MYCO_HOME it was exec'd with. */
  function makeHomeEchoBinary(name: string): string {
    const pinned = path.join(tmpRoot, name);
    fs.writeFileSync(pinned, '#!/bin/sh\nprintf "home=%s" "${MYCO_HOME}"\n', { mode: 0o755 });
    return pinned;
  }

  it('carries a trusted project runtime.home into the re-exec as MYCO_HOME, and keeps an explicit one', () => {
    if (!POSIX) return;
    const { shimPath } = makeShim();
    const home = makeMycoHome();
    const pinned = makeHomeEchoBinary('home-echo.sh');

    // Project-scope pin + sibling runtime.home pointing at a dev home.
    const projectRoot = fs.mkdtempSync(path.join(tmpRoot, 'project-'));
    const devHome = fs.mkdtempSync(path.join(tmpRoot, 'dev-home-'));
    fs.mkdirSync(path.join(projectRoot, '.myco'));
    writeApprovedProjectPin(projectRoot, 'runtime.command', pinned);
    writeApprovedProjectPin(projectRoot, 'runtime.home', devHome);

    // Nothing exported (a `make dev-link` contributor's shell): the pin decides.
    const res = spawnSync(process.execPath, [shimPath], {
      cwd: projectRoot,
      encoding: 'utf-8',
      env: { ...process.env, MYCO_HOME: undefined, MYCO_TEST_UNSET_HOME: '1', MYCO_REDIRECTED: undefined } as NodeJS.ProcessEnv,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe(`home=${devHome}`);

    // An explicit MYCO_HOME outranks the pin — the same order the binary's
    // resolver and the plugin snippet apply, so one project cannot send the CLI
    // to one home and its in-process plugin to another.
    const explicit = spawnSync(process.execPath, [shimPath], {
      cwd: projectRoot,
      encoding: 'utf-8',
      env: { ...process.env, MYCO_HOME: home, MYCO_REDIRECTED: undefined } as NodeJS.ProcessEnv,
    });
    expect(explicit.status).toBe(0);
    expect(explicit.stdout).toBe(`home=${home}`);
  });

  it('refuses an untrusted (group-writable) runtime.home — nothing is exported', () => {
    if (!POSIX) return;
    const { shimPath } = makeShim();
    makeMycoHome();
    const pinned = makeHomeEchoBinary('home-echo-untrusted.sh');
    const devHome = fs.mkdtempSync(path.join(tmpRoot, 'dev-home-untrusted-'));

    // A PROJECT-scope pin, found by the walk from cwd: the machine scope would
    // need MYCO_HOME to locate it, and an explicit MYCO_HOME outranks the home
    // pin, so this gate would pass without the refusal ever running.
    const projectRoot = fs.mkdtempSync(path.join(tmpRoot, 'project-untrusted-'));
    fs.mkdirSync(path.join(projectRoot, '.myco'));
    writeApprovedProjectPin(projectRoot, 'runtime.command', pinned);
    const homePin = path.join(projectRoot, '.myco', 'runtime.home');
    writeApprovedProjectPin(projectRoot, 'runtime.home', devHome);
    fs.chmodSync(homePin, 0o664); // group-writable → refused by G7

    const res = spawnSync(process.execPath, [shimPath], {
      cwd: projectRoot,
      encoding: 'utf-8',
      env: { ...process.env, MYCO_HOME: undefined, MYCO_TEST_UNSET_HOME: '1', MYCO_REDIRECTED: undefined } as NodeJS.ProcessEnv,
    });
    expect(res.status).toBe(0);
    // The untrusted dev-home pin is refused, so nothing is exported and the
    // child resolves its own home.
    expect(res.stdout).toBe('home=');
  });
});
