import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { runRunnerUpdateHelper, HELPER_INSTALLATION_WAIT_MS, type RunnerUpdateHelperDeps } from '../../packages/myco/src/runner/update-helper.js';
import { readRunnerUpdateState, runnerUpdateStatePath, strictRunnerReleaseProbe, withRunnerUpdateState, type RunnerUpdateTransaction } from '../../packages/myco/src/runner/update.js';
import { versionBinaryPath, writeInstallMarker } from '../../packages/myco/src/install/managed-binary.js';
import { acquireInstallationLease, publishAdoptedMarker } from '../../packages/myco/src/install/adoption.js';
import { placeExecutable } from '../../packages/myco/src/install/place-binary.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { workerServiceSpec } from '@myco/runner/service.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { servicePaths, serviceOutput, type ServiceSpec } from '../../packages/myco/src/server/service.js';
import { updateBinary } from '@myco/upgrade/guarded-binary.js';
import { runnerProgramVersion } from '@myco/runner/program.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-runner-helper-test-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const from = '2.0.0-alpha.1';
const to = '2.0.0-alpha.2';
const serverUrl = 'https://deployment.invalid';

function fixture(label: string) {
  const home = path.join(root, label);
  const binaryPath = path.join(home, 'service', 'myco');
  const previous = versionBinaryPath(home, 'linux', from);
  const target = versionBinaryPath(home, 'linux', to);
  for (const file of [binaryPath, previous, target]) fs.mkdirSync(path.dirname(file), { recursive: true });
  const oldBytes = `#!/bin/sh\nprintf '%s\\n' '${from}'\n`;
  fs.writeFileSync(binaryPath, oldBytes, { mode: 0o755 });
  fs.writeFileSync(previous, oldBytes, { mode: 0o755 });
  fs.writeFileSync(target, `#!/bin/sh\nprintf '%s\\n' '${to}'\n`, { mode: 0o755 });
  const installMarker = { channel: 'alpha' as const, source: 'curl' as const, bin: binaryPath, prerelease: true };
  writeInstallMarker(home, installMarker);
  const serviceSpec: ServiceSpec = {
    binaryPath, home, logDir: home, pathEnv: '', env: { MYCO_HOME: home },
    unit: { label: 'fixture', unitName: 'fixture', description: 'fixture', args: ['runner', 'run'], logName: 'fixture', restartDelaySeconds: 1 },
  };
  const tx: RunnerUpdateTransaction = {
    id: `tx-${label}`, serverUrl, fromVersion: from, toVersion: to, binaryPath, home,
    platform: 'linux', serviceSpec, installMarker, ownerPid: 12345, startedAt: 1000,
    deadlineAt: 1_000_000, phase: 'waiting',
  };
  withRunnerUpdateState(home, state => { state.transaction = tx; });
  let time = 1000;
  let running = true;
  let stops = 0;
  let starts = 0;
  const deps: RunnerUpdateHelperDeps = {
    now: () => time,
    wait: async () => { time += 10_000; },
    presence: pid => pid === tx.ownerPid ? 'absent' : 'present',
    stopped: () => !running,
    stop: () => { stops++; running = false; },
    start: () => { starts++; running = true; return { unitFile: 'fixture', loaded: true, running: true, changed: true }; },
    probe: (file, version) => strictRunnerReleaseProbe(file, version, 'linux'),
    removeGuardian: () => { throw new Error('no guardian service should be invoked by this fixture'); },
  };
  return { home, binaryPath, previous, target, tx, deps, get time() { return time; },
    get stops() { return stops; }, get starts() { return starts; }, setRunning(value: boolean) { running = value; } };
}

/** A running runner task as an earlier release registered it, on a recorded Windows. */
function legacyTask(f: ReturnType<typeof fixture>) {
  const manager = recordingPlatform();
  const spec = workerServiceSpec({ platform: 'win32', home: f.home, mycoHome: f.home, serverUrl, binaryPath: f.binaryPath, executor: 'runner' }, []);
  const paths = servicePaths(spec, 'win32');
  fs.mkdirSync(path.dirname(paths.unitFile), { recursive: true });
  const legacy = '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Actions><Exec><Command>cmd.exe</Command>' +
    '<Arguments>/c "set "PATH=/tools;%PATH%" &amp;&amp; set "MYCO_HOME=' + f.home + '" &amp;&amp; "' + f.binaryPath +
    '" runner run --server ' + serverUrl + ' &gt;&gt; /logs/out 2&gt;&gt; /logs/err"</Arguments></Exec></Actions></Task>';
  fs.writeFileSync(paths.unitFile, legacy);
  manager.runner('schtasks', ['/Create', '/TN', spec.unit.unitName, '/XML', paths.unitFile]);
  manager.runner('schtasks', ['/Run', '/TN', spec.unit.unitName]);
  delete f.deps.start;
  delete f.deps.stop;
  delete f.deps.stopped;
  return { manager, spec, legacy };
}

describe('runner update helper', () => {

  it('refuses a copied candidate at placement without replacing the installed inode', async () => {
    const f = fixture('placement-probe');
    const before = fs.statSync(f.binaryPath).ino;
    const bytes = fs.readFileSync(f.binaryPath);
    f.deps.probe = file => path.basename(path.dirname(file)).startsWith('.myco-place-')
      ? { runs: false, detail: 'copied candidate cannot run' } : { runs: true };
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(fs.statSync(f.binaryPath).ino).toBe(before);
    expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
    expect(f.stops).toBe(1);
    expect(f.starts).toBe(1);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe('refused');
  });

  it('keeps the installed inode when cancellation arrives during the candidate probe', async () => {
    const f = fixture('canceled-during-probe');
    const before = fs.statSync(f.binaryPath).ino;
    const bytes = fs.readFileSync(f.binaryPath);
    f.deps.probe = file => {
      if (file === f.target) {
        withRunnerUpdateState(f.home, state => { delete state.transaction; });
      }
      return { runs: true };
    };
    f.deps.start = () => {
      expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
      f.setRunning(true);
      return { unitFile: 'fixture', loaded: true, running: true, changed: true };
    };
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(fs.statSync(f.binaryPath).ino).toBe(before);
    expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toBeUndefined();
  });

  it('rolls back and temporarily blocks a release whose restarted service refuses to start', async () => {
    const f = fixture('start-refusal');
    let calls = 0;
    f.deps.start = () => ({ unitFile: 'fixture', loaded: true, running: ++calls > 1, changed: true });
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(calls).toBe(2);
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(from);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe('rolled_back');
    expect(readRunnerUpdateState(f.home).blockedVersions?.[to]?.until).toBeGreaterThan(f.time);
  });

  it('rolls back when authenticated contact explicitly refuses the new process', async () => {
    const f = fixture('contact-refusal');
    f.deps.start = () => {
      f.setRunning(true);
      withRunnerUpdateState(f.home, state => {
        if (state.transaction?.phase === 'adopted') state.transaction.healthRefusal = 'runner credential refused';
      });
      return { unitFile: 'fixture', loaded: true, running: true, changed: true };
    };
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toMatchObject({ result: 'rolled_back', reason: 'updated runner contact was refused: runner credential refused' });
    expect(readRunnerUpdateState(f.home).blockedVersions?.[to]).toBeDefined();
  });

  it('commits after authenticated contact and a completed claim', async () => {
    const f = fixture('claim-complete');
    f.deps.start = () => {
      f.setRunning(true);
      withRunnerUpdateState(f.home, state => {
        if (state.transaction?.phase === 'adopted') {
          state.transaction.phase = 'probation';
          state.transaction.startedPid = 22222;
          state.transaction.contactAt = f.time;
          state.transaction.completedClaimAt = f.time;
        }
      });
      return { unitFile: 'fixture', loaded: true, running: true, changed: true };
    };
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(to);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe('updated');
    expect(readRunnerUpdateState(f.home).blockedVersions?.[to]).toBeUndefined();
  });

  it.each([
    ['linux', { status: null, error: new Error('ETIMEDOUT') }],
    ['darwin', { status: 5, stderr: 'Input/output error' }],
  ] as const)('holds a contacted runner in probation until the bounded window ends, whatever a service manager in trouble answers on %s', async (platform, trouble) => {
    const f = fixture(`probation-window-${platform}`);
    withRunnerUpdateState(f.home, state => { state.transaction!.platform = platform; });
    let tick = 1000, reads = 0, looks = 0, up = false, job: number | undefined;
    const { unitFile } = servicePaths(f.tx.serviceSpec, platform);
    fs.mkdirSync(path.dirname(unitFile), { recursive: true });
    fs.writeFileSync(unitFile, '');
    delete f.deps.stopped;
    f.deps.runner = () => { if (!up) return { status: platform === 'linux' ? 3 : 113 }; reads++; return trouble; };
    // A job begins just as the time is over: the trial goes on until it has ended.
    const during = (at?: number) => withRunnerUpdateState(f.home, state => { state.transaction!.firstClaimAt = job = at; });
    f.deps.now = () => { if (tick > 5 * 60_000 && ++looks === 2) during(tick); return tick; };
    f.deps.wait = async () => {
      expect(readRunnerUpdateState(f.home).transaction?.phase).toBe('probation');
      expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toBeUndefined();
      if (job !== undefined) during();
      tick += 5 * 60_000;
    };
    f.deps.start = () => {
      up = true;
      withRunnerUpdateState(f.home, state => {
        if (state.transaction?.phase === 'adopted') {
          state.transaction.phase = 'probation';
          state.transaction.startedPid = 22222;
          state.transaction.contactAt = tick;
        }
      });
      return { unitFile: 'fixture', loaded: false, running: false, unread: true, changed: true };
    };
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(tick).toBeGreaterThanOrEqual(1000 + 5 * 60_000);
    expect(reads).toBeGreaterThan(1);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe('updated');
  });
});

it.each(['waiting', 'rollback', 'handed over'] as const)('with a service manager that does not say whether the runner stopped, %s ends on the release it had, running', async (phase) => {
  const f = fixture(`unread-${phase}`);
  const { unitFile } = servicePaths(f.tx.serviceSpec, 'linux');
  fs.mkdirSync(path.dirname(unitFile), { recursive: true });
  fs.writeFileSync(unitFile, '');
  delete f.deps.stopped;
  f.deps.runner = () => ({ status: null, error: new Error('ETIMEDOUT') });
  if (phase === 'rollback') {
    fs.copyFileSync(f.target, f.binaryPath);
    withRunnerUpdateState(f.home, state => { state.transaction!.phase = phase; });
  }
  // Whoever handed over had stopped the runner, and the update is refused before the helper stops it itself.
  if (phase === 'handed over') f.deps.presence = () => 'cannot_tell';
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
  expect(fs.readFileSync(f.binaryPath)).toEqual(fs.readFileSync(f.previous));
  expect([f.stops, f.starts]).toEqual([phase === 'handed over' ? 0 : 1, 1]);
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe(phase === 'rollback' ? 'rolled_back' : 'refused');
});

it('leaves a changed Windows task in place where nothing says whether it came up', async () => {
  const f = fixture('task-unread'), { manager, spec } = legacyTask(f);
  let started = false;
  f.deps.runner = (command, args) => {
    const answer = manager.runner(command, args);
    if (args[0] === '/Run') started = true;
    return started && command === 'powershell.exe' ? { status: null, error: new Error('ETIMEDOUT') } : answer;
  };
  const { installMarker: _marker, ...rest } = f.tx;
  withRunnerUpdateState(f.home, state => { state.transaction = { ...rest, serviceSpec: spec, taskOnly: true, platform: 'win32', toVersion: from }; });
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
  expect(readWindowsAction(serviceOutput(manager.runner('schtasks', ['/Query', '/TN', spec.unit.unitName, '/XML'])))).toMatchObject({ role: 'runner', legacy: false });
  expect(manager.running.has(spec.unit.unitName)).toBe(true);
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toBeUndefined();
});

it('restores binary and source marker after interrupted runner publication', async () => {
  const f = fixture('interrupted-source-publication');
  const sourceVersion = '0.0.0-dev+commit.bprevious';
  const sourceMarker = { source: 'checkout' as const, channel: 'alpha' as const,
    checkout: f.home, commit: 'a'.repeat(40), version: sourceVersion,
    binary_sha256: crypto.createHash('sha256').update(fs.readFileSync(f.previous)).digest('hex'), bin: f.binaryPath };
  withRunnerUpdateState(f.home, state => {
    state.transaction!.phase = 'placing';
    state.transaction!.installMarker = sourceMarker;
  });
  fs.copyFileSync(f.target, f.binaryPath);
  writeInstallMarker(f.home, { channel: 'alpha', source: 'curl', bin: f.binaryPath, version: to });
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
  expect(fs.readFileSync(f.binaryPath)).toEqual(fs.readFileSync(f.previous));
  expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toEqual(sourceMarker);
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toMatchObject({
    result: 'failed', reason: 'runner binary publication was interrupted',
  });
});

it('waits for a held Windows executable owner and stops its service before local placement', async () => {
  const f = fixture('windows-held-source');
  const version = '0.0.0-dev+commit.bwindows';
  const slot = crypto.randomUUID();
  const candidate = path.join(f.home, 'runner', 'candidates', slot, 'myco.exe');
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  fs.writeFileSync(candidate, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  const { manager, spec, legacy } = legacyTask(f);
  // After the new program is placed, one state read before its start and one after it go unanswered.
  let silent = false;
  f.deps.runner = (command, args) => {
    const answer = manager.runner(command, args);
    if (placed && args[0] === '/Run') silent = true;
    if (command !== 'powershell.exe' || !silent) return answer;
    silent = false;
    return { status: null, error: new Error('ETIMEDOUT') };
  };
  withRunnerUpdateState(f.home, state => {
    state.transaction!.serviceSpec = spec;
    state.transaction!.platform = 'win32';
    state.transaction!.toVersion = version;
    state.transaction!.localCandidate = {
      kind: 'local', platform: 'win32', version, binaryPath: candidate, slot, checkout: f.home,
      commit: 'a'.repeat(40), sha256: crypto.createHash('sha256').update(fs.readFileSync(candidate)).digest('hex'),
    };
  });
  let ownerHeld = true;
  let waits = 0;
  let placed = false;
  f.deps.presence = () => ownerHeld ? 'present' : 'absent';
  f.deps.wait = async () => {
    if (placed) {
      if (!manager.running.has(spec.unit.unitName)) return;
      withRunnerUpdateState(f.home, state => {
        expect(state.transaction!.previousTask?.xml).toBe(legacy);
        state.transaction!.phase = 'healthy';
      });
      return;
    }
    expect(manager.running.has(spec.unit.unitName)).toBe(true);
    if (++waits === 2) ownerHeld = false;
  };
  f.deps.place = (src, dest, opts) => {
    expect(ownerHeld).toBe(false);
    expect(manager.running.has(spec.unit.unitName)).toBe(false);
    expect(opts?.platform).toBe('win32');
    placed = silent = true;
    placeExecutable(src, dest, { ...opts, platform: 'linux' });
  };
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
  const action = readWindowsAction(serviceOutput(manager.runner('schtasks', ['/Query', '/TN', spec.unit.unitName, '/XML'])));
  expect(action).toMatchObject({ role: 'runner', legacy: false, folders: expect.arrayContaining(['/tools']) });
  expect(readRunnerUpdateState(f.home).cleanup).toBeDefined();
  expect(waits).toBe(2);
  expect(placed).toBe(true);
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toMatchObject({
    result: 'updated', toVersion: version,
  });
  expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toMatchObject({
    source: 'checkout', version, binary_sha256: crypto.createHash('sha256').update(fs.readFileSync(f.binaryPath)).digest('hex'),
  });
});

it('restarts a stopped runner when an unstarted handoff exhausts its installation wait', async () => {
  const f = fixture('bounded-wait-stopped-runner');
  f.setRunning(false);
  const bytes = fs.readFileSync(f.binaryPath);
  const held = acquireInstallationLease(f.home);
  if (!held.acquired) throw new Error('fixture lease unavailable');
  let waited = 0;
  f.deps.wait = async ms => { waited += ms; };
  f.deps.log = () => {};
  try { await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps); }
  finally { held.release(); }
  expect(waited).toBe(HELPER_INSTALLATION_WAIT_MS);
  expect(f.starts).toBe(1);
  expect(f.stops).toBe(0);
  expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
  expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe('refused');
});

it('rechecks checkout agreement after idle admission and before local helper placement', async () => {
  const f = fixture('helper-checkout-recheck');
  const version = '0.0.0-dev+commit.brechecked';
  const slot = crypto.randomUUID();
  const candidate = path.join(f.home, 'runner', 'candidates', slot, 'myco');
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  fs.writeFileSync(candidate, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
  const marker = { channel: 'alpha' as const, source: 'checkout' as const, bin: f.binaryPath,
    checkout: f.home, commit: 'a'.repeat(40), version: '0.0.0-dev+commit.boriginal',
    binary_sha256: crypto.createHash('sha256').update(fs.readFileSync(f.binaryPath)).digest('hex') };
  writeInstallMarker(f.home, marker);
  withRunnerUpdateState(f.home, state => {
    state.transaction!.installMarker = marker;
    state.transaction!.toVersion = version;
    state.transaction!.localCandidate = { kind: 'local', platform: 'linux', version, slot, binaryPath: candidate,
      checkout: f.home, commit: 'b'.repeat(40), sha256: crypto.createHash('sha256').update(fs.readFileSync(candidate)).digest('hex') };
  });
  fs.appendFileSync(f.binaryPath, '# changed bytes with the same version\n');
  const bytes = fs.readFileSync(f.binaryPath);
  f.deps.start = () => {
    f.setRunning(true);
    withRunnerUpdateState(f.home, state => { state.transaction!.phase = 'healthy'; });
    return { unitFile: 'fixture', loaded: true, running: true, changed: true };
  };
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
  expect(f.stops).toBe(0);
  expect(f.starts).toBe(0);
  expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toMatchObject({ result: 'refused', reason: expect.stringContaining('Run `myco update`') });
});

async function nextMemberUpdate(f: ReturnType<typeof fixture>) {
  const next = '2.0.0-alpha.3';
  const staged = path.join(f.home, 'next-member-release');
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(staged, 'myco'), `#!/bin/sh\nprintf '%s\\n' '${next}'\n`, { mode: 0o755 });
  return updateBinary('manual', {}, { home: f.home, cwd: f.home, mycoBinary: f.binaryPath, platform: 'linux', currentVersion: runnerProgramVersion(f.binaryPath),
    probeVersion: runnerProgramVersion,
    resolveRefs: async () => ({ targetVersion: next, assetName: 'fixture', assetUrl: 'fixture', sha256sumsUrl: 'fixture' }),
    stageBinary: async () => ({ version: next, versionDir: staged }),
    placeBinary: (src, dest, options) => placeExecutable(src, dest, { ...options, ready: () => ({ runs: true }) }),
  });
}

it('defers rollback while the installation is busy and restores the pair after access returns', async () => {
  const f = fixture('busy-rollback-recovery');
  fs.copyFileSync(f.target, f.binaryPath);
  publishAdoptedMarker(f.home, f.binaryPath, to, { kind: 'release' });
  withRunnerUpdateState(f.home, state => {
    state.transaction!.phase = 'adopted';
    state.transaction!.healthRefusal = 'updated runner authentication refused';
    state.transaction!.recoveryAttempts = 2;
  });
  const marker = fs.readFileSync(path.join(f.home, 'install.json'));
  const bytes = fs.readFileSync(f.binaryPath);
  const held = acquireInstallationLease(f.home);
  if (!held.acquired) throw new Error('fixture lease unavailable');
  let waited = 0;
  const logs: string[] = [];
  let released = false;
  f.deps.wait = async ms => {
    waited += ms;
    expect(f.stops).toBe(0);
    expect(fs.readFileSync(f.binaryPath)).toEqual(bytes);
    expect(fs.readFileSync(path.join(f.home, 'install.json'))).toEqual(marker);
    expect(readRunnerUpdateState(f.home).transaction?.phase).toBe('rollback');
    if (waited > HELPER_INSTALLATION_WAIT_MS) { held.release(); released = true; }
  };
  f.deps.log = line => logs.push(line);
  try {
    await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), f.deps);
    expect(released).toBe(true);
    expect(waited).toBeGreaterThan(HELPER_INSTALLATION_WAIT_MS);
    expect(logs).toEqual([expect.stringContaining('This helper will keep retrying')]);
  } finally { held.release(); }
  expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
  expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]?.result).toBe('rolled_back');
  expect(fs.readFileSync(f.binaryPath)).toEqual(fs.readFileSync(f.previous));
  expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toEqual(f.tx.installMarker);
  expect(await nextMemberUpdate(f)).toMatchObject({ kind: 'adopted', version: '2.0.0-alpha.3' });
});
