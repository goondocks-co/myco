import { asset, release, runnerRelease, installGuardian, removeGuardian, digest, shellBinary, healthyLocal } from '../helpers/runner-update.js';
import { afterAll, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterRunnerUpdate, outsideRunnerUpdate, createRunnerUpdateController, runnerUpdateStatePath, cleanupRunnerUpdateGuardian, readRunnerUpdateState, strictRunnerReleaseProbe, runnerUpdateHealthReady, RUNNER_UPDATE_PROBATION_MS, withRunnerUpdateState, type RunnerUpdateDeps } from '../../packages/myco/src/runner/update.js';
import { HELPER_INSTALLATION_WAIT_MS, runRunnerUpdateHelper } from '../../packages/myco/src/runner/update-helper.js';
import { writeInstallMarker, versionBinaryPath } from '../../packages/myco/src/install/managed-binary.js';
import { placeExecutable } from '../../packages/myco/src/install/place-binary.js';
import { runnerProgramVersion } from '../../packages/myco/src/runner/program.js';
import { acquireInstallationLease, beginBinaryPublication, publishAdoptedMarker } from '../../packages/myco/src/install/adoption.js';
import { updateBinary, type BinaryUpdateDeps } from '../../packages/myco/src/upgrade/guarded-binary.js';
import type { ServiceSpec } from '../../packages/myco/src/server/service.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-runner-update-test-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const from = '2.0.0-alpha.1';
const to = '2.0.0-alpha.2';
const releases = [release(to)];
const serviceSpec = (binaryPath: string, home: string): ServiceSpec => ({
  binaryPath, home, pathEnv: '', logDir: home, env: { MYCO_HOME: home },
  unit: { label: 'fixture', unitName: 'fixture', description: 'fixture', args: ['runner', 'run'], logName: 'fixture', restartDelaySeconds: 1 },
});
/** A server action's wait on a clock of its own: each pause is a second, and `during` runs in the first one. */
function waited(during?: () => Promise<unknown>) {
  let clock = 0;
  const said: string[] = [];
  const wait = { platform: 'linux' as const, now: () => clock, say: (line: string) => { said.push(line); },
    sleep: async (ms: number) => { if (clock === 0) await during?.(); clock += ms; } };
  return { wait, said, seconds: () => clock / 1000 };
}
function fixture(label: string) {
  const home = path.join(root, label);
  const binaryPath = path.join(home, 'service-bin', 'myco');
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
  shellBinary(binaryPath, from);
  writeInstallMarker(home, { channel: 'alpha', source: 'curl', bin: path.join(home, 'bin', 'myco') });
  const offered = runnerRelease(home, to);
  const updater = (overrides: RunnerUpdateDeps = {}, currentVersion = from) => createRunnerUpdateController({
    home, serverUrl: 'https://deployment.invalid', binaryPath, currentVersion, serviceSpec: serviceSpec(binaryPath, home), log: () => {},
    deps: { ...offered.update, now: () => 1000, random: () => 0, ...overrides },
  });
  return { home, binaryPath, ...offered, updater };
}

describe('runner release handoff', () => {

  for (const phase of ['placing', 'rollback'] as const) it(`recovers a guardian-less ${phase} transaction after its caller dies`, async () => {
    const f = fixture(`orphan-${phase}`);
    const installed: string[] = [];
    let ownerCheckFails = true;
    const controller = createRunnerUpdateController({ home: f.home, serverUrl: 'https://deployment.invalid', binaryPath: f.binaryPath,
      currentVersion: from, serviceSpec: serviceSpec(f.binaryPath, f.home), platform: 'linux', log: () => {}, deps: {
        fetch: f.fetch, stageDeps: f.stageDeps, probe: () => ({ runs: true }), now: () => 1000,
        serviceInstalled: () => true, presence: () => ownerCheckFails ? 'cannot_tell' : 'absent',
        installGuardian: spec => { installed.push(spec.binaryPath); return installGuardian(); },
      },
    });
    controller.queueManual();
    expect(await controller.idle('caller')).toBe('restart');
    withRunnerUpdateState(f.home, state => { state.transaction!.phase = phase; });
    expect(readRunnerUpdateState(f.home).guardian).toBeUndefined();
    expect(await controller.idle()).toBe('hold');
    expect(installed).toHaveLength(0);
    ownerCheckFails = false;
    expect(await controller.idle()).toBe('hold');
    expect(installed).toHaveLength(1);
    expect(readRunnerUpdateState(f.home).guardian?.binaryPath).toBe(installed[0]);
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
      now: () => 1000, presence: () => 'absent', stop: () => {}, stopped: () => true,
      start: () => ({ unitFile: 'fixture', loaded: true, running: true, changed: true }),
      probe: () => ({ runs: true }), removeGuardian: () => {},
    });
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(from);
  });

  it('refuses an invalid macOS signature and an incorrect --version', () => {
    const f = fixture('probe');
    expect(strictRunnerReleaseProbe(f.source, to, 'darwin').runs).toBe(false);
    expect(strictRunnerReleaseProbe(f.source, '2.9.9', 'linux').runs).toBe(false);
    expect(strictRunnerReleaseProbe(f.source, to, 'linux')).toEqual({ runs: true });
    const cwdProbe = path.join(f.home, 'cwd-probe');
    fs.writeFileSync(cwdProbe, `#!/bin/sh\n[ "$PWD" = '${f.home}' ] || exit 1\nprintf '%s\\n' '${to}'\n`, { mode: 0o755 });
    expect(strictRunnerReleaseProbe(cwdProbe, to, 'linux')).toEqual({ runs: true });
  });

  it('does not stage an older release or repeat the same dashboard request', async () => {
    const f = fixture('no-downgrade');
    let fetched = 0;
    let staged = 0;
    const older = [{ ...releases[0], tag_name: 'myco/v2.0.0-alpha.0' }];
    const controller = createRunnerUpdateController({ home: f.home, serverUrl: 'https://deployment.invalid', binaryPath: f.binaryPath,
      currentVersion: from, serviceSpec: serviceSpec(f.binaryPath, f.home), log: () => {}, deps: {
        now: () => 1000, random: () => 0, serviceInstalled: () => true,
        targetTriple: () => `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch}` as ReturnType<typeof import('../../packages/myco/src/upgrade/release-assets.js').resolveTargetTriple>,
        fetch: (async () => { fetched++; return new Response(JSON.stringify(older), { status: 200 }); }) as unknown as typeof fetch,
        stage: async () => { staged++; throw new Error('older release reached staging'); },
      } });
    const request = { updateRequest: { id: 'older-request', requestedAt: 900 } };
    controller.onContact(request);
    expect(await controller.idle()).toBe('continue');
    controller.onContact(request);
    expect(await controller.idle()).toBe('continue');
    expect(fetched).toBe(1);
    expect(staged).toBe(0);
    expect(controller.contactPayload().latestVersion).toBeNull();
    expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toMatchObject({ requestId: 'older-request', result: 'no_update' });
  });

  it('rolls back when the adopted runner never makes authenticated contact', async () => {
    const f = fixture('rollback');
    const priorGood = '2.0.0-alpha.0';
    const priorGoodFile = versionBinaryPath(f.home, process.platform, priorGood);
    fs.mkdirSync(path.dirname(priorGoodFile), { recursive: true });
    fs.writeFileSync(priorGoodFile, `#!/bin/sh\nprintf '%s\\n' '${priorGood}'\n`, { mode: 0o755 });
    let removals = 0;
    const retryRemoveGuardian = () => {
      expect(fs.existsSync(versionBinaryPath(f.home, process.platform, to))).toBe(true);
      expect(readRunnerUpdateState(f.home).cleanup?.failedVersion).toBe(to);
      if (++removals === 1) throw new Error('guardian removal temporarily failed');
    };
    const controller = f.updater({ removeGuardian: retryRemoveGuardian });
    expect(await controller.idle()).toBe('restart');
    const previousMarker = JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'));
    writeInstallMarker(f.home, { channel: 'stable', source: 'npm', bin: path.join(f.home, 'other-bin'), prerelease: false });
    let running = true;
    await expect(runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
      now: (() => { let tick = 0; return () => tick += 5000; })(), presence: () => 'absent', wait: async () => {},
      stop: () => { running = false; }, stopped: () => !running,
      start: () => { running = true; return { unitFile: 'fixture', loaded: true, running: true, changed: true }; },
      probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'),
      removeGuardian: retryRemoveGuardian,
    })).rejects.toThrow('guardian removal temporarily failed');
    expect(fs.readdirSync(path.join(f.home, 'bin', 'versions')).sort()).toEqual([priorGood, from, to]);
    expect(readRunnerUpdateState(f.home).cleanup?.failedVersion).toBe(to);
    controller.startup();
    expect(removals).toBe(2);
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(from);
    expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']?.result).toBe('failed');
    expect(readRunnerUpdateState(f.home).blockedVersions?.[to]).toBeUndefined();
    expect(fs.readdirSync(path.join(f.home, 'bin', 'versions')).sort()).toEqual([priorGood, from]);
    expect(readRunnerUpdateState(f.home).cleanup).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toEqual(previousMarker);
    // By itself it waits hours, since each try stops the runner; a person's request below does not wait.
    const failedAt = readRunnerUpdateState(f.home).lastResults!['https://deployment.invalid']!.at;
    expect(await f.updater({ now: () => failedAt + 5 * 3_600_000, fetch: (() => { throw new Error('looked too soon'); }) as unknown as typeof fetch }).idle()).toBe('continue');
    expect(readRunnerUpdateState(f.home).failures).toBe(0);
    expect((await controller.check()).latestVersion).toBe(to);
    expect(readRunnerUpdateState(f.home).blockedVersions?.[to]).toBeUndefined();
    controller.onContact({ updateRequest: { id: 'retry-failed-release', requestedAt: 1100, clearBlock: true } });
    expect(await controller.idle()).toBe('restart');
    expect(readRunnerUpdateState(f.home).transaction?.requestId).toBe('retry-failed-release');
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(from);
  });

  it.skipIf(process.platform === 'win32')('recovers after its supervised helper is killed just after service unload', async () => {
    const f = fixture('guardian-crash');
    let guardian: ServiceSpec | undefined;
    const controller = f.updater({ installGuardian: spec => { guardian = spec; return installGuardian(); } });
    expect(await controller.idle()).toBe('restart');
    expect(guardian?.binaryPath).toBe(path.join(f.home, 'runner', 'guardian', 'myco'));
    expect(guardian?.binaryPath).not.toBe(f.binaryPath);
    expect(fs.readFileSync(versionBinaryPath(f.home, process.platform, from), 'utf8')).toContain(from);
    expect(guardian?.unit.args).toEqual(['runner', '__apply-update', path.join(f.home, 'runner', 'update.json')]);
    const sentinel = path.join(f.home, 'runner-service-unloaded');
    const script = path.join(f.home, 'crash-helper.ts');
    const helperSource = path.resolve('packages/myco/src/runner/update-helper.ts');
    const stateFile = path.join(f.home, 'runner', 'update.json');
    fs.writeFileSync(script, `import fs from 'node:fs';\nimport { runRunnerUpdateHelper } from ${JSON.stringify(helperSource)};\nawait runRunnerUpdateHelper(${JSON.stringify(stateFile)}, { now: () => 2000, presence: () => 'absent', probe: () => ({ runs: true }), stop: () => { fs.writeFileSync(${JSON.stringify(sentinel)}, 'stopped'); process.kill(process.pid, 'SIGKILL'); }, stopped: () => true, removeGuardian: () => {} });\n`);
    const first = spawnSync(process.execPath, [script], { cwd: f.home, env: process.env, timeout: 5000 });
    expect(first.signal).toBe('SIGKILL');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('stopped');
    expect(readRunnerUpdateState(f.home).transaction?.phase).toBe('waiting');
    let starts = 0, running = false;
    await runRunnerUpdateHelper(stateFile, {
      now: () => 3000, presence: () => 'absent', stop: () => { running = false; }, stopped: () => !running,
      start: () => {
        starts++; running = true;
        withRunnerUpdateState(f.home, (state) => { if (state.transaction?.phase === 'adopted') state.transaction.phase = 'healthy'; });
        return { unitFile: 'fixture', loaded: true, running: true, changed: true };
      },
      probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'),
      removeGuardian,
    });
    expect(starts).toBe(1);
    expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']?.result).toBe('updated');
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(to);
  });
});

const sourceFrom = '0.0.0-dev+commit.bfirst';
const sourceTo = '0.0.0-dev+commit.bsecond';
const sourceCommit = 'a'.repeat(40);
function localFixture(label: string, currentVersion = from, overrides: RunnerUpdateDeps = {}) {
  const f = fixture(label);
  shellBinary(f.binaryPath, currentVersion);
  if (currentVersion === sourceFrom) publishAdoptedMarker(f.home, f.binaryPath, currentVersion,
    { kind: 'checkout', checkout: f.home, commit: sourceCommit });
  const candidate = path.join(f.home, 'checkout-build');
  shellBinary(candidate, sourceTo);
  const controller = f.updater(overrides, currentVersion);
  return { ...f, candidate, controller, queue: () => controller.queueLocal({
    binaryPath: candidate, version: sourceTo, checkout: f.home, commit: sourceCommit,
  }) };
}
describe('runner local artifact handoff', () => {
  it('refuses changed queued bytes before stopping the original runner', async () => {
    const f = localFixture('mutated-local');
    const original = fs.readFileSync(f.binaryPath);
    f.queue();
    expect(await f.controller.idle()).toBe('restart');
    const candidate = readRunnerUpdateState(f.home).transaction!.localCandidate!;
    fs.appendFileSync(candidate.binaryPath, '# changed\n');
    let stops = 0;
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
      now: () => 2000, presence: () => 'absent', stopped: () => false,
      stop: () => { stops++; }, removeGuardian,
      probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'),
    });
    expect(stops).toBe(0);
    expect(fs.readFileSync(f.binaryPath)).toEqual(original);
    expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toMatchObject({
      result: 'refused', reason: 'queued local runner candidate digest changed',
    });
  });
});

it('restores the exact source marker and binary when the next local build fails health', async () => {
  const f = localFixture('source-local-rollback', sourceFrom);
  const original = fs.readFileSync(f.binaryPath);
  const marker = JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'));
  f.queue();
  expect(await f.controller.idle()).toBe('restart');
  let running = true;
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
    now: () => 2000, presence: () => 'absent', stop: () => { running = false; }, stopped: () => !running,
    start: () => {
      running = true;
      withRunnerUpdateState(f.home, state => {
        if (state.transaction!.phase === 'adopted') state.transaction!.healthRefusal = 'authentication refused';
      });
      return installGuardian();
    },
    probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'), removeGuardian,
  });
  expect(fs.readFileSync(f.binaryPath)).toEqual(original);
  expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toEqual(marker);
  expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toMatchObject({
    result: 'rolled_back', fromVersion: sourceFrom, toVersion: sourceTo,
  });
});

for (const version of ['0.0.0', '0.0.0-dev', '0.0.0+fixture', sourceFrom]) {
  it(`refuses remote automatic replacement of development version ${version}`, async () => {
    const f = localFixture('automatic-dev-' + version, version);
    writeInstallMarker(f.home, { source: 'curl', channel: 'alpha', bin: f.binaryPath });
    f.controller.onContact({ updateRequest: { id: 'remote', requestedAt: 1000, channel: 'alpha' } });
    expect(await f.controller.idle()).toBe('continue');
    expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toMatchObject({
      result: 'refused', reason: 'automatic updates skipped: this is a source build',
    });
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
  });
}

function interruptMainPublication(f: ReturnType<typeof localFixture>): void {
  const previous = path.join(path.dirname(f.binaryPath), process.platform === 'win32' ? 'myco.prev.exe' : 'myco.prev');
  beginBinaryPublication(f.home, f.binaryPath, previous);
  fs.renameSync(f.binaryPath, previous);
  shellBinary(f.binaryPath, '2.0.0-alpha.99');
}
for (const kind of ['local', 'release'] as const) {
  it(`recovers an interrupted main publication before runner ${kind} admission`, async () => {
    const f = localFixture('main-recovery-' + kind, kind === 'local' ? sourceFrom : from);
    const original = fs.readFileSync(f.binaryPath);
    const marker = fs.readFileSync(path.join(f.home, 'install.json'));
    interruptMainPublication(f);
    await outsideRunnerUpdate(f.home, async () => {
      if (kind === 'local') expect(f.queue).toThrow('in progress');
      else expect(await f.controller.idle()).toBe('continue');
      expect(runnerProgramVersion(f.binaryPath)).toBe('2.0.0-alpha.99');
    });
    if (kind === 'local') {
      f.queue();
      expect(fs.readFileSync(f.binaryPath)).toEqual(original);
      expect(fs.readFileSync(path.join(f.home, 'install.json'))).toEqual(marker);
    } else f.controller.queueManual();
    expect(await f.controller.idle()).toBe('restart');
    expect(fs.readFileSync(f.binaryPath)).toEqual(original);
    expect(fs.readFileSync(path.join(f.home, 'install.json'))).toEqual(marker);
    expect(fs.existsSync(path.join(f.home, 'install-adoption.json'))).toBe(false);
    expect(readRunnerUpdateState(f.home).transaction?.fromVersion).toBe(kind === 'local' ? sourceFrom : from);
    await healthyLocal(f);
  });
}
it('refuses a stale controller before backing up or overwriting another installed version', async () => {
  const f = localFixture('stale-controller');
  f.queue();
  shellBinary(f.binaryPath, '2.0.0-alpha.9');
  publishAdoptedMarker(f.home, f.binaryPath, '2.0.0-alpha.9', { kind: 'release' });
  const bytes = fs.readFileSync(f.binaryPath);
  const marker = fs.readFileSync(path.join(f.home, 'install.json'));
  expect(await f.controller.idle()).toBe('continue');
  expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toMatchObject({ result: 'refused' });
  expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
  expect(fs.existsSync(versionBinaryPath(f.home, process.platform, from))).toBe(false);
  expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
  expect(fs.readFileSync(path.join(f.home, 'install.json'))).toEqual(marker);
});

it('uses the pending transaction to exclude binary updates during helper health', async () => {
  const f = localFixture('helper-health-exclusion');
  f.queue();
  expect(await f.controller.idle()).toBe('restart');
  const staged = path.join(f.home, 'after-health');
  fs.mkdirSync(staged);
  shellBinary(path.join(staged, 'myco'), to);
  let resolutions = 0;
  const deps: BinaryUpdateDeps = {
    home: f.home, cwd: f.home, mycoBinary: f.binaryPath, platform: 'linux', currentVersion: sourceTo,
    probeVersion: runnerProgramVersion,
    resolveRefs: async () => { resolutions++; return { targetVersion: to, assetName: asset, assetUrl: 'fixture', sha256sumsUrl: 'fixture' }; },
    stageBinary: async () => ({ version: to, versionDir: staged }),
    placeBinary: (src, dest, options) => placeExecutable(src, dest, { ...options, ready: () => ({ runs: true }) }),
  };
  let running = true;
  let waits = 0;
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
    now: () => 2000, presence: () => 'absent',
    stop: () => { running = false; }, stopped: () => !running,
    start: () => { running = true; return installGuardian(); },
    probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'), removeGuardian,
    wait: async () => {
      waits++;
      expect(await updateBinary('manual', {}, deps)).toMatchObject({ kind: 'failed', reason: 'a runner binary handoff is pending' });
      expect(resolutions).toBe(0);
      withRunnerUpdateState(f.home, state => { state.transaction!.phase = 'healthy'; });
    },
  });
  expect(waits).toBe(1);
  expect((await updateBinary('manual', {}, deps)).kind).toBe('adopted');
  expect(resolutions).toBe(1);
});

it('keeps an update under way that a damaged record still names', async () => {
  const f = fixture('damaged-elsewhere');
  const controller = f.updater();
  controller.queueManual();
  expect(await controller.idle()).toBe('restart');
  const file = runnerUpdateStatePath(f.home);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...state, attempts: 'damaged' }));
  // Windows cannot replace a program that waits on it: the action is refused at once there.
  const refused = waited();
  await expect(outsideRunnerUpdate(f.home, async () => 'started', { ...refused.wait, platform: 'win32' })).rejects.toThrow('about five minutes');
  expect([refused.said, refused.seconds()]).toEqual([[], 0]);
  await expect(afterRunnerUpdate(f.home, { ...refused.wait, platform: 'win32' })).rejects.toThrow('about five minutes');
  const never = waited();
  await expect(outsideRunnerUpdate(f.home, async () => 'started', never.wait)).rejects.toThrow('still finishing its own update');
  expect(never.said).toHaveLength(1);
  expect(readRunnerUpdateState(f.home)).toMatchObject({ transaction: state.transaction, guardian: state.guardian });
  // A server action asked for in the middle of it goes on by itself once the runner's update has settled.
  const later = waited(() => healthyLocal(f));
  expect(await outsideRunnerUpdate(f.home, async () => 'started', later.wait)).toBe('started');
  expect(later.seconds()).toBe(1);
  // Another server action is no update of the runner's: it holds nobody up here.
  await outsideRunnerUpdate(f.home, () => afterRunnerUpdate(f.home, { ...refused.wait, platform: 'win32' }));
  expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toMatchObject({ result: 'updated', toVersion: to });
});

it('retains rollback authority when a controller with a superseded version sees placing', async () => {
  const f = localFixture('superseded-placing', sourceFrom);
  f.queue();
  expect(await f.controller.idle()).toBe('restart');
  const tx = readRunnerUpdateState(f.home).transaction!;
  fs.copyFileSync(tx.localCandidate!.binaryPath, f.binaryPath);
  withRunnerUpdateState(f.home, state => { state.transaction!.phase = 'placing'; });
  const stale = createRunnerUpdateController({
    home: f.home, serverUrl: 'https://deployment.invalid', binaryPath: f.binaryPath,
    currentVersion: '2.0.0-alpha.9', serviceSpec: tx.serviceSpec, log: () => {},
    deps: { now: () => 1000, installGuardian, removeGuardian },
  });
  expect(await stale.idle()).toBe('continue');
  expect(readRunnerUpdateState(f.home).transaction).toMatchObject({ id: tx.id, phase: 'placing' });
  expect(readRunnerUpdateState(f.home).guardian).toBeDefined();
});

for (const owner of ['retired', 'cleanup', 'request'] as const) {
  for (const location of ['home', 'bin', 'wrong-name', 'wrong-slot'] as const) {
    it(`removes nothing at ${location} that a damaged record names as its ${owner} candidate`, () => {
      const f = localFixture('candidate-confinement-' + owner + '-' + location);
      f.queue();
      const file = path.join(f.home, 'runner', 'update.json');
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const candidate = state.requests['https://deployment.invalid'].localCandidate;
      const sentinel = path.join(f.home, 'bin', 'keep');
      fs.mkdirSync(path.dirname(sentinel), { recursive: true });
      fs.writeFileSync(sentinel, 'retain bin');
      fs.writeFileSync(path.join(f.home, 'keep'), 'retain home');
      const invalid = { ...candidate, binaryPath: location === 'home' ? f.home
        : location === 'bin' ? path.join(f.home, 'bin', 'myco')
        : location === 'wrong-name' ? path.join(path.dirname(candidate.binaryPath), 'different-name')
        : path.join(f.home, 'runner', 'candidates', crypto.randomUUID(), path.basename(candidate.binaryPath)) };
      if (owner === 'retired') { delete state.requests; state.retiredCandidates = [invalid]; }
      if (owner === 'cleanup') { delete state.requests; state.cleanup = { currentVersion: from, platform: process.platform, localCandidate: invalid }; }
      if (owner === 'request') state.requests['https://deployment.invalid'].localCandidate = invalid;
      fs.writeFileSync(file, JSON.stringify(state));
      cleanupRunnerUpdateGuardian(f.home, process.platform);
      expect(readRunnerUpdateState(f.home).metadataFailure).toBeDefined();
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('retain bin');
      expect(fs.readFileSync(path.join(f.home, 'keep'), 'utf8')).toBe('retain home');
    });
  }
}

it('preserves a newer manual request arriving while a local build is prepared', () => {
  let requested = false;
  let f: ReturnType<typeof localFixture>;
  f = localFixture('queue-preserves-newer-request', from, { probe: (file, version) => {
    if (!requested) {
      requested = true;
      f.controller.queueManual({ channel: 'beta' });
    }
    return strictRunnerReleaseProbe(file, version, 'linux');
  } });
  expect(() => f.queue()).toThrow('Another update was requested');
  expect(readRunnerUpdateState(f.home).requests!['https://deployment.invalid']).toMatchObject({ channel: 'beta' });
  f.controller.startup();
  expect(fs.readdirSync(path.join(f.home, 'runner', 'candidates'))).toEqual([]);
  expect(readRunnerUpdateState(f.home).requests!['https://deployment.invalid']).toMatchObject({ channel: 'beta' });
});

it('rechecks a queued local digest before creating any handoff backups', async () => {
  const f = localFixture('idle-local-digest', sourceFrom);
  const original = fs.readFileSync(f.binaryPath);
  const marker = fs.readFileSync(path.join(f.home, 'install.json'));
  f.queue();
  const candidate = readRunnerUpdateState(f.home).requests!['https://deployment.invalid']!.localCandidate!;
  fs.appendFileSync(candidate.binaryPath, '# changed but still runnable\n');
  expect(strictRunnerReleaseProbe(candidate.binaryPath, sourceTo, 'linux').runs).toBe(true);
  expect(await f.controller.idle()).toBe('continue');
  const state = readRunnerUpdateState(f.home);
  expect(state.lastResults?.['https://deployment.invalid']).toMatchObject({
    result: 'refused', reason: 'queued local runner candidate digest changed',
  });
  expect(state.transaction).toBeUndefined();
  expect(state.guardian).toBeUndefined();
  expect(fs.existsSync(versionBinaryPath(f.home, process.platform, sourceFrom))).toBe(false);
  expect(fs.existsSync(candidate.binaryPath)).toBe(false);
  expect(fs.readFileSync(f.binaryPath)).toEqual(original);
  expect(fs.readFileSync(path.join(f.home, 'install.json'))).toEqual(marker);
});

async function exhaustedLocalFixture(label: string) {
  let time = 1_000_000;
  let recoveries = 0;
  const f = localFixture(label, sourceFrom);
  f.queue();
  expect(await f.controller.idle()).toBe('restart');
  const candidate = readRunnerUpdateState(f.home).transaction!.localCandidate!;
  fs.copyFileSync(candidate.binaryPath, f.binaryPath);
  publishAdoptedMarker(f.home, f.binaryPath, sourceTo, { kind: 'checkout', checkout: f.home, commit: sourceCommit });
  withRunnerUpdateState(f.home, state => {
    Object.assign(state.transaction!, { phase: 'adopted', recoveryAttempts: 2, recoveryAt: 1000, deadlineAt: 500_000 });
  });
  const controller = createRunnerUpdateController({ home: f.home, serverUrl: 'https://deployment.invalid',
    binaryPath: f.binaryPath, currentVersion: sourceTo, serviceSpec: serviceSpec(f.binaryPath, f.home), log: () => {},
    deps: { now: () => time, removeGuardian, installGuardian: () => { recoveries++; return installGuardian(); } } });
  return { ...f, controller, advance: () => { time += 31_000; }, recoveries: () => recoveries };
}

it('automatically restores an exhausted rollback after installation contention outlasts its wait window', async () => {
  const f = await exhaustedLocalFixture('spent-rollback-busy-free');
  expect(await f.controller.idle()).toBe('hold');
  expect(readRunnerUpdateState(f.home).transaction?.phase).toBe('rollback');
  const held = acquireInstallationLease(f.home);
  expect(held.acquired).toBe(true);
  let released = false;
  let elapsed = 0;
  let stops = 0;
  let placements = 0;
  let running = true;
  const currentBytes = fs.readFileSync(f.binaryPath);
  try {
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
      now: () => 2_000_000 + elapsed, presence: () => 'absent', log: () => {}, removeGuardian,
      wait: async ms => {
        elapsed += ms;
        expect(stops).toBe(0);
        expect(placements).toBe(0);
        expect(fs.readFileSync(f.binaryPath)).toEqual(currentBytes);
        if (elapsed > HELPER_INSTALLATION_WAIT_MS) {
          if (held.acquired) held.release();
          released = true;
        }
      },
      stopped: () => !running,
      stop: () => { expect(released).toBe(true); stops++; running = false; },
      place: (source, dest, options) => { expect(released).toBe(true); placements++; placeExecutable(source, dest, options); },
      start: () => { running = true; return installGuardian(); },
      probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'),
    });
  } finally { if (!released && held.acquired) held.release(); }
  expect(elapsed).toBeGreaterThan(HELPER_INSTALLATION_WAIT_MS);
  expect(stops).toBe(1);
  expect(placements).toBe(1);
  expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
  expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']?.result).toBe('rolled_back');
  expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(sourceFrom);
  expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toMatchObject({
    source: 'checkout', version: sourceFrom, binary_sha256: digest(f.binaryPath),
  });
});

it('holds a restart of the computer against no release on trial, and still refuses one that keeps restarting', async () => {
  const f = await exhaustedLocalFixture('computer-restarted');
  const startedAfter = (over: object) => {
    withRunnerUpdateState(f.home, state => { Object.assign(state.transaction!, over); });
    f.controller.startup();
    return readRunnerUpdateState(f.home).transaction!;
  };
  const after = startedAfter({ phase: 'probation', startAttempts: 2, startedPid: process.pid, startedBoot: { boot: 'an earlier boot', at: 1, when: 1 }, contactAt: 900_000, firstClaimAt: 900_000, completedClaimAt: 900_000, withoutWork: { since: 1, reason: 'no work from its server' } });
  expect([after.healthRefusal, after.firstClaimAt, after.completedClaimAt, after.withoutWork]).toEqual([undefined, undefined, undefined, undefined]);
  // It had reached its server: without a network after the restart, the trial still ends when its time is over, and not before.
  expect([RUNNER_UPDATE_PROBATION_MS - 1, RUNNER_UPDATE_PROBATION_MS].map(later => runnerUpdateHealthReady(after, 1_000_000 + later))).toEqual([false, true]);
  // A job done counts also when the clock went back meanwhile; a server that now gives no work starts the time again, and does not leave the trial without an end.
  expect(runnerUpdateHealthReady({ ...after, completedClaimAt: 1 }, 1_000_000)).toBe(true);
  f.advance();
  f.controller.acknowledgeHealthy(false);
  expect([0, 31_000].map(later => runnerUpdateHealthReady(readRunnerUpdateState(f.home).transaction!, 1_000_000 + RUNNER_UPDATE_PROBATION_MS + later))).toEqual([false, true]);
  expect(startedAfter({ startedPid: process.pid + 1 }).healthRefusal).toContain('repeatedly restarted');
  // A server that gives no work for the whole trial ends it, so the release goes back.
  withRunnerUpdateState(f.home, state => { delete state.transaction!.healthRefusal; });
  f.controller.acknowledgeHealthy(false);
  withRunnerUpdateState(f.home, state => { state.transaction!.withoutWork!.since -= RUNNER_UPDATE_PROBATION_MS; });
  f.controller.acknowledgeHealthy(false);
  const left = readRunnerUpdateState(f.home).transaction!;
  expect([left.healthRefusal, left.withoutWork!.reason.length > 0]).toEqual([left.withoutWork!.reason, true]);
});

it('keeps probation and its open claim recoverable beyond the old guardian cap', async () => {
  const f = await exhaustedLocalFixture('spent-open-claim');
  f.controller.acknowledgeHealthy();
  f.controller.recordClaim();
  f.advance();
  expect(await f.controller.idle()).toBe('continue');
  expect(readRunnerUpdateState(f.home).transaction?.phase).toBe('probation');
  expect(readRunnerUpdateState(f.home).lastResults?.['https://deployment.invalid']).toBeUndefined();
  expect(f.recoveries()).toBe(1);
  f.advance();
  expect(await f.controller.idle()).toBe('continue');
  expect(f.recoveries()).toBe(2);
  // Its outcome was never accepted: once the job is over, the trial's time ends it.
  const ready = () => runnerUpdateHealthReady(readRunnerUpdateState(f.home).transaction!, 1_000_000 + RUNNER_UPDATE_PROBATION_MS);
  expect(ready()).toBe(false);
  f.controller.endClaim();
  expect(ready()).toBe(true);
});
