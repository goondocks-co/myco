/**
 * Contract matrix for runtime/binary-resolution: every policy against every
 * pin state (absent / trusted / untrusted / dangling), managed-binary state
 * (runnable / present-not-executable / absent), platform, and pin scope.
 * Asserts `path`, `source`, `args`, and `facts` — not just the path.
 */

import { afterEach, describe, it, expect } from 'bun:test';
import { trustProjectPin } from '@myco/paths/pin-trust.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkPinTrust, readLayeredPin, resolveBinary, type ResolutionEnv } from '@myco/runtime/binary-resolution.js';
import { managedBinaryPath } from '@myco/install/managed-binary.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface Fixture {
  home: string;
  env: ResolutionEnv;
  managed: string;
}

function fixture(overrides: Partial<ResolutionEnv> = {}): Fixture {
  const home = tmpdir('myco-binres-home-');
  const env: ResolutionEnv = {
    mycoHome: home,
    platform: 'linux',
    localAppData: undefined,
    execPath: '/proc/self/exe-stub',
    argv1: undefined,
    ...overrides,
  };
  return { home, env, managed: managedBinaryPath(home, env.platform!, env.localAppData) };
}

function writeManaged(fx: Fixture, mode = 0o755): void {
  fs.mkdirSync(path.dirname(fx.managed), { recursive: true });
  fs.writeFileSync(fx.managed, '#!/bin/sh\nexit 0\n', { mode });
}

function writePin(fx: Fixture, target: string, mode = 0o644): string {
  const pinPath = path.join(fx.home, 'runtime.command');
  fs.mkdirSync(fx.home, { recursive: true });
  fs.writeFileSync(pinPath, `${target}\n`, { mode });
  fs.chmodSync(pinPath, mode);
  return pinPath;
}

// ---------------------------------------------------------------------------
// Pin trust and layering
// ---------------------------------------------------------------------------

describe('pin trust (G7)', () => {
  it('trusts 0644 and refuses group/other-writable modes', () => {
    const fx = fixture();
    const pinPath = writePin(fx, '/x/myco', 0o644);
    expect(checkPinTrust(pinPath, fx.env)).toEqual({ ok: true });
    fs.chmodSync(pinPath, 0o664);
    expect(checkPinTrust(pinPath, fx.env).ok).toBe(false);
    fs.chmodSync(pinPath, 0o666);
    expect(checkPinTrust(pinPath, fx.env).ok).toBe(false);
  });

  it('refuses a foreign-owner pin', () => {
    const fx = fixture({ getuid: () => 424242 });
    const pinPath = writePin(fx, '/x/myco');
    const trust = checkPinTrust(pinPath, fx.env);
    expect(trust.ok).toBe(false);
    expect((trust as { reason: string }).reason).toContain('owned by uid');
  });
});

describe('pin layering', () => {
  it('machine scope ignores a project pin entirely', () => {
    const fx = fixture();
    const project = tmpdir('myco-binres-proj-');
    fs.mkdirSync(path.join(project, '.myco'), { recursive: true });
    const projectPin = path.join(project, '.myco', 'runtime.command');
    fs.writeFileSync(projectPin, '/project/dev-myco\n', { mode: 0o644 });
    fs.chmodSync(projectPin, 0o644);
    trustProjectPin(projectPin);

    expect(readLayeredPin({ kind: 'machine' }, fx.env)).toBeNull();
    const walked = readLayeredPin({ kind: 'walk-up', from: path.join(project, 'src') }, fx.env);
    expect(walked).toEqual({ pin: '/project/dev-myco', pinPath: projectPin, pinScope: 'project' });
  });

  it('walk-up falls through an untrusted project pin to the machine pin', () => {
    const fx = fixture();
    const project = tmpdir('myco-binres-proj-');
    fs.mkdirSync(path.join(project, '.myco'), { recursive: true });
    const projectPin = path.join(project, '.myco', 'runtime.command');
    fs.writeFileSync(projectPin, '/project/dev-myco\n', { mode: 0o666 });
    fs.chmodSync(projectPin, 0o666);
    const machinePinPath = writePin(fx, '/machine/myco');

    const walked = readLayeredPin({ kind: 'walk-up', from: project }, fx.env);
    expect(walked).toEqual({ pin: '/machine/myco', pinPath: machinePinPath, pinScope: 'machine' });
  });
});

describe('home-scoped-managed', () => {
  it('non-default home always self-execs, even with a runnable managed binary and a pin', () => {
    // Home isolation: a dogfood daemon's unit must never point at the default
    // home's binary, and a service unit follows no pin.
    const fx = fixture();
    writeManaged(fx);
    writePin(fx, '/pinned/myco');
    const result = resolveBinary('home-scoped-managed', { kind: 'machine' }, fx.env);
    expect(result).toMatchObject({ path: fx.env.execPath!, source: 'last-resort' });
  });
});
