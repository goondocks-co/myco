import { readWindowsAction } from '@myco/runtime/windows-task.js';
/**
 * The unit that runs the Deployment when its owner logs in.
 *
 * Rendered rather than installed: the three platforms cannot be exercised on
 * one machine, and what a unit says is what decides whether a Deployment comes
 * back after a reboot. Each assertion below is a way a service fails quietly
 * when the unit omits it.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readTestProcessGroupId } from '../../scripts/test-process-tree.ts';
import { testExecHelper } from '../../scripts/test-service-exec.ts';

import {
  SERVER_UNIT,
  ServicePathUnsupported,
  ServicePlatformUnsupported,
  assertInstalledBinary,
  assertUnquotablePath,
  defaultSpec,
  platformDetachedSpawner,
  reloadServiceDetached,
  renderUnit,
  servicePaths,
} from '@myco/server/service.js';

const HOME = '/Users/dev';
const BINARY = '/Users/dev/.myco/bin/myco';
const PLATFORMS = ['darwin', 'linux', 'win32'] as const;

const rendered = (platform: typeof PLATFORMS[number]): string => {
  const spec = defaultSpec(BINARY, HOME, platform);
  return renderUnit(spec, servicePaths(spec, platform), platform);
};

describe('the per-user service unit', () => {
  for (const platform of PLATFORMS) {
    it(`runs the binary's own \`server run\` on ${platform}`, () => {
      const unit = rendered(platform);
      expect(unit).toContain(BINARY);
      expect(unit).toContain('server');
      expect(unit).toContain('run');
      expect(unit).toMatch(platform === 'darwin'
        ? /<string>--target<\/string>\s*<string>local<\/string>/
        : /server run --target local/);
    });

    it(`sends both streams somewhere readable on ${platform}`, () => {
      const spec = defaultSpec(BINARY, HOME, platform);
      const paths = servicePaths(spec, platform);
      expect(paths.outLog).toBe(join(HOME, '.myco', 'logs', 'server.log'));
      expect(paths.errLog).toBe(join(HOME, '.myco', 'logs', 'server.error.log'));
      if (platform === 'win32') {
        expect(readWindowsAction(rendered(platform))?.logName).toBe('server');
        return;
      }
      expect(rendered(platform)).toContain(paths.outLog);
      expect(rendered(platform)).toContain(paths.errLog);
    });

    it(`comes back when it exits on ${platform}`, () => {
      const unit = rendered(platform);
      const restarts = platform === 'darwin' ? 'KeepAlive' : platform === 'linux' ? 'Restart=on-failure' : '<Repetition>';
      expect(unit).toContain(restarts);
    });
  }

  it('waits for the network on the platform whose units order against it', () => {
    // A Deployment that starts before the network is up fails its first work
    // and stays down until someone notices.
    expect(rendered('linux')).toContain('After=network-online.target');
    expect(rendered('darwin')).toContain('NetworkState');
  });

  it('declares a PATH on every platform, so a run can find the harnesses a login shell would', () => {
    for (const platform of PLATFORMS) {
      const spec = defaultSpec(BINARY, HOME, platform);
      expect({ platform, hasLocalBin: spec.pathEnv.includes(join(HOME, '.local', 'bin')) })
        .toEqual({ platform, hasLocalBin: true });
      const unit = renderUnit(spec, servicePaths(spec, platform), platform);
      if (platform === 'win32') expect(readWindowsAction(unit)?.folders).toEqual([join(HOME, '.local', 'bin'), dirname(BINARY)]);
      else expect(unit).toContain(spec.pathEnv);
    }
    expect(rendered('linux')).toContain(`Environment=PATH=${defaultSpec(BINARY, HOME).pathEnv}`);
  });

  it('names the same service on every platform it records one under', () => {
    expect(rendered('darwin')).toContain(SERVER_UNIT.label);
    expect(servicePaths(defaultSpec(BINARY, HOME), 'darwin').unitFile)
      .toBe(join(HOME, 'Library', 'LaunchAgents', `${SERVER_UNIT.label}.plist`));
    expect(servicePaths(defaultSpec(BINARY, HOME), 'linux').unitFile)
      .toBe(join(HOME, '.config', 'systemd', 'user', 'myco-server.service'));
  });
});

describe('the binary path a unit can name', () => {
  it('refuses whitespace rather than quoting it', () => {
    expect(() => assertUnquotablePath('/Users/dev/My Apps/myco')).toThrow(ServicePathUnsupported);
    expect(() => assertUnquotablePath('/Users/dev/My Apps/myco')).toThrow(/whitespace/);
  });

  it('refuses a relative path, which resolves against whatever the platform starts it in', () => {
    expect(() => assertUnquotablePath('./myco')).toThrow(ServicePathUnsupported);
  });

  it('refuses to render a unit for a path it cannot name', () => {
    const spec = defaultSpec('/Users/dev/My Apps/myco', HOME);
    expect(readWindowsAction(renderUnit(defaultSpec(spec.binaryPath, HOME, 'win32'), servicePaths(spec, 'win32'), 'win32'))?.binaryPath).toBe(spec.binaryPath);
    for (const platform of ['darwin', 'linux'] as const) {
      expect(() => renderUnit(spec, servicePaths(spec, platform), platform)).toThrow(ServicePathUnsupported);
    }
  });

  it('refuses to run anything but the installed binary', () => {
    // A source checkout runs the CLI through a runtime, and a unit written from
    // that names a program answering `server run` with a usage error.
    expect(() => assertInstalledBinary('/opt/homebrew/bin/bun')).toThrow(ServicePathUnsupported);
    expect(() => assertInstalledBinary('/usr/local/bin/node')).toThrow(/installed myco binary/);
    expect(() => assertInstalledBinary(BINARY)).not.toThrow();
    // The Windows binary name is accepted wherever the path is absolute for the
    // platform doing the install; the path always comes from this process.
    expect(() => assertInstalledBinary('/Myco/bin/myco.exe')).not.toThrow();
  });

  it('refuses a platform it defines no service for, rather than writing a unit nothing reads', () => {
    const spec = defaultSpec(BINARY, HOME);
    expect(() => servicePaths(spec, 'freebsd' as NodeJS.Platform)).toThrow(ServicePlatformUnsupported);
  });
});

describe('what a Deployment on this machine never reaches for', () => {
  it('runs the binary directly in every unit, never through an interpreter', () => {
    for (const platform of PLATFORMS) {
      const unit = rendered(platform);
      expect({ platform, viaInterpreter: /\b(node|npx|npm|bun)\b/.test(unit) }).toEqual({ platform, viaInterpreter: false });
      expect({ platform, viaContainer: /\bdocker\b/.test(unit) }).toEqual({ platform, viaContainer: false });
    }
  });
});

function reloadHome(prefix = 'myco-reload-') {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, [Symbol.dispose]: () => rmSync(path, { recursive: true, force: true }) };
}

describe('a unit loaded again from a process of its own', () => {
  const withUnit = (home: string): ReturnType<typeof defaultSpec> => {
    const spec = defaultSpec(BINARY, home);
    const { unitFile } = servicePaths(spec, 'darwin');
    mkdirSync(dirname(unitFile), { recursive: true });
    writeFileSync(unitFile, '<plist/>');
    return spec;
  };

  /**
   * Run the reload helper through a real `/bin/sh` against a fake `launchctl`.
   * The unit starts loaded as process 100. `unload` leaves it listed, still as
   * process 100, for `lingers` more `list` calls — the teardown the legacy verb
   * does not wait for. `load` registers it as process 200 only from attempt
   * `loadsFrom` on; `list` answers only for a registered unit, whatever `load`
   * exits with. `sleep` is a no-op, so waiting costs nothing.
   */
  function reloadAgainst(home: string, { loadsFrom = 1, lingers = 0, replacing = 100 as number | undefined } = {}): { status: boolean; calls: string; log: string; spawned: string[][] } {
    const spec = withUnit(home);
    const bin = join(home, 'bin');
    mkdirSync(bin);
    const record = join(home, 'launchctl.calls');
    const listed = join(home, 'listed');
    const linger = join(home, 'linger');
    const attempts = join(home, 'loads');
    writeFileSync(listed, '100');
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'launchctl'), [
      '#!/bin/sh',
      `printf '%s|' "$@" >> '${record}'; echo >> '${record}'`,
      'case "$1" in',
      `  unload) echo ${lingers} > '${linger}' ;;`,
      `  load) n=$(( $(cat '${attempts}' 2>/dev/null || echo 0) + 1 )); echo $n > '${attempts}'`,
      `        if [ $n -ge ${loadsFrom} ]; then rm -f '${linger}'; echo 200 > '${listed}'; else echo 'Load failed: 5: Input/output error'; fi ;;`,
      '  list)',
      `        if [ -f '${linger}' ]; then left=$(cat '${linger}'); if [ "$left" -le 0 ]; then rm -f '${listed}' '${linger}'; else echo $((left - 1)) > '${linger}'; fi; fi`,
      `        [ -f '${listed}' ] || exit 113`,
      `        printf '{\\n\\t"PID" = %s;\\n\\t"Label" = "x";\\n};\\n' "$(cat '${listed}')" ;;`,
      'esac',
      'exit 0',
    ].join('\n'), { mode: 0o755 });
    const spawned: string[][] = [];
    let log = '';
    const status = reloadServiceDetached(spec, {
      platform: 'darwin',
      ...(replacing === undefined ? {} : { replacing }),
      spawnDetached: (command, args, logFile) => {
        spawned.push([command, args[0]!, logFile, ...args.slice(3)]);
        const run = spawnSync(command, [...args], { env: { PATH: `${bin}:/bin:/usr/bin` }, encoding: 'utf8' });
        log = `${run.stdout}${run.stderr}`;
        return run.status === 0;
      },
    });
    return { status, calls: existsSync(record) ? readFileSync(record, 'utf8') : '', log, spawned };
  }

  const loads = (calls: string): number => calls.split('\n').filter((line) => line.startsWith('load|')).length;

  it('unloads the unit and loads it again, in a detached shell whose output goes to the unit\'s error log', () => {
    using scratch = reloadHome('myco reload ');
    const { unitFile, errLog } = servicePaths(defaultSpec(BINARY, scratch.path), 'darwin');
    const result = reloadAgainst(scratch.path);
    expect(result.status).toBe(true);
    expect(result.spawned).toEqual([['/bin/sh', '-c', errLog, SERVER_UNIT.label, unitFile, '100']]);
    expect(result.calls).toBe(`unload|${unitFile}|\nlist|${SERVER_UNIT.label}|\nload|-w|${unitFile}|\nlist|${SERVER_UNIT.label}|\nlist|${SERVER_UNIT.label}|\n`);
    expect(result.log).toMatch(/myco reload of co\.goondocks\.myco-server: unloading\n.*: loaded again as process 200\n$/);
  });

  it('waits for launchd to let go of the unit it unloaded before loading it, so the job being torn down is never taken for the new one', () => {
    using scratch = reloadHome();
    const result = reloadAgainst(scratch.path, { lingers: 3 });
    expect(result.status).toBe(true);
    const calls = result.calls.split('\n');
    // Four lists after the unload (three still naming process 100), then the load.
    expect(calls.slice(1, 5).every((line) => line.startsWith('list|'))).toBe(true);
    expect(calls[5]!.startsWith('load|')).toBe(true);
    expect(result.log).toContain('loaded again as process 200');
  });

  it('does not take the process it replaces for the reloaded unit, even when the teardown outlasts its wait', () => {
    using scratch = reloadHome();
    // Listed as process 100 through the whole teardown wait and every load, then gone.
    const result = reloadAgainst(scratch.path, { lingers: 1000, loadsFrom: Number.MAX_SAFE_INTEGER });
    expect(result.status).toBe(false);
    expect(result.log).toContain('still listed 20 s after unload; loading anyway');
    expect(result.log).not.toMatch(/: loaded again/);
    expect(result.log).toMatch(/could not be loaded again/);
  });

  it('loads again until launchd holds the unit, whatever the first load answered', () => {
    using scratch = reloadHome();
    const result = reloadAgainst(scratch.path, { loadsFrom: 2 });
    expect(result.status).toBe(true);
    expect(loads(result.calls)).toBe(2);
    expect(result.log).toContain('Load failed: 5: Input/output error');
    expect(result.log).toContain('not loaded yet; trying again in 1 s');
    expect(result.log).toContain('loaded again as process 200');
  });

  it('gives up after its window and says so in the log, rather than trying forever', () => {
    using scratch = reloadHome();
    const result = reloadAgainst(scratch.path, { loadsFrom: Number.MAX_SAFE_INTEGER });
    expect(result.status).toBe(false);
    // Pauses of 1, 2, 4, 8, 8, 8 s reach the 30 s window on the seventh load.
    expect(loads(result.calls)).toBe(7);
    expect(result.log).toMatch(/could not be loaded again; it runs again at the next login, or once \S+\.plist is loaded by hand\n$/);
  });

  it('says so when it is stopped after the unload', () => {
    if (process.platform === 'win32') return;
    using scratch = reloadHome();
    const spec = withUnit(scratch.path);
    const bin = join(scratch.path, 'bin');
    mkdirSync(bin);
    // The unload stops the helper itself, the way a caller's TERM would.
    writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\n[ "$1" = unload ] && kill -TERM $PPID\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let log = '';
    let status = null as number | null;
    reloadServiceDetached(spec, {
      platform: 'darwin',
      spawnDetached: (command, args) => {
        const run = spawnSync(command, [...args], { env: { PATH: `${bin}:/bin:/usr/bin` }, encoding: 'utf8' });
        log = `${run.stdout}${run.stderr}`;
        status = run.status;
        return true;
      },
    });
    expect(status).toBe(1);
    expect(log).toMatch(/: unloading\n.*: stopped after unload; it runs again at the next login, or once \S+\.plist is loaded by hand\n$/);
  });

  it('starts the helper in a session of its own, so the unload of the unit it serves does not stop it', async () => {
    if (process.platform === 'win32') return;
    using scratch = reloadHome();
    const log = join(scratch.path, 'logs', 'helper.log');
    const probe = process.platform === 'darwin'
      ? `'${testExecHelper('process-info', 'test-process-info.c', ['-lproc']).replaceAll("'", "'\\''")}' $$ pgid`
      : 'ps -o pgid= -p $$';
    expect(platformDetachedSpawner('/bin/sh', ['-c', `echo "$$ $(${probe})"`], log)).toBe(true);
    let text = '';
    for (let i = 0; i < 100 && !/\d+ +\d+/.test(text); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      text = existsSync(log) ? readFileSync(log, 'utf8') : '';
    }
    const [pid, pgid] = text.trim().split(/\s+/).map(Number);
    expect(pid).toBeGreaterThan(0);
    expect(pgid).toBeGreaterThan(0);
    // A session leader leads its own process group; the test runner's group is another.
    expect(pgid).toBe(pid!);
    expect(pgid).not.toBe(readTestProcessGroupId(process.pid));
  });

  it('does nothing without a unit, or on a platform whose service stops its whole group', () => {
    using scratch = reloadHome();
    const never = (): boolean => { throw new Error('nothing should be started'); };
    expect(reloadServiceDetached(defaultSpec(BINARY, scratch.path), { platform: 'darwin', spawnDetached: never })).toBe(false);
    const spec = withUnit(scratch.path);
    expect(reloadServiceDetached(spec, { platform: 'linux', spawnDetached: never })).toBe(false);
    expect(reloadServiceDetached(spec, { platform: 'win32', spawnDetached: never })).toBe(false);
  });
});
