import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readTestProcessGroupId } from '../../scripts/test-process-tree.ts';
import { testExecHelper } from '../../scripts/test-service-exec.ts';

import {
  ServicePathUnsupported,
  assertInstalledBinary,
  defaultSpec,
  platformDetachedSpawner,
  reloadServiceDetached,
  renderUnit,
  servicePaths,
} from '@myco/server/service.js';

const HOME = '/Users/dev';
const BINARY = '/Users/dev/.myco/bin/myco';

describe('the binary path a unit can name', () => {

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

  it('does not take the process it replaces for the reloaded unit, even when the teardown outlasts its wait', () => {
    using scratch = reloadHome();
    // Listed as process 100 through the whole teardown wait and every load, then gone.
    const result = reloadAgainst(scratch.path, { lingers: 1000, loadsFrom: Number.MAX_SAFE_INTEGER });
    expect(result.status).toBe(false);
    expect(result.log).toContain('still listed 20 s after unload; loading anyway');
    expect(result.log).not.toMatch(/: loaded again/);
    expect(result.log).toMatch(/could not be loaded again/);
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
});
