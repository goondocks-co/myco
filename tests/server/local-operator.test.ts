import { workerLockDir } from '@myco/runner/instance.js';
import { runWorker } from '@myco/runner/loop.js';
import { readRunnerUpdateState } from '@myco/runner/update.js';
import { run as updateMachine } from '@myco/cli/update.js';
import { run as runner } from '@myco/cli/runner.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { runnerProgramVersion } from '@myco/runner/program.js';
import { newRunnerBearer, publishRunnerRecord, withRunnerLock } from '@myco/runner/runner-registry.js';
import { runnerUpdater } from '@myco/cli/runner-update.js';
import { updateServerHere } from '@myco/cli/server-operator.js';
import { updateHint } from '@myco-server-worker/db/server-updates/requests.js';
import { FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
import { EXECUTION_PROFILE_FEATURE } from '@goondocks/myco-shared/execution-profile';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { healthyLocal, runnerRelease, shellBinary, withoutRunnerContact } from '../helpers/runner-update.js';
import { acceptServerUpdateSql, bindOperatorSql, operatorSnapshotSql, personRequest, renderOperatorSql, reportServerUpdateSql,
  REQUEST_SCHEMA, SERVER_UPDATE_PROTOCOL, type Observation } from '@goondocks/myco-shared/server-update';
import { resolveMachineIdPath } from '@myco/paths/home.js';
import { placedStartup } from '@myco/server/local-run.js';
import { localDatabase, localTarget } from '@myco/server/local-operator.js';
import { createLocalDeployment, DEFAULT_LOCAL_RECORD, localDeploymentId } from '@myco/server/local.js';
import { operatorFor } from '@myco/upgrade/operator-target.js';
import { runServerProgram, settleAttempt } from '@myco/upgrade/server-program.js';
import os from 'node:os';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { run as login } from '@myco/cli/login.js';
import { withOperatorLock } from '@myco/runtime/operator-lock.js';
import { operatorState } from '@myco/runtime/operator-state.js';
import { LocalVolume } from '@myco/server/local-volume.js';
import { kickOperator } from '@myco/upgrade/operator-kick.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { stampedSchemaVersion } from '@goondocks/myco-server/native';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { serverUpdates } from '@myco-server-worker/core/server-updates.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { startLocalService } from '@myco/server/local-lifecycle.js';
import { localProgram, managedLocalService, ownsService } from '@myco/server/local-program.js';
import { defaultSpec, installedServiceProgram, servicePaths, installService, uninstallService, pauseForServerUpdate, serviceOutput, stopService } from '@myco/server/service.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { operateServer, servingHere } from '@myco/upgrade/server-operator.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { DEFAULT_BINARY_UPDATE_DEPS } from '@myco/upgrade/apply-binary.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { fetchMycoReleases } from '@myco/upgrade/release-resolver.js';
import { fixture, installLocalLifecycle } from './fixtures/local-lifecycle.js';

installLocalLifecycle();
const { bindingFile, operatorNotice, operatorProgram } = operatorState('local');
const origin = 'http://127.0.0.1:8787';
const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "$(basename "$(dirname "$0")")"
  exit 0
fi
exec "${process.execPath}" "${path.join(import.meta.dir, 'helpers/local-operator-program.ts')}" "$0" "$@"
`;
function published(release: string, program = script) {
  const asset = assetName(resolveTargetTriple());
  const checksum = createHash('sha256').update(program).digest('hex') + '  ' + asset;
  return { releases: async () => [{ tag_name: 'myco/v' + release, prerelease: release.includes('-'),
    assets: [asset, 'SHA256SUMS'].map(name => ({ name, browser_download_url: origin + '/' + name })) }],
    binary: { ...DEFAULT_BINARY_UPDATE_DEPS, ready: () => ({ runs: true as const }),
      download: async (url: string, dest: string) => fs.writeFileSync(dest, url.endsWith(asset) ? program : checksum) } };
}

it.skipIf(process.platform === 'win32')('the service keeps its program through machine replacement and resumes one requested migration after a kill', async () => {
  const f = fixture();
  const release = '2.0.1';
  const original = getPluginVersion();
  const local = { ...f.deps, service: { platform: 'win32' as const, runner: f.platform.runner },
    fetchImpl: Object.assign(async () => Response.json({ ok: true, release: '2.0.0' }), { preconnect() {} }) };
  using sqlite = new Database(f.paths.databasePath);
  try {
    setPluginVersion('2.0.0');
    fs.writeFileSync(f.spec.binaryPath, '#!/bin/sh\necho 2.0.0\n');
    await startLocalService(f.spec, origin, local, 'install');
    const asset = assetName(resolveTargetTriple());
    const sum = createHash('sha256').update(script).digest('hex') + '  ' + asset;
    const options = { mycoHome: f.home, local, ask: async (q: string) => q.startsWith('Should') ? 'y' : 'n',
      setAutomatic: async (url: string, answer: { automatic?: false }) => { expect([url, answer.automatic]).toEqual([origin, false]); },
      settings: async () => ({}), releases: async () => [{ tag_name: 'myco/v' + release, prerelease: false,
        assets: [asset, 'SHA256SUMS'].map(name => ({ name, browser_download_url: origin + '/' + name })) }],
      binary: { ...DEFAULT_BINARY_UPDATE_DEPS, ready: () => ({ runs: true as const }),
        download: async (url: string, dest: string) => {
          f.platform.dispose();
          f.platform.running.clear();
          f.platform.loaded.clear();
          fs.writeFileSync(dest, url.endsWith(asset) ? script : sum);
        } } };
    writeDeploymentMembership({ serverUrl: origin, machineId: 'operator', memberId: 'admin', token: 'A'.repeat(43),
      joinedAt: 1, updatedAt: 1 }, { mycoHome: f.home });
    const renamed = spyOn(os, 'hostname').mockReturnValue('different-network');
    try {
      await operateServer(options, 'setup');
      expect(bindingFile.read(f.home)?.automaticPickup).toBe(true);
    } finally { renamed.mockRestore(); }
    sqlite.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION - 1)]);
    setPluginVersion('2.1.0');
    fs.writeFileSync(f.spec.binaryPath, '#!/bin/sh\necho 2.1.0\n');
    await startLocalService(f.spec, origin, local, 'install');
    const task = serviceOutput(f.platform.runner('schtasks', ['/Query', '/TN', f.spec.unit.unitName, '/XML']));
    expect(spawnSync(readWindowsAction(task)!.binaryPath, ['--version'], { encoding: 'utf8', timeout: 5000 }).stdout.trim()).toBe('2.0.0');
    const schema = () => stampedSchemaVersion(f.paths.databasePath, local.native);
    expect(schema()).toBe(SERVER_SCHEMA_VERSION - 1);
    const results = () => sqlite.query('SELECT state,result,release,attempt FROM server_update_requests').all();
    const hold = Promise.withResolvers<void>();
    const handRun = withOperatorLock(f.home, 'local', () => hold.promise);
    const starts: string[] = [];
    try {
      kickOperator(f.home, 'daily', undefined, cmd => { starts.push(cmd); return { started: true, pid: process.pid }; });
      expect(starts).toEqual([]);
    } finally { hold.resolve(); await handRun; }
    await new LocalVolume(f.paths).reading(async () => {
      await expect(operateServer(options, 'manual')).rejects.toThrow('refused before stopping');
      expect(results()).toMatchObject([{ state: 'accepted', result: null }]);
    });
    fs.writeFileSync(path.join(f.home, 'service-state'), 'blocked');
    await expect(operateServer(options, 'recover')).rejects.toThrow('previous service is answering again');
    expect(results()).toMatchObject([{ state: 'settled', result: 'failed' }]);
    expect(localProgram(f.home)?.release).toBe('2.0.0');
    installService(defaultSpec(localProgram(f.home)!.program, f.root, 'win32', f.home), local.service);
    await operateServer(options, 'recover');
    expect(results()).toHaveLength(1);
    fs.writeFileSync(path.join(f.home, 'service-state'), 'old');
    await expect(operateServer(options, 'manual')).rejects.toThrow('interrupted');
    const [failed, held] = results();
    expect(held).toMatchObject({ state: 'accepted', release, result: null });
    expect(schema()).toBe(SERVER_SCHEMA_VERSION - 1);
    await expect(operateServer(options, 'recover')).rejects.toThrow('did not confirm');
    expect(schema()).toBe(SERVER_SCHEMA_VERSION);
    expect(results()).toEqual([failed, { ...held as object, result: 'recovery_needed' }]);
    const launches: string[] = [];
    kickOperator(f.home, 'recover', undefined, cmd => { launches.push(cmd); return { started: false }; });
    expect(launches).toEqual([]);
    stopService(f.spec, { ...local.service, saveTask: () => {} });
    await operateServer(options, 'recover');
    expect(results()).toEqual([failed, { ...held as object, state: 'settled', result: 'updated' }]);
  } finally { setPluginVersion(original); }
});

it('a server outside the operator account explains and refuses unattended updates', async () => {
  const f = fixture();
  using sqlite = new Database(f.paths.databasePath);
  installService(f.spec, f.deps.service);
  const pid = process.pid + 1;
  const canUpdateServer = () => ownsService(f.spec, pid, { platform: 'darwin', runner: (command, args) => {
    if (command === 'ps') return { status: 0, stdout: String((process.geteuid?.() ?? 0) + 1) };
    const probe = f.platform.runner(command, args);
    return { ...probe, stdout: probe.stdout?.replace(String(process.pid), String(pid)) };
  } });
  const env = serverEnvFromBunConfig({ sqlite, blobDir: f.paths.blobDir, canUpdateServer });
  const admin = { env, memberId: 'admin', now: Date.now() };
  const nextStep = 'Update this server with myco server update --target local on its machine.';
  expect((await serverUpdates.serverUpdate(admin)).manualUpdate).toBe(nextStep);
  expect(await serverUpdates.requestUpdate(admin, { release: '2.1.0', channel: 'stable' })).toMatchObject({ cause: 'manual_update', nextStep });
  expect((await serverUpdates.serverUpdate(admin)).lastRequest).toBeNull();
});

it('migrates a terminal volume with the machine program even when no release is published', async () => {
  const f = fixture(true, 'myco', { through: SERVER_SCHEMA_VERSION - 1 });
  const original = getPluginVersion();
  try {
    setPluginVersion('2.0.0-alpha.44');
    await operateServer({ mycoHome: f.home, local: f.deps, settings: async () => ({}), releases: async () => [] }, 'manual');
    expect(stampedSchemaVersion(f.paths.databasePath, f.deps.native)).toBe(SERVER_SCHEMA_VERSION);
    expect(localProgram(f.home)).toBeNull();
  } finally { setPluginVersion(original); }
});

for (const active of [true, false]) it.skipIf(process.platform === 'win32')(`updates a ${active ? 'running' : 'stopped'} unbound prerelease service`, async () => {
  const original = getPluginVersion(), release = '2.0.0-alpha.44', next = '2.0.0-alpha.45';
  const f = fixture();
  const service = { platform: 'win32' as const, runner: f.platform.runner };
  try {
    setPluginVersion(release);
    shellBinary(f.spec.binaryPath, release);
    installService(f.spec, service);
    const detach = () => { f.platform.dispose(); f.platform.running.clear(); f.platform.loaded.clear(); };
    if (!active) detach();
    fs.writeFileSync(path.join(f.home, 'service-state'), active ? 'live' : 'down');
    const local = { ...f.deps, service, fetchImpl: Object.assign(async () => Response.json({ ok: true,
      release: localProgram(f.home)?.release ?? release }), { preconnect() {} }) };
    writeDeploymentMembership({ serverUrl: origin, machineId: 'operator', memberId: 'admin', token: 'A'.repeat(43),
      joinedAt: 1, updatedAt: 1 }, { mycoHome: f.home });
    const assets = published(next);
    let automatic = false;
    if (!active) {
      fs.renameSync(f.spec.binaryPath, f.spec.binaryPath + '.gone');
      await expect(operateServer({ mycoHome: f.home, local, ...assets, settings: async () => ({}) }, 'manual')).rejects.toThrow('myco server install --target local');
      fs.renameSync(f.spec.binaryPath + '.gone', f.spec.binaryPath);
    }
    await operateServer({ mycoHome: f.home, local, ...assets, ask: async () => 'yes',
      setAutomatic: async (_, body) => { automatic = body.automatic !== false; },
      settings: async () => { await startLocalService(f.spec, origin, local, 'install'); return {}; },
      releases: async () => { detach(); return assets.releases(); } }, 'manual');
    expect(installedServiceProgram(f.spec, service)).toBe(operatorProgram(f.home, next));
    expect(localProgram(f.home)?.release).toBe(next);
    expect([bindingFile.read(f.home)?.automaticPickup, automatic]).toEqual([true, true]);
  } finally { setPluginVersion(original); }
});

it.skipIf(process.platform === 'win32')('a hand update restarts with the published release after a switch or migration', async () => {
  const original = getPluginVersion();
  try {
    for (const point of ['switch', 'migrated']) {
      const f = fixture(true, 'myco', { through: REQUEST_SCHEMA - 1 });
      const service = { platform: 'win32' as const, runner: f.platform.runner };
      shellBinary(f.spec.binaryPath, '2.0.0');
      installService(f.spec, service);
      f.platform.dispose();
      f.platform.loaded.clear();
      f.platform.running.clear();
      fs.writeFileSync(path.join(f.home, 'service-state'), 'interrupt-' + point);
      setPluginVersion('2.0.0');
      const options = { mycoHome: f.home, local: { ...f.deps, service }, settings: async () => ({}), ...published('2.1.0') };
      await expect(operateServer(options, 'manual')).rejects.toThrow('interrupted');
      await operateServer(options, 'recover');
      expect(f.platform.running.size).toBe(0);
      await operateServer(options, 'manual');
      expect(installedServiceProgram(f.spec, service)).toBe(operatorProgram(f.home, '2.1.0'));
      expect(localProgram(f.home)?.release).toBe('2.1.0');
      expect(stampedSchemaVersion(f.paths.databasePath, f.deps.native)).toBe(SERVER_SCHEMA_VERSION);
    }
  } finally { setPluginVersion(original); }
});

for (const platform of ['darwin', 'win32'] as const) {
  it.skipIf(process.platform === 'win32')(`${platform} boots the new program if login interrupts the update after stop`, async () => {
    const f = fixture();
    const original = getPluginVersion();
    const deps = { ...f.deps, service: { ...f.deps.service, platform } };
    const login = () => {
      const name = platform === 'darwin' ? f.spec.unit.label : f.spec.unit.unitName;
      if (!f.platform.enabled.has(name)) return 'disabled';
      const program = installedServiceProgram(f.spec, deps.service)!;
      return spawnSync(program, ['--version'], { encoding: 'utf8', timeout: 5000 }).stdout.trim();
    };
    try {
      setPluginVersion('2.0.0');
      fs.writeFileSync(f.spec.binaryPath, '#!/bin/sh\necho 2.0.0\n');
      await startLocalService(f.spec, origin, deps, 'install');
      expect(installedServiceProgram(f.spec, deps.service)).toBe(operatorProgram(f.home, '2.0.0'));
      fs.writeFileSync(f.spec.binaryPath, '#!/bin/sh\necho 2.0.1\n');
      setPluginVersion('2.0.1');
      await startLocalService(f.spec, origin, deps, 'install');
      expect(login()).toBe('2.0.0');
      const next = operatorProgram(f.home, '2.0.1');
      fs.mkdirSync(path.dirname(next), { recursive: true });
      fs.copyFileSync(f.spec.binaryPath, next);
      pauseForServerUpdate(defaultSpec(next, f.root, platform, f.home), { ...deps.service, published: () => {} });
      expect(f.platform.running.size).toBe(0);
      expect(login()).toBe('2.0.1');
    } finally { setPluginVersion(original); }
  });
}

it.skipIf(process.platform === 'win32').each(['withdrawn', 'first owner', 'damaged', 'missing', 'offline', 'equal', 'newer volume',
  'install crash', 'request crash', 'migrated crash', 'lost operator', 'before retirement'])('the service owner can finish a local update or follow its recovery command: %s', async (scenario) => {
  const original = getPluginVersion();
  const old = '2.0.0', broken = '2.0.1', fixed = '2.1.0';
  const command = 'myco server update --target local';
  try {
    const f = fixture();
    using db = new Database(f.paths.databasePath);
    const schema = (stamp: number) => db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(stamp)]);
    const selected = () => localProgram(f.home)?.release;
    const requested = ['request crash', 'migrated crash', 'lost operator', 'before retirement'].includes(scenario);
    const service = { ...f.deps.service, platform: 'win32' as const };
    const name = f.spec.unit.unitName;
    let clock = 0, offered = broken;
    const lines: string[] = [];
    const local = { ...f.deps, service, now: () => clock, sleep: async (ms: number) => { clock += ms; },
      fetchImpl: Object.assign(async () => Response.json({ ok: true, release: selected() ?? broken },
        { status: selected() === broken && scenario !== 'missing' && scenario !== 'damaged' ? 503 : 200 }), { preconnect() {} }) };
    const options = { mycoHome: f.home, local, settings: async () => ({}), report: (line: string) => lines.push(line),
      ...published(broken) };
    const update = () => operateServer({ ...options, ...published(offered) }, 'manual');
    const install = () => startLocalService(f.spec, origin, local, 'install');
    const { readAttempt } = operatorState('local');
    const apply = async () => {
      await expect(operateServer({ ...options, ...published(offered, '#!/bin/sh\nexit 1\n') }, 'manual')).rejects.toThrow('interrupted');
      setPluginVersion(offered);
      return runServerProgram(options, readAttempt(f.home)!.attempt);
    };
    setPluginVersion(['install crash', 'missing', 'damaged'].includes(scenario) ? broken : old);
    const withRunner = scenario === 'migrated crash';
    const { home, spec: { binaryPath } } = f;
    fs.writeFileSync(binaryPath, script);
    if (withRunner) {
      shellBinary(binaryPath, old);
      writeInstallMarker(home, { channel: 'stable', source: 'curl', bin: binaryPath });
      await withRunnerLock(origin, lock => publishRunnerRecord(lock, { version: 1, serverUrl: origin,
        deploymentId: 'local', runnerId: 'runner', name: 'runner', token: newRunnerBearer() }), home);
    }
    if (scenario === 'install crash') {
      await expect(install()).rejects.toThrow(command);
      stopService(f.spec, service);
    } else await install();
    if (scenario === 'damaged' || scenario === 'missing') {
      const file = path.join(f.paths.root, 'program.json');
      if (scenario === 'damaged') fs.writeFileSync(file, '{');
      else fs.unlinkSync(file);
      await expect(operateServer({ ...options, ...published(old) }, 'manual')).rejects.toThrow('No eligible');
    }
    if (scenario === 'newer volume') {
      stopService(f.spec, service);
      schema(SERVER_SCHEMA_VERSION + 1);
      fs.writeFileSync(path.join(home, 'service-state'), 'down');
      await expect(update()).rejects.toThrow('cannot be updated');
      expect(selected()).toBe(old);
      return;
    }
    if (scenario === 'first owner') {
      schema(SERVER_SCHEMA_VERSION - 1);
      stopService(f.spec, service);
      await expect(placedStartup(f.paths, local.native).startup()).rejects.toThrow(command);
      expect(() => createLocalDeployment(DEFAULT_LOCAL_RECORD, local.native, f.paths)).toThrow(command);
      await install();
    }
    if (requested) {
      writeDeploymentMembership({ serverUrl: origin, machineId: 'machine', memberId: 'admin', token: 'A'.repeat(43),
        joinedAt: 1, updatedAt: 1 }, { mycoHome: f.home });
      if (scenario !== 'request crash') schema(SERVER_SCHEMA_VERSION - 1);
      await expect(apply()).rejects.toThrow('When a fixed release is published, run ' + command);
      const restored = scenario === 'request crash';
      expect(selected()).toBe(restored ? old : broken);
      expect(f.platform.running.has(name)).toBe(true);
      if (!restored) stopService(f.spec, service);
      if (scenario === 'lost operator') bindingFile.clear(f.home);
    }
    offered = fixed;
    if (scenario === 'request crash') {
      await apply();
      expect(f.platform.running.has(name)).toBe(true);
    } else {
      f.platform.dispose();
      f.platform.running.clear();
      f.platform.loaded.clear();
      fs.writeFileSync(path.join(home, 'service-state'), scenario === 'before retirement' ? 'interrupt-confirmed' : 'down');
      setPluginVersion(withRunner ? old : '2.2.0-beta.1');
    }
    if (withRunner) {
      const held = readAttempt(home);
      expect(held?.beforeSchema).toBe(SERVER_SCHEMA_VERSION - 1);
      expect(stampedSchemaVersion(f.paths.databasePath, local.native)).toBe(SERVER_SCHEMA_VERSION);
      const { update: release } = runnerRelease(home, broken);
      await updateMachine([], { home, currentVersion: old, runnerServiceInstalled: release.serviceInstalled,
        runRunner: (args, deps) => runner(args, { ...deps, home: f.root, binaryPath, update: release }) });
      let failure: unknown, contacts = 0, idle = false;
      await withoutRunnerContact(home, async () => {
        const trial = readRunnerUpdateState(home).transaction;
        const stop = new AbortController();
        await runWorker({ serverUrl: origin, token: 'fixture', deploymentId: 'local', lockDir: workerLockDir(f.root),
          runRoot: path.join(home, 'runs'), only: ['fixture-missing'], pollIdleMs: 1, log: () => {},
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]), onIdle: async () => { idle = true; },
          fetchImpl: Object.assign(async () => {
            if (++contacts === 2) {
              try {
                await update();
                expect(runnerProgramVersion(binaryPath)).toBe(broken);
                expect(readRunnerUpdateState(home).transaction).toEqual(trial);
              } catch (error) { failure = error; } finally { stop.abort(); }
            }
            throw new TypeError('server down');
          }, { preconnect() {} }),
        });
      });
      expect([contacts, idle]).toEqual([2, false]);
      expect(runnerProgramVersion(binaryPath)).toBe(old);
      expect(readRunnerUpdateState(home).lastResults?.[origin]?.reason).toContain('authenticated contact');
      if (failure) throw failure;
    } else if (scenario === 'offline') {
      offered = old;
      await operateServer({ ...options, releases: () => fetchMycoReleases(async () => new Response(null, { status: 403 })) }, 'manual');
      expect(lines.join(' ')).toContain('offline');
    } else if (scenario === 'before retirement') {
      await expect(update()).rejects.toThrow('interrupted');
      expect(readAttempt(home)?.release).toBe(broken);
      await startLocalService(f.spec, origin, local, 'install');
      await operateServer(options, 'recover');
      expect((await localDatabase(home, local).live()).servingRelease).toBe(fixed);
    } else if (scenario !== 'request crash') {
      if (scenario === 'equal' || scenario === 'withdrawn') offered = old;
      if (scenario === 'withdrawn') await operateServer({ ...options, releases: async () => [] }, 'manual');
      else await update();
      if (scenario === 'equal') expect(lines.join(' ')).toContain('No newer fix');
    }
    expect(installedServiceProgram(f.spec, service)).toBe(operatorProgram(home, offered));
    expect(selected()).toBe(offered);
    expect(stampedSchemaVersion(f.paths.databasePath, local.native)).toBe(SERVER_SCHEMA_VERSION);
    expect(readAttempt(f.home)).toBeNull();
    if (requested) expect(db.query('SELECT result FROM server_update_requests WHERE release=?').get(broken))
      .toEqual({ result: scenario === 'request crash' ? 'failed' : 'abandoned' });
    else expect(lines.join(' ')).toContain('myco login ' + origin);
  } finally { setPluginVersion(original); }
});

it.skipIf(process.platform === 'win32')('a script binds without pickup, repairs a lost program and keeps pending work when the service is down', async () => {
  const f = fixture();
  const original = getPluginVersion();
  const release = '2.0.0';
  const local = { ...f.deps, service: { ...f.deps.service, platform: 'win32' as const },
    fetchImpl: Object.assign(async () => Response.json({ ok: true, release }), { preconnect() {} }) };
  const options = { mycoHome: f.home, local, settings: async () => ({}), ...published(release) };
  using sqlite = new Database(f.paths.databasePath);
  try {
    setPluginVersion(release);
    writeDeploymentMembership({ serverUrl: origin, machineId: 'operator', memberId: 'admin', token: 'A'.repeat(43),
      joinedAt: 1, updatedAt: 1 }, { mycoHome: f.home });
    await startLocalService(f.spec, origin, local, 'install');
    const selected = localProgram(f.home)!;
    fs.rmSync(selected.program);
    f.platform.dispose();
    f.platform.running.clear();
    fs.writeFileSync(path.join(f.home, 'service-state'), 'down');
    expect(await managedLocalService(f.home, selected.program, local.service)).toBe(false);
    await operateServer({ ...options, settings: async () => { await startLocalService(f.spec, origin, local, 'install'); return {}; } }, 'manual');
    expect(bindingFile.read(f.home)?.automaticPickup).toBe(false);
    expect(fs.existsSync(selected.program)).toBe(true);
    await startLocalService(f.spec, origin, local, 'install');
    const env = serverEnvFromBunConfig({ sqlite, blobDir: f.paths.blobDir, canUpdateServer: () => true });
    const admin = { env, memberId: 'admin', now: Date.now() };
    await expect(operateServer({ ...options, releases: async () => [] }, 'manual')).rejects.toThrow('No published release');
    expect(await serverUpdates.serverUpdate(admin)).toMatchObject({ lastRequest: null, operator: { picksUp: false } });
    await serverUpdates.requestUpdate(admin, { release: '2.0.1', channel: 'stable' });
    f.platform.running.clear();
    f.platform.dispose();
    bindingFile.write(f.home, { ...bindingFile.read(f.home)!, automaticPickup: true });
    await expect(operateServer(options, 'daily')).rejects.toThrow('not running');
    await operateServer(options, 'manual');
    await startLocalService(f.spec, origin, local, 'install');
    await expect(operateServer({ ...options, local: { ...local, fetchImpl: f.deps.fetchImpl } }, 'hint')).rejects.toThrow();
    expect((await serverUpdates.serverUpdate(admin)).lastRequest?.state).toBe('pending');
    expect(operatorNotice.read(f.home)).toBeNull();
    let started = false;
    kickOperator(f.home, 'daily', undefined, () => { started = true; return { started, pid: process.pid }; });
    expect(started).toBe(true);
    bindingFile.clear(f.home);
    await expect(operateServer(options, 'manual')).rejects.toThrow('bound machine');
  } finally { setPluginVersion(original); }
});

it.skipIf(process.platform === 'win32').each(['pending', 'missing', 'different attempt', 'another generation', 'changed target', 'rebound',
  'reserve', 'intent', 'switch', 'stop', 'migrated', 'running', 'published', 'forward', 'reported', 'restored',
])('settles native requests from the volume through interruption, lost evidence and changed owners: %s', async (phase) => {
  const original = getPluginVersion(), old = '2.0.0', release = '2.0.1';
  const { attemptFile } = operatorState('local');
  const digest = createHash('sha256').update(script).digest('hex');
  try {
    setPluginVersion(old);
    const f = fixture();
    using sqlite = new Database(f.paths.databasePath);
    const local = { ...f.deps, service: { platform: 'win32' as const, runner: f.platform.runner },
      fetchImpl: Object.assign(async () => Response.json({ ok: true, release: localProgram(f.home)!.release }), { preconnect() {} }) };
    const options = { mycoHome: f.home, local, settings: async () => ({}), ...published(release) };
    await startLocalService(f.spec, origin, local, 'install');
    const owner = { ...localTarget(f.home, local), fingerprint: 'bound', memberId: 'owner', machineId: 'here',
      servingVersion: old, servingRelease: old, automaticPickup: true };
    const bind = () => sqlite.run(renderOperatorSql(bindOperatorSql(owner, Date.now(), row().generation ? row() : null)));
    const row = () => sqlite.query<Observation, []>(renderOperatorSql(operatorSnapshotSql())).get()!;
    bind();
    const binding = { ...owner, generation: row().generation };
    bindingFile.write(f.home, binding);
    const id = 'request', attempt = randomUUID(), channel = 'stable';
    const program = operatorProgram(f.home, release);
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(program, script, { mode: 0o755 });
    const job = { ...binding, id, attempt, channel, release, program, digest, v: 1, protocol: SERVER_UPDATE_PROTOCOL } as const;
    if (phase !== 'missing') attemptFile.write(f.home, phase === 'changed target' ? { ...job, deployment: 'elsewhere' } : job);
    if (phase === 'another generation') bind();
    if (phase === 'published') sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('server.update.automatic','true',0,'owner')");
    sqlite.run(renderOperatorSql(personRequest(row(), { release, channel }, id, Date.now(), owner.memberId)));
    const results = () => sqlite.query('SELECT state,attempt,result,successor FROM server_update_requests').all();
    const recover = () => operateServer(options, 'recover');
    if (['different attempt', 'another generation', 'missing', 'rebound', 'restored'].includes(phase)) {
      sqlite.run(renderOperatorSql(acceptServerUpdateSql({ ...job, ...row(),
        attempt: phase === 'different attempt' ? randomUUID() : attempt }, Date.now())!));
      if (phase === 'rebound') {
        sqlite.run(renderOperatorSql(reportServerUpdateSql(job, { result: 'abandoned', reason: 'abandoned' }, Date.now())));
        bind();
        await recover();
        expect(attemptFile.read(f.home)).toBeNull();
        expect(results()).toMatchObject([{ result: 'abandoned' }]);
        return;
      }
      if (phase === 'restored') {
        attemptFile.write(f.home, { ...job, restart: true, beforeSchema: SERVER_SCHEMA_VERSION, failed: true });
        await recover();
        expect(results()).toMatchObject([{ result: 'failed', attempt }]);
        return;
      }
    }
    if (['different attempt', 'another generation', 'changed target'].includes(phase)) {
      await expect(recover()).rejects.toThrow(phase === 'changed target' ? 'no longer matches' : 'Machine here');
      expect(!!attemptFile.read(f.home)).toBe(phase !== 'another generation');
      expect(row().servingRelease).toBe(old);
      return;
    }
    const detach = () => {
      f.platform.dispose();
      f.platform.running.clear();
      f.platform.loaded.clear();
    };
    detach();
    const state = path.join(f.home, 'service-state');
    fs.writeFileSync(state, 'live');
    if (!['pending', 'missing', 'reported'].includes(phase)) {
      if (phase === 'migrated') sqlite.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION - 1)]);
      fs.writeFileSync(state, 'interrupt-' + (phase === 'forward' ? 'published' : phase));
      await expect(recover()).rejects.toThrow('interrupted');
      expect(results()).toMatchObject([{ state: 'accepted', attempt, result: null }]);
      expect(stampedSchemaVersion(f.paths.databasePath, local.native)).toBe(SERVER_SCHEMA_VERSION);
      expect(row().servingRelease).toBe(old);
      expect(() => createLocalDeployment(DEFAULT_LOCAL_RECORD, local.native, f.paths)).toThrow('accepted request');
    }
    if (phase === 'reserve') {
      fs.writeFileSync(state, 'interrupt-confirmed');
      await expect(operateServer(options, 'manual')).rejects.toThrow('interrupted');
      expect(localProgram(f.home)?.release).toBe(release);
    }
    if (phase === 'missing') {
      const fresh = fixture();
      fs.writeFileSync(fresh.paths.databasePath, sqlite.serialize());
      fs.writeFileSync(path.join(fresh.home, 'service-state'), 'down');
      const restored = { ...options, mycoHome: fresh.home, local: { ...fresh.deps,
        fetchImpl: Object.assign(async () => Response.json({ ok: true, release }), { preconnect() {} }) },
        ask: async () => 'yes', setAutomatic: async () => {} };
      using copy = new Database(fresh.paths.databasePath);
      copy.run("INSERT INTO schema_meta(key,value) VALUES('maintenance_claim',?)", [JSON.stringify({ owner: attempt, operation: 'update', claimed_at: 0 })]);
      await expect(operateServer(restored, 'manual')).rejects.toThrow('Recover a self-hosted update');
      copy.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
      await operateServer(restored, 'manual');
      expect(copy.query('SELECT result FROM server_update_requests').get()).toEqual({ result: 'abandoned' });
      writeDeploymentMembership({ serverUrl: origin, machineId: 'new', memberId: 'admin', token: 'A'.repeat(43),
        joinedAt: 1, updatedAt: 1 }, { mycoHome: fresh.home });
      await startLocalService(fresh.spec, origin, restored.local, 'install');
      expect(localProgram(fresh.home)?.release).toBe(release);
      await operateServer(restored, 'manual');
      expect(bindingFile.read(fresh.home)?.machineId).toBe('new');
      expect(copy.query('SELECT machine_id FROM server_operator').get()).toEqual({ machine_id: 'new' });
      await expect(recover()).rejects.toThrow('myco server update --target local');
      expect(attemptFile.read(f.home)).toBeNull();
      expect(results()).toMatchObject([{ state: 'accepted', attempt }]);
      fs.writeFileSync(resolveMachineIdPath(f.home), 'replacement');
      await expect(startLocalService(f.spec, origin, local, 'install')).rejects.toThrow('uninstall');
      uninstallService(f.spec, local.service);
      await startLocalService(f.spec, origin, local, 'install');
      const interactive = { ...options, ask: async () => 'yes', setAutomatic: async () => {},
        releases: async () => (await options.releases()).map(r => ({ ...r, tag_name: 'myco/v' + old })) };
      await operateServer(interactive, 'manual');
      expect(results()).toMatchObject([{ result: 'abandoned' }, { result: 'no_update' }]);
      return;
    }
    if (phase === 'published' || phase === 'forward') {
      await startLocalService(f.spec, origin, local, 'install');
      setPluginVersion(release);
      try {
        await expect(runServerProgram({ ...options, settings: async () => { throw new Error('unauthorized'); } }, attempt))
          .rejects.toThrow('myco login');
        expect(results()).toMatchObject([{ state: 'accepted', result: 'recovery_needed' }]);
        const answers = [
          { device_code: MYCO_TOKENS.device.format('d'.repeat(43)), user_code: 'BCDF-2345', expires_in: 600, interval: 5 },
          { joined: true, memberId: 'owner', token: MYCO_TOKENS.member.format('a'.repeat(43)), tokenId: 'mt_device',
            expiresAt: Date.now() + 100000, role: 'admin', projectId: null },
        ];
        expect(await login([origin, '--no-agents'], { mycoHome: f.home, machineId: 'here', cwd: f.root,
          sleep: async () => {}, stdout: () => {}, fetch: Object.assign(async () => Response.json(answers.shift() ?? {}), { preconnect() {} }) })).toBe(true);
        if (phase === 'forward') {
          const later = published('2.1.0');
          await operateServer({ ...options, ...later, binary: { ...later.binary, download: async (url, dest) => {
            detach();
            await later.binary.download(url, dest);
          } } }, 'manual');
          expect(results()).toMatchObject([{ result: 'abandoned' }, { result: 'updated', successor: '2.1.0' }]);
          return;
        }
        await runServerProgram(options, attempt);
        const older = { ...local, fetchImpl: Object.assign(async () => Response.json({ ok: true, release: old }), { preconnect() {} }) };
        await operateServer({ ...options, local: older }, 'daily');
        expect(row().servingRelease).toBe(old);
        expect(results()).toHaveLength(1);
        await operateServer(options, 'recover');
      } finally { setPluginVersion(old); detach(); }
    } else await recover();
    if (phase === 'reported') {
      for (const mode of ['source', 'rollback'] as const) {
        await expect(withOperatorLock(f.home, 'local', () => settleAttempt(operatorFor(options), options, mode)))
          .rejects.toThrow('does not support');
      }
      attemptFile.write(f.home, job);
      await startLocalService(f.spec, origin, local, 'install');
      await recover();
      detach();
    }
    expect(row().servingRelease).toBe(release);
    expect(results()).toEqual([{ state: 'settled', attempt, result: 'updated', successor: release }]);
    expect(attemptFile.read(f.home)).toBeNull();
    if (phase === 'reported') {
      for (const step of ['directory', 'secrets', 'schema', 'record']) {
        expect(() => createLocalDeployment(DEFAULT_LOCAL_RECORD, local.native, f.paths, reached => {
          if (reached === step) throw new Error('interrupted');
        })).toThrow('interrupted');
        expect(createLocalDeployment(DEFAULT_LOCAL_RECORD, local.native, f.paths).applied).toBe(0);
        expect(row().servingRelease).toBe(release);
        expect(results()).toMatchObject([{ attempt, result: 'updated' }]);
      }
    }
  } finally { setPluginVersion(original); }
});

/** One machine that is a member, a runner and the operator of the server it runs, all on an alpha, with a beta published. */
async function oneMachine() {
  const f = fixture(), alpha = '2.0.0-alpha.9', beta = '2.0.0-beta.1';
  const { home, spec: { binaryPath } } = f;
  setPluginVersion(alpha);
  shellBinary(binaryPath, alpha);
  writeInstallMarker(home, { channel: 'alpha', source: 'curl', bin: binaryPath });
  const service = { platform: 'win32' as const, runner: f.platform.runner };
  const local = { ...f.deps, service, fetchImpl: Object.assign(async () => Response.json({ ok: true, release: localProgram(home)!.release }), { preconnect() {} }) };
  writeDeploymentMembership({ serverUrl: origin, machineId: 'operator', memberId: 'admin', token: 'A'.repeat(43), joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  await withRunnerLock(origin, lock => publishRunnerRecord(lock, { version: 1, serverUrl: origin, deploymentId: localDeploymentId(f.paths)!, runnerId: 'rn_one', name: 'runner', token: newRunnerBearer() }), home);
  await startLocalService(f.spec, origin, local, 'install');
  const { update: release } = runnerRelease(home, beta);
  const deps = { mycoHome: home, home: f.root, binaryPath, update: release };
  const follow = runnerUpdater(origin, deps, () => {}, true);
  follow.onContact({ release: alpha, target: 'local' });
  let looks = 0;
  const assets = published(beta);
  const options = { mycoHome: home, local, settings: async () => ({}), ...assets, releases: async () => { looks++; return assets.releases(); } };
  const setup = () => operateServer({ ...options, ask: async q => q.startsWith('Should') ? 'y' : 'n', setAutomatic: async () => {} }, 'setup');
  await setup();
  const sqlite = new Database(f.paths.databasePath);
  const admin = () => ({ env: serverEnvFromBunConfig({ sqlite, blobDir: f.paths.blobDir, canUpdateServer: () => true }), memberId: 'admin', now: Date.now() });
  /** The new program's own process takes the service over, and this one sees it again after. */
  const detached = async <T>(run: (binary: typeof assets.binary) => Promise<T>): Promise<T> => {
    f.platform.dispose(); f.platform.running.clear(); f.platform.loaded.clear();
    fs.writeFileSync(path.join(home, 'service-state'), 'live');
    await startLocalService(f.spec, origin, local, 'install');
    try {
      return await run({ ...assets.binary, download: async (url, dest) => {
        f.platform.dispose(); f.platform.running.clear(); f.platform.loaded.clear();
        await assets.binary.download(url, dest);
      } });
    } finally { await startLocalService(f.spec, origin, local, 'install'); }
  };
  const operate = async (mode: 'manual' | 'hint') => {
    await detached(binary => operateServer({ ...options, binary }, mode));
    return servingHere(options);
  };
  /** The command's own server update: only the releases, the service and the server's answers are this test's. */
  const updateServer = (at: string, confirmed: Parameters<typeof updateServerHere>[1]) => detached(binary => updateServerHere(at, confirmed, {
    // What the new program started is seen from here as soon as it runs.
    local: { ...local, get service() {
      if (f.platform.running.size === 0 && fs.readFileSync(path.join(home, 'service-state'), 'utf8') === 'new') {
        const task = f.spec.unit.unitName;
        f.platform.runner('schtasks', ['/Create', '/TN', task, '/XML', servicePaths(f.spec, 'win32').unitFile]);
        f.platform.runner('schtasks', ['/Run', '/TN', task]);
      }
      return service;
    } }, releases: assets.releases, binary, fetchImpl: Object.assign(async () => Response.json({ persisted: true }), { preconnect() {} }) }));
  const runs = async () => ({ server: await servingHere(options), program: runnerProgramVersion(binaryPath) });
  return { f, home, binaryPath, alpha, beta, release, deps, follow, options, assets, sqlite, admin, setup, operate, updateServer, runs, looks: () => looks };
}

it.skipIf(process.platform === 'win32')('myco update leads one machine that is member, runner and operator from an alpha to a beta, its server first', async () => {
  const original = getPluginVersion(), said: string[] = [], asked: string[] = [];
  const prints = [spyOn(console, 'log'), spyOn(console, 'error')].map(print => print.mockImplementation((line: unknown) => { said.push(String(line)); }));
  try {
    const m = await oneMachine();
    using sqlite = m.sqlite;
    await settingsWriter(m.admin().env.db).setLeaf('server.update.channel', 'beta', 'admin', Date.now());
    const update = async (args: string[], answer?: string | (() => Promise<string>), updateServer: typeof m.updateServer = m.updateServer, currentVersion = m.alpha) => {
      said.length = 0;
      await updateMachine(args, { home: m.home, currentVersion, fetchReleases: m.assets.releases, runnerServiceInstalled: () => true, isMemberHome: () => false, updateServer,
        ...(answer === undefined ? {} : { ask: async (question: string) => { asked.push(question); return typeof answer === 'string' ? answer : answer(); } }),
        runRunner: (args, deps) => runner(args, { ...deps, ...m.deps }) });
      const code = process.exitCode;
      process.exitCode = 0;
      return { code, text: said.join('\n') };
    };
    const first = `Update the server first: run myco server update --target local on this machine. ${origin} runs ${m.alpha}, so this machine can't take Myco ${m.beta} yet.`;
    expect((await update(['--check'], 'y')).text).toContain(first);
    expect(await update([])).toMatchObject({ code: 1, text: expect.stringContaining(first) });
    expect(await update([], 'n')).toEqual({ code: 0, text: 'Nothing was changed. When you are ready, run myco server update --target local, then myco update.' });
    expect(await update([], '', async () => { throw new Error('offline'); })).toEqual({ code: 1,
      text: 'The server update did not finish: offline\nThis machine stays as it is. Next: myco server update --target local, then myco update.' });
    for (const args of [['9.9.9'], [m.beta, '--channel', 'stable']]) expect((await update(args, 'y')).text, 'no server goes first for a release that is not one to install').toContain(
      `there is no release ${args[0]} for this machine on the ${args[2] ?? 'alpha'} channel`);
    shellBinary(m.binaryPath, '2.0.0-beta.2');
    expect(await update([m.beta], 'y', undefined, '2.0.0-beta.2'), 'nor for one older than what this machine has').toMatchObject({ code: 1, text: expect.stringMatching(/older than 2\.0\.0-beta\.2, which is installed\)\nMyco: from 2\.0\.0-beta\.2 to 2\.0\.0-beta\.2 /) });
    shellBinary(m.binaryPath, m.alpha);
    // While the question stands, this home becomes the operator of another server at the same address.
    const own = sqlite.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
    const become = async (id: string) => { sqlite.run("UPDATE schema_meta SET value=? WHERE key='deployment_id'", [id]); fs.rmSync(bindingFile.file(m.home)); await m.setup(); return 'y'; };
    expect(await update([], () => become('another'))).toEqual({ code: 1, text: 'The server update did not finish: the server this machine updates was changed or set up again after you were asked. Nothing was updated.\nThis machine stays as it is. Next: myco update.' });
    expect(readRunnerUpdateState(m.home).servers?.[origin]?.release, 'nothing is recorded against the server the question named').toBe(m.alpha);
    await become(own.value);
    expect([asked.length, await m.runs()]).toEqual([3, { server: m.alpha, program: m.alpha }]);
    const went = await update([], '');
    expect(asked.at(-1)).toContain(`that server goes first: it runs ${m.alpha}. Update the server now, then this machine? [Y/n]`);
    expect(went.text).toContain(`${origin} runs ${m.beta}.\nNow this machine.`);
    expect(went.text).not.toContain('myco server update');
    await healthyLocal(m);
    expect([asked.length, await m.runs(), readRunnerUpdateState(m.home).lastResults?.[origin]?.result]).toEqual([4, { server: m.beta, program: m.beta }, 'updated']);
  } finally { for (const print of prints) print.mockRestore(); setPluginVersion(original); process.exitCode = 0; }
});

it.skipIf(process.platform === 'win32')('Health leads the same machine there: one look for many asks, then Update now, and the runner follows', async () => {
  const original = getPluginVersion();
  try {
    const m = await oneMachine();
    using sqlite = m.sqlite;
    // The look it makes by itself is not due.
    bindingFile.write(m.home, { ...bindingFile.read(m.home)!, checked: Date.now() });
    const page = () => serverUpdates.serverUpdate(m.admin());
    await settingsWriter(m.admin().env.db).setLeaf('server.update.channel', 'beta', 'admin', Date.now());
    const { lookAskedAt } = await page();
    expect(lookAskedAt).toBeNumber();
    for (let ask = 0; ask < 3; ask++) await serverUpdates.requestLook(m.admin());
    await expect(operateServer({ ...m.options, releases: async () => { throw new Error('offline'); } }, 'hint')).rejects.toThrow('offline');
    expect((await page()).lookAskedAt).toBe(lookAskedAt);
    // The machine's runner hears of the look when it next contacts its server, and starts it.
    sqlite.run("INSERT INTO runners(id,name,machine_id,created_at) VALUES('rn_one','runner','operator',1)");
    const started: string[][] = [];
    let leave = new AbortController();
    const fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/worker/claim')) { leave.abort(); return Response.json({ persisted: true, claimed: false }); }
      return Response.json({ persisted: true, runner: { id: 'rn_one', deploymentId: localDeploymentId(m.f.paths), name: 'runner' }, release: m.alpha, target: 'local',
        ...(String(input).endsWith('/runners/contact') ? await updateHint(m.admin().env.db, { runnerId: 'rn_one' }, Date.now()) : {}) }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
    }) as unknown as typeof globalThis.fetch;
    for (let contact = 0; contact < 2; contact++) {
      started.length = 0;
      leave = new AbortController();
      await runner(['run', '--server', origin], { ...m.deps, fetch, signal: leave.signal, platform: 'linux', lockDir: path.join(m.home, 'locks'), detect: () => [{ id: 'codex', installed: true, authenticated: true }],
        ownDeploymentUrls: async () => [origin], stdout: () => {}, spawnOperator: (_command, args) => { started.push([...args]); return { started: true, pid: process.pid }; } });
      expect(started.map(args => args.at(-3))).toEqual(contact === 0 ? ['hint'] : []);
      for (const args of started) await operateServer(m.options, args.at(-3) as 'hint');
    }
    expect([m.looks(), await page()]).toMatchObject([1, { lookAskedAt: null, newestRelease: m.beta, lastLook: { channel: 'beta', release: m.beta }, lastRequest: null }]);
    // A look that fails keeps what was known. One that is answered with no release takes the withdrawn one back.
    for (const [releases, newest, found] of [[async () => { throw new Error('offline'); }, m.beta, m.beta], [async () => [], null, null], [m.assets.releases, m.beta, m.beta]] as const) {
      await serverUpdates.requestLook(m.admin());
      await operateServer({ ...m.options, releases }, 'hint').catch(error => expect(error.message).toBe('offline'));
      expect(await page()).toMatchObject({ newestRelease: newest, lastLook: { release: found } });
    }
    await serverUpdates.requestUpdate(m.admin(), { release: m.beta, channel: 'beta' });
    expect(await m.operate('hint')).toBe(m.beta);
    m.follow.onContact({ release: m.beta, target: 'local' });
    expect(await m.follow.idle()).toBe('restart');
    await healthyLocal(m);
    expect(await m.runs()).toEqual({ server: m.beta, program: m.beta });
  } finally { setPluginVersion(original); }
});
