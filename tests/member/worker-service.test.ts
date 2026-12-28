/**
 * A member's worker as a login service.
 *
 * Rendered and installed against a platform that is recorded rather than run:
 * a test that loaded a real launch agent would start a real worker. Each
 * assertion is a way a worker service fails quietly — it runs under another
 * home than the hooks, it cannot find a harness, it writes nowhere, it never
 * comes back, it restarts all day into a refusal, a second install interrupts
 * the worker the first one started, or an uninstall leaves a unit behind.
 */
import { allocateOwnedFixture } from '../support/owned-fixtures.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { setFixturePermissions } from '../helpers/permission-fixture.js';
import path from 'node:path';
import { servicePaths } from '@myco/server/service.js';
import { installWorkerService, listWorkerUnits, uninstallWorkerService, workerServiceSpec, workerServiceUnit, type WorkerServiceTarget } from '@myco/runner/service.js';
import { sweepWorkerServices } from '@myco/cli/worker-service.js';
import { deploymentPath, writeDeploymentMembership } from '@myco/member/registry.js';
import { recordingPlatform } from './helpers/service-platform.js';

const URL_ = 'https://myco.example';

let scratch: string;
let home: string;
let mycoHome: string;
beforeEach(() => {
  scratch = allocateOwnedFixture('myco-worker-service-');
  home = path.join(scratch, 'home');
  mycoHome = path.join(home, '.myco-dev');
  fs.mkdirSync(mycoHome, { recursive: true });
});
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const target = (over: Partial<WorkerServiceTarget> = {}): WorkerServiceTarget => ({
  serverUrl: URL_, mycoHome, binaryPath: path.join(home, '.myco', 'bin', 'myco'), home, platform: 'darwin', ...over,
});

const member = (at = mycoHome, url = URL_): void => {
  writeDeploymentMembership({ serverUrl: url, token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome: at });
};

describe('installing and removing the worker service', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    it(`installs once, leaves a running worker alone on a second install, and removes it on ${platform}`, () => {
      const rec = recordingPlatform();
      const first = installWorkerService(target({ platform }), [], { runner: rec.runner });
      expect(first).toMatchObject({ loaded: true, running: true, changed: true });
      expect(fs.statSync(first.unitFile).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(mycoHome, 'logs'))).toBe(true);

      rec.commands.length = 0;
      expect(installWorkerService(target({ platform }), [], { runner: rec.runner })).toMatchObject({ running: true, changed: false });
      // A PATH that differs because the install ran from another shell is no reason to interrupt a run.
      expect(installWorkerService(target({ platform }), ['/opt/new/bin'], { runner: rec.runner })).toMatchObject({ running: true, changed: false });
      expect(rec.commands.every((line) => /launchctl list|is-enabled|is-active/.test(line))).toBe(true);

      // A unit that runs something else is replaced and restarted.
      const moved = installWorkerService(target({ platform, binaryPath: path.join(home, 'bin', 'myco') }), [], { runner: rec.runner });
      expect(moved).toMatchObject({ running: true, changed: true });
      expect(rec.commands.some((line) => /launchctl load|systemctl --user restart/.test(line))).toBe(true);

      expect(uninstallWorkerService(target({ platform }), { runner: rec.runner })).toMatchObject({ removed: true });
      expect(fs.existsSync(first.unitFile)).toBe(false);
      expect(rec.loaded.size).toBe(0);
    });
  }
});

describe('removing every worker unit a home is responsible for', () => {
  it('removes this home\'s units and units whose membership is gone, and leaves another home\'s live one', () => {
    const rec = recordingPlatform();
    const other = path.join(home, '.myco');
    const gone = path.join(home, '.myco-gone');
    member();
    member(other, 'https://other.example');
    for (const [at, url] of [[mycoHome, URL_], [other, 'https://other.example'], [gone, 'https://gone.example']] as const) {
      installWorkerService(target({ mycoHome: at, serverUrl: url }), [], { runner: rec.runner });
    }
    // A membership whose unit file is already gone is still unregistered.
    member(mycoHome, 'https://second.example');

    rec.commands.length = 0;
    const { removed, kept } = sweepWorkerServices({ mycoHome, home, platform: 'darwin', runner: rec.runner });
    expect(kept).toEqual([]);
    expect(removed.map((file) => path.basename(file)).sort()).toEqual([
      `${workerServiceUnit(URL_, mycoHome).label}.plist`,
      `${workerServiceUnit('https://gone.example', gone).label}.plist`,
    ].sort());
    expect(listWorkerUnits(home, 'darwin').map((u) => u.mycoHome)).toEqual([other]);
    expect(rec.commands).toContain(`launchctl remove ${workerServiceUnit('https://second.example', mycoHome).label}`);
    expect([...rec.loaded]).toEqual([workerServiceUnit('https://other.example', other).label]);
  });

  for (const [damage, reason] of [
    ['malformed', /not a deployment membership|malformed/],
    ['loose', /loose-mode/],
    ['unreadable', /unreadable/],
  ] as const) {
    it(`keeps another home's unit whose membership file is ${damage}, and says so`, () => {
      const rec = recordingPlatform();
      const other = path.join(home, '.myco');
      member(other, 'https://other.example');
      installWorkerService(target({ mycoHome: other, serverUrl: 'https://other.example' }), [], { runner: rec.runner });
      const file = deploymentPath('https://other.example', other);
      if (damage === 'malformed') fs.writeFileSync(file, '{"version":2}', { mode: 0o600 });
      if (damage === 'loose') fs.chmodSync(file, 0o644);
      if (damage === 'unreadable') fs.chmodSync(path.dirname(file), 0o000);
      try {
        const sweep = sweepWorkerServices({ mycoHome, home, platform: 'darwin', runner: rec.runner });
        expect(sweep.removed).toEqual([]);
        expect(sweep.kept).toEqual([{ unitFile: servicePaths(workerServiceSpec(target({ mycoHome: other, serverUrl: 'https://other.example' }), []), 'darwin').unitFile, reason: expect.stringMatching(reason) }]);
        expect(listWorkerUnits(home, 'darwin')).toHaveLength(1);
        expect([...rec.loaded]).toEqual([workerServiceUnit('https://other.example', other).label]);
      } finally {
        setFixturePermissions(path.dirname(file), 0o700);
      }
    });
  }
});
