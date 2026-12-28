import { describe, expect, test, beforeEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LaunchdServiceManager, type LaunchctlRunner } from '../../packages/myco/src/member/legacy-service/launchd';

class FakeRunner implements LaunchctlRunner {
  calls: string[][] = [];
  printResponse = '';
  printExitCode = 0;
  printResponses: Array<{ stdout: string; exitCode: number }> = [];
  exitAfterBootout = true;
  /** Map from first arg ("kickstart", "kill", ...) to forced exit code+stdout. */
  exitOverrides: Map<string, { stdout: string; exitCode: number }> = new Map();
  async run(args: string[]): Promise<{ stdout: string; exitCode: number }> {
    this.calls.push(args);
    if (args[0] === 'print') {
      return this.printResponses.shift()
        ?? { stdout: this.printResponse, exitCode: this.printExitCode };
    }
    const override = this.exitOverrides.get(args[0]);
    if (override) return override;
    if (args[0] === 'bootout' && this.exitAfterBootout && this.printResponses.length === 0) {
      this.printExitCode = 1;
      this.printResponse = 'Could not find service';
    }
    return { stdout: '', exitCode: 0 };
  }
}

function tmpHome(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'myco-launchd-')); }

function fakeBinary(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-bin-'));
  const bin = path.join(dir, 'myco');
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return bin;
}

const spec = (home: string) => ({
  label: 'co.goondocks.myco.test',
  variant: 'prod',
  executable: fakeBinary(),
  args: ['daemon'],
  workingDir: home,
  env: { MYCO_HOME: home, PATH: '/usr/bin:/bin' },
  stdoutPath: path.join(home, 'service', 'logs', 'daemon.out.log'),
  stderrPath: path.join(home, 'service', 'logs', 'daemon.err.log'),
  runAtLoad: true,
  keepAlive: true,
  throttleSeconds: 10,
});

describe('LaunchdServiceManager', () => {
  let runner: FakeRunner;
  let home: string;
  let agentsDir: string;
  let mgr: LaunchdServiceManager;

  beforeEach(() => {
    runner = new FakeRunner();
    home = tmpHome();
    agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-agents-'));
    mgr = new LaunchdServiceManager({ runner, agentsDir, uid: 501 });
  });

  test('uninstall runs bootout and removes the plist', async () => {
    const s = spec(home);
    fs.writeFileSync(path.join(agentsDir, s.label + '.plist'), '<plist/>');
    const plistPath = path.join(agentsDir, `${s.label}.plist`);
    runner.calls.length = 0;
    await mgr.uninstall(s.label);
    expect(runner.calls).toEqual([
      ['print', `gui/501/${s.label}`],
      ['bootout', `gui/501/${s.label}`],
      ['print', `gui/501/${s.label}`],
    ]);
    expect(fs.existsSync(plistPath)).toBe(false);
  });

  test('uninstall rejects a failed bootout and preserves the plist', async () => {
    const s = spec(home);
    fs.writeFileSync(path.join(agentsDir, s.label + '.plist'), '<plist/>');
    const plistPath = path.join(agentsDir, `${s.label}.plist`);
    runner.calls.length = 0;
    runner.exitOverrides.set('bootout', { stdout: 'Boot-out failed: 5: Input/output error', exitCode: 5 });

    await expect(mgr.uninstall(s.label)).rejects.toThrow(/launchctl bootout.*failed.*exit 5/i);

    expect(fs.existsSync(plistPath)).toBe(true);
    expect(runner.calls.some((call) => call[0] === 'print')).toBe(true);

    // Nor is the plist removed while launchd still reports the job after its bootout.
    runner.exitOverrides.clear();
    runner.exitAfterBootout = false;
    runner.printResponse = 'pid = 4321\n';
    mgr = new LaunchdServiceManager({ runner, agentsDir, uid: 501, sleep: async () => {} });
    await expect(mgr.uninstall(s.label)).rejects.toThrow(/timed out/i);
    expect(fs.existsSync(plistPath)).toBe(true);
  });

  test('uninstall stops a live launchd job even when its plist is already absent', async () => {
    const label = 'co.goondocks.myco.orphaned';
    runner.printResponses = [
      { stdout: 'pid = 4321\n', exitCode: 0 },
      { stdout: 'Could not find service\n', exitCode: 1 },
    ];

    await mgr.uninstall(label);

    expect(runner.calls).toEqual([
      ['print', `gui/501/${label}`],
      ['bootout', `gui/501/${label}`],
      ['print', `gui/501/${label}`],
    ]);
  });
});
