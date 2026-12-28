import { operatorState } from '@myco/runtime/operator-state.js';
import { globalFetchDouble } from '../helpers/global-fetch.js';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/runner.js';
import { run as worker } from '@myco/cli/worker.js';
import { preflightRunnerService, runnerServiceContact, LEGACY_WORKER_WORDS } from '@myco/cli/runner-service.js';
import { publishRunnerRecord, readRunnerRecord, runnerRecordPath, withRunnerLock, RUNNER_RECORD_VERSION } from '@myco/runner/runner-registry.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { sweepWorkerServices } from '@myco/cli/worker-service.js';
import { installWorkerService, listWorkerUnits, workerServiceSpec } from '@myco/runner/service.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { runRunnerUpdateHelper } from '@myco/runner/update-helper.js';
import { installService, serviceOutput, servicePaths } from '@myco/server/service.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { runnerUpdater } from '@myco/cli/runner-update.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { holdWorkerInstance, workerLockPath, workerHolder } from '@myco/runner/instance.js';
import { readRunnerUpdateState, runnerUpdateStatePath, withRunnerUpdateState } from '@myco/runner/update.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';

const { bindingFile } = operatorState('cloudflare');

const SERVER = 'https://runner.example';
const TOKEN = `mycorun_${'r'.repeat(43)}`;
const MEMBER_TOKEN = MYCO_TOKENS.member.format('m'.repeat(43));
let root: string;
let mycoHome: string;
let home: string;
let output: string[];
let errors: string[];
let platform: ReturnType<typeof recordingPlatform>;
let authorizations: string[];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-runner-service-'));
  home = path.join(root, 'home'); mycoHome = path.join(root, 'runner-home');
  output = []; errors = []; authorizations = []; platform = recordingPlatform();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const enroll = () => withRunnerLock(SERVER, (lock) => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: SERVER, deploymentId: 'dep-one', runnerId: 'runner-one', name: 'mini', token: TOKEN, refreshAfter: 8888888 }), mycoHome);
const member = () => writeDeploymentMembership({ serverUrl: SERVER, token: MEMBER_TOKEN, machineId: 'machine-one', joinedAt: 1, updatedAt: 1 }, { mycoHome });
const contact = (refuse = false, state: 'enabled' | 'paused' = 'enabled'): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  expect(['/runners/contact', '/runners/rotate']).toContain(new URL(request.url).pathname);
  authorizations.push(request.headers.get('authorization')!);
  return refuse ? Response.json({ error: 'unauthorized' }, { status: 401 }) : Response.json({ persisted: true, runner: { id: 'runner-one', name: 'mini', deploymentId: 'dep-one', state }, credential: { id: 'credential-one', expiresAt: 9999999, refreshAfter: 8888888 } });
}) as typeof fetch;
const deps = (os_: 'darwin' | 'linux' | 'win32' = 'darwin') => ({
  mycoHome, home, binaryPath: path.join(root, 'bin', 'myco'), platform: os_, runner: platform.runner,
  lockDir: path.join(root, 'locks'), harnessDirs: () => ['/fixture/harness/bin'], detect: () => [{ id: 'codex', installed: true, authenticated: true }],
  fetch: contact(), now: () => 1000, stdout: (line: string) => output.push(line), stderr: (line: string) => errors.push(line),
});
/** This machine keeps the server up to date, and last looked for a release at `checked`. */
const bindOperator = (checked?: number): void => {
  fs.mkdirSync(path.dirname(bindingFile.file(mycoHome)), { recursive: true });
  bindingFile.write(mycoHome, { target: 'cloudflare', origin: SERVER, account: 'account', database: 'db', databaseName: 'db',
    worker: 'fixture', fingerprint: 'proof', generation: 'one', machineId: 'machine', memberId: 'owner', automaticPickup: true, checked });
};
/** The releases as they are read while `version` is the newest. */
const NEWER = (triple: ReturnType<typeof resolveTargetTriple> = resolveTargetTriple(), version = '2.0.0-alpha.3'): Response => Response.json([{ tag_name: `myco/v${version}`, prerelease: true,
  assets: [assetName(triple), 'SHA256SUMS'].map(name => ({ name, browser_download_url: 'https://fixture.invalid/' + name })) }]);
/** An installed runner service whose program is `script`. */
const installRunner = (scoped: ReturnType<typeof deps>, script: string): void => {
  fs.mkdirSync(path.dirname(scoped.binaryPath), { recursive: true });
  fs.writeFileSync(scoped.binaryPath, script, { mode: 0o755 });
  installWorkerService({ ...scoped, serverUrl: SERVER, executor: 'runner' }, [], { runner: platform.runner });
};

describe('explicit runner service opt-in', () => {

  for (const { why, args = [], releases = NEWER, marker = true, said } of [
    { why: 'the releases can\'t be read', releases: () => { throw new Error('offline'); }, said: 'the releases could not be read' },
    { why: 'the version asked for is older', args: ['--target-version', '2.0.0-alpha.1'], releases: () => NEWER(undefined, '2.0.0-alpha.1'), said: '2.0.0-alpha.1 is older than 2.0.0-alpha.2' },
    { why: 'an update asked for earlier waits and no release is newer', releases: () => Response.json([]), said: '(already current)' },
    { why: 'Myco was installed with no 2.x channel', marker: false, said: 'no installed 2.x release channel' },
  ]) it(`stops nothing for update --now where ${why}, and says so`, async () => {
    await enroll();
    const scoped = deps('linux');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.2\n');
    if (marker) writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    withRunnerUpdateState(mycoHome, state => { state.requests = { [SERVER]: { id: 'earlier', requestedAt: 1, manual: true, clearBlock: true } }; });
    platform.commands.length = 0;
    await run(['update', '--now', '--server', SERVER, ...args], { ...scoped, update: { fetch: globalFetchDouble(async () => releases()) } });
    expect([...output, ...errors].join('\n')).toContain(said);
    expect(platform.commands.filter(line => /stop|disable|restart/.test(line))).toEqual([]);
    expect(readRunnerUpdateState(mycoHome).requests?.[SERVER]?.id).toBe('earlier');
  });

  it('starts the second of two runners again on the release the first installed for both', async () => {
    await enroll();
    const scoped = deps('linux'), program = process.execPath;
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.3\n');
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const held = LifecycleLock.acquire(workerLockPath(scoped.lockDir, SERVER), { command: 'fixture runner' });
    if (!held.acquired) throw new Error('fixture lock unavailable');
    // This runner was started before the release was put in place, and still runs the one before it.
    const running = runnerUpdater(SERVER, { ...scoped, version: '2.0.0-alpha.1' }, () => {}, true);
    running.contactPayload(); running.recordRuntimeCapability(workerHolder(scoped.lockDir, SERVER)!);
    platform.commands.length = 0;
    const runner = (command: string, args: readonly string[]) => { if (args.includes('disable')) held.lock.release(); return platform.runner(command, args); };
    try {
      // The command comes from the program both runners share.
      process.execPath = scoped.binaryPath;
      const now = () => run(['update', '--now', '--server', SERVER], { ...scoped, runner, update: { fetch: globalFetchDouble(async () => NEWER()) } });
      expect({ updated: await now(), errors }).toEqual({ updated: true, errors: [] });
      expect(output.join('\n')).toContain('Myco: from 2.0.0-alpha.1 to 2.0.0-alpha.3 on channel alpha');
      expect(platform.commands.some(line => line.includes('disable'))).toBe(true);
      expect(platform.running.size).toBe(1);
      platform.commands.length = 0; output.length = 0;
      expect(await now()).toBe(true);
      expect(output.join('\n')).toContain('(already current)');
      expect(platform.commands.some(line => line.includes('disable'))).toBe(false);
    } finally { process.execPath = program; held.lock.release(); }
  });

  it('applies update --now before returning and restarts after verification failure', async () => {
    await enroll();
    const scoped = deps('linux');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.1\n');
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const candidate = '#!/bin/sh\necho 2.0.0-alpha.2\n';
    const asset = 'myco-linux-arm64';
    const runner = (command: string, args: readonly string[]) => {
      const result = platform.runner(command, args);
      if (args.includes('is-active') && readRunnerUpdateState(mycoHome).transaction?.phase === 'healthy') return { status: null };
      if (command === 'systemctl' && args.includes('restart') && fs.readFileSync(scoped.binaryPath, 'utf8') === candidate) {
        expect(workerHolder(scoped.lockDir, SERVER)).toBeNull();
        withRunnerUpdateState(mycoHome, state => { state.transaction!.phase = 'healthy'; });
      }
      return result;
    };
    const fetch_ = globalFetchDouble(async () => Response.json([{ tag_name: 'myco/v2.0.0-alpha.2', prerelease: true, assets: [
      { name: asset, browser_download_url: 'https://fixture.invalid/binary' },
      { name: 'SHA256SUMS', browser_download_url: 'https://fixture.invalid/sums' },
    ] }]));
    const update = { fetch: fetch_, targetTriple: () => 'linux-arm64' as const, probe: () => ({ runs: true as const }),
      stageDeps: { download: async (url: string, dest: string) => {
        expect(workerHolder(scoped.lockDir, SERVER)?.pid).toBe(process.pid);
        expect(platform.running.size).toBe(0);
        fs.writeFileSync(dest, url.endsWith('/binary') ? candidate : `${'a'.repeat(64)}  ${asset}\n`);
      }, computeSha256: async () => 'a'.repeat(64) },
    };
    const updated = await run(['update', '--now', '--server', SERVER], { ...scoped, runner, version: '2.0.0-alpha.1', update,
      updateHelper: { probe: () => ({ runs: true }) },
    });
    expect({ updated, output, errors }).toMatchObject({ updated: true });
    // The update started the service itself, so nothing starts it a second time.
    expect(output.filter(line => line.startsWith('Starting runner service'))).toEqual(['Starting runner service with the updated program.']);
    expect(fs.readFileSync(scoped.binaryPath, 'utf8')).toBe(candidate);
    expect(readRunnerUpdateState(mycoHome).lastResults?.[SERVER]?.result).toBe('updated');
    expect(platform.running.size).toBe(1);
    const newer = globalFetchDouble(async () => Response.json([{ tag_name: 'myco/v2.0.0-alpha.3', prerelease: true, assets: [
      { name: asset, browser_download_url: 'https://fixture.invalid/binary' },
      { name: 'SHA256SUMS', browser_download_url: 'https://fixture.invalid/sums' },
    ] }]));
    expect(await run(['update', '--now', '--server', SERVER], { ...scoped, runner, version: '2.0.0-alpha.2',
      update: { ...update, fetch: newer, stageDeps: { ...update.stageDeps, computeSha256: async () => 'b'.repeat(64) } },
    })).toBe(false);
    expect(fs.readFileSync(scoped.binaryPath, 'utf8')).toBe(candidate);
    expect(platform.running.size).toBe(1);

    // Newer than its server, which this machine updates: refused with the service left running.
    bindOperator();
    withRunnerUpdateState(mycoHome, state => { state.servers = { [SERVER]: { release: '2.0.0-alpha.2', schema: 1, target: 'local' } }; });
    output.length = 0;
    expect(await run(['update', '--now', '--server', SERVER], { ...scoped, version: '2.0.0-alpha.2', update: { ...update, fetch: newer },
      runner: (command, args) => { expect(args.some(arg => ['stop', 'disable', 'restart'].includes(arg))).toBe(false); return runner(command, args); } })).toBe(false);
    expect(output.join('\n')).toContain('Update the server first: run myco server update --target cloudflare on this machine.');
    expect(output.join('\n')).not.toContain('Stopping runner service');
    expect(platform.running.size).toBe(1);
  });

  it('guards the custom Codex login directory during service preflight', async () => {
    const saved = process.env.CODEX_HOME;
    const install = path.join(root, 'custom-codex');
    process.env.CODEX_HOME = install;
    fs.mkdirSync(install, { recursive: true });
    const binary = path.join(install, 'codex');
    fs.writeFileSync(binary, 'fixture');
    try {
      const preview = await preflightRunnerService({ ...deps(), serverUrl: SERVER, executor: 'runner' }, [], {
        detect: () => [{ id: 'codex', installed: true, authenticated: true }], locate: () => binary,
      });
      expect(preview?.codex).toMatchObject({ ok: false, rule: 'overlaps-codex-login' });
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved;
    }
  });

  it('queues a live Windows task change until the idle handoff and preserves the runner program', async () => {
    await enroll();
    const scoped = { ...deps('win32'), version: '2.0.0', ownDeploymentUrls: async () => [] };
    const spec = workerServiceSpec({ ...scoped, serverUrl: SERVER, executor: 'runner' }, []);
    const name = spec.unit.unitName;
    const file = servicePaths(spec, 'win32').unitFile;
    const program = '#!/bin/sh\nif [ "$1" = service-run ]; then echo service-run; else echo 2.0.0; fi\n';
    fs.mkdirSync(path.dirname(spec.binaryPath), { recursive: true });
    fs.writeFileSync(spec.binaryPath, program, { mode: 0o755 });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Actions><Exec><Command>cmd.exe</Command>' +
      '<Arguments>/c "set "PATH=/tools;%PATH%" &amp;&amp; set "MYCO_HOME=' + mycoHome + '" &amp;&amp; "' + spec.binaryPath +
      '" runner run --server ' + SERVER + ' &gt;&gt; /logs/out 2&gt;&gt; /logs/err"</Arguments></Exec></Actions></Task>');
    platform.runner('schtasks', ['/Create', '/TN', name, '/XML', file]);
    platform.runner('schtasks', ['/Run', '/TN', name]);
    const task = () => readWindowsAction(serviceOutput(platform.runner('schtasks', ['/Query', '/TN', name, '/XML'])));
    const lock = holdWorkerInstance(scoped.lockDir, [SERVER], 'dep-one');
    if (!lock.held) throw new Error('runner lock unavailable');
    try {
      expect(await run(['install', '--server', SERVER], scoped)).toBe(false);
      expect(errors.join(' ')).toContain('myco runner install');
      expect(readRunnerUpdateState(mycoHome).taskRefresh).toBeUndefined();
      runnerUpdater(SERVER, scoped, scoped.stdout, true).recordRuntimeCapability(workerHolder(scoped.lockDir, SERVER)!);
      expect(await run(['install', '--server', SERVER], scoped)).toBe(true);
      expect(output.join('\n')).toContain('between runs');
      expect(task()?.legacy).toBe(true);
      expect(platform.running.has(name)).toBe(true);
      const updater = runnerUpdater(SERVER, { ...scoped, update: {
        installGuardian: guardian => installService(guardian, scoped),
      } }, scoped.stdout, true);
      expect(await updater.idle()).toBe('restart');
    } finally { lock.release(); }
    await runRunnerUpdateHelper(runnerUpdateStatePath(mycoHome), { runner: scoped.runner, presence: () => 'absent', now: scoped.now });
    expect(task()).toMatchObject({ legacy: false, role: 'runner', binaryPath: spec.binaryPath, folders: expect.arrayContaining(['/tools']) });
    expect(platform.running.has(name)).toBe(true);
    expect(readRunnerUpdateState(mycoHome).transaction).toBeUndefined();
    expect(readRunnerUpdateState(mycoHome).guardian).toBeDefined();
  });

  for (const refused of [false, true]) it(`observes runner authority without renewal or record writes when renew is false (${refused ? 'refused' : 'enabled'})`, async () => {
    await enroll();
    await withRunnerLock(SERVER, (lock) => publishRunnerRecord(lock, { ...readRunnerRecord(SERVER, mycoHome)!, tokenExpiresAt: 500, refreshAfter: 400 }), mycoHome);
    const before = readRunnerRecord(SERVER, mycoHome);
    const fetch_: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toBe('/runners/contact');
      return contact(refused)(input, init);
    }) as typeof fetch;
    expect((await runnerServiceContact(SERVER, { ...deps(), renew: false, fetch: fetch_ })).class).toBe(refused ? 'unauthorized' : 'acked');
    expect(authorizations).toEqual([`Bearer ${TOKEN}`]);
    expect(readRunnerRecord(SERVER, mycoHome)).toEqual(before);
  });

  it('status inventories legacy workers across homes without registration or a matching local unit', async () => {
    const otherHome = path.join(root, 'other home');
    installWorkerService({ ...deps(), mycoHome: otherHome, serverUrl: SERVER }, [], { runner: platform.runner });
    for (const command of [run, worker]) {
      for (const verb of ['status', 'doctor']) {
        output.length = 0;
        await command([verb], deps());
        expect(output.join('\n')).toContain(`owning MYCO_HOME='${otherHome}'`);
        expect(output.join('\n')).toContain(`MYCO_HOME='${otherHome}' myco worker uninstall --server '${SERVER}'`);
      }
    }
    await enroll();
    output.length = 0;
    await run(['status'], deps());
    expect(output.join('\n')).toContain(`owning MYCO_HOME='${otherHome}'`);
  });

  it('keeps both credentials out of the installed service', async () => {
    member();
    await enroll();
    expect(await run(['install', '--server', SERVER], deps('linux'))).toBe(true);
    const spec = workerServiceSpec({ ...deps('linux'), serverUrl: SERVER, executor: 'runner' }, []);
    const file = path.join(home, '.config', 'systemd', 'user', `${spec.unit.unitName}.service`);
    const bytes = fs.readFileSync(file, 'utf8');
    expect(bytes).not.toContain(MEMBER_TOKEN);
    expect(bytes).not.toContain(TOKEN);
  });

  it('stops taking work after removal and clears the local registration for a fresh enrollment', async () => {
    await enroll();
    await run(['install', '--server', SERVER], deps());
    let workerRequests = 0, contacts = 0;
    const scoped = { ...deps(), signal: AbortSignal.timeout(2000), machineId: 'machine-test', hostname: () => 'mini',
      sleep: async () => {}, fetch: (async (input, init) => {
        const request = new Request(input, init);
        switch (new URL(request.url).pathname) {
          case '/runners/contact': contacts++; return Response.json({ error: 'unauthorized', code: 'runner_removed', removedAt: 500 }, { status: 401 });
          case '/auth/runner/start': return Response.json({ device_code: MYCO_TOKENS.registration.format('d'.repeat(43)), user_code: 'BCDF-2345', expires_in: 600, interval: 5 });
          case '/auth/runner/poll': return Response.json({ registered: true, runnerId: 'runner-two', name: 'mini', deploymentId: 'dep-one' });
          default: workerRequests++; throw new Error('unexpected runner request');
        }
      }) as typeof fetch };
    expect(await run(['install'], scoped)).toBe(false);
    expect(errors.pop()).toContain('was removed as a runner');
    expect(await run(['status'], scoped)).toBe(false);
    const status = output.join('\n');
    expect(status).toContain('This machine was removed as a runner on 1970-01-01T00:00:00.500Z and takes no work');
    expect(status).toContain(`myco runner uninstall --server ${SERVER}`);
    expect(status).toContain(`myco runner register ${SERVER}`);
    output.length = 0;
    expect(await run(['run'], scoped)).toBe(true);
    expect(await run(['run'], scoped)).toBe(true);
    expect(contacts).toBe(3);
    expect(workerRequests).toBe(0);
    expect(output.join('\n').match(/removed as a runner/g)).toHaveLength(2);
    await run(['run'], { ...scoped, platform: 'win32' });
    expect(platform.commands.at(-1)).toMatch(/^schtasks \/Change \/TN \S+ \/DISABLE$/);
    expect(await run(['register', SERVER], scoped)).toBe(false);
    expect(errors.pop()).toContain(`myco runner uninstall --server ${SERVER}`);
    const signIns = path.join(path.dirname(runnerRecordPath(SERVER, mycoHome)), 'logins');
    fs.mkdirSync(path.join(signIns, 'codex', 'login_own'), { recursive: true });
    expect(await run(['uninstall'], scoped)).toBe(true);
    expect(fs.existsSync(signIns)).toBe(false);
    expect(output.join('\n')).toContain('runner service stopped and removed. Cleared the local runner registration and its credential');
    expect(platform.loaded.size).toBe(0);
    expect(readRunnerRecord(SERVER, mycoHome)).toBeNull();
    expect(await run(['register', SERVER], scoped)).toBe(true);
    expect(readRunnerRecord(SERVER, mycoHome)?.runnerId).toBe('runner-two');
  });

  it('keeps a legacy service and refuses handover without stopping it', async () => {
    await enroll(); member();
    const target = { ...deps(), serverUrl: SERVER };
    const installed = installWorkerService(target, [], { runner: platform.runner });
    const before = fs.readFileSync(installed.unitFile, 'utf8');
    platform.commands.length = 0;
    expect(await run(['install', '--server', SERVER], deps())).toBe(false);
    expect(errors.join('\n')).toContain(LEGACY_WORKER_WORDS);
    expect(platform.commands.every((line) => line.startsWith('launchctl list'))).toBe(true);
    expect(fs.readFileSync(installed.unitFile, 'utf8')).toBe(before);
    expect(await worker(['install', '--server', SERVER], deps())).toBe(false);
    expect(await worker(['--server', SERVER], deps())).toBe(true);
    expect(output.at(-1)).toBe(`This legacy worker is retired. Remove it with myco worker uninstall --server ${SERVER} and register a runner with myco runner register ${SERVER}.`);
    expect(fs.readFileSync(installed.unitFile, 'utf8')).toBe(before);
    expect(await worker(['uninstall', '--server', SERVER], deps())).toBe(true);
    expect(await run(['install', '--server', SERVER], deps())).toBe(true);
  });

  it('refused runner authentication never tries the available member credential', async () => {
    await enroll(); member();
    expect(await run(['doctor', '--server', SERVER], { ...deps(), fetch: contact(true) })).toBe(false);
    expect(authorizations).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(output.join('\n')).toContain('no member credential is used');
    expect(output.join('\n')).not.toContain(TOKEN);
    expect(output.join('\n')).not.toContain(MEMBER_TOKEN);
  });

  it('global removal sweeps this home’s runners and retains another home’s runner', async () => {
    await enroll();
    await run(['install', '--server', SERVER], deps());
    const foreign = installWorkerService({ ...deps(), mycoHome: path.join(root, 'foreign'), serverUrl: SERVER, executor: 'runner' }, [], { runner: platform.runner });
    const swept = sweepWorkerServices(deps());
    expect(swept.removed).toHaveLength(1);
    expect(swept.kept).toEqual([{ unitFile: foreign.unitFile, reason: 'the runner belongs to another home' }]);
    expect(fs.existsSync(foreign.unitFile)).toBe(true);
  });

  it('retains the unit and reports refusal if stopping the service fails', async () => {
    await enroll();
    await run(['install', '--server', SERVER], deps('linux'));
    const spec = workerServiceSpec({ ...deps('linux'), serverUrl: SERVER, executor: 'runner' }, []);
    const file = path.join(home, '.config', 'systemd', 'user', `${spec.unit.unitName}.service`);
    const runner = (command: string, args: readonly string[]) => args.includes('disable') ? { status: 1 } : platform.runner(command, args);
    expect(await run(['uninstall', '--server', SERVER], { ...deps('linux'), runner })).toBe(false);
    expect(fs.existsSync(file)).toBe(true);
    expect(errors.join('\n')).toContain('could not be stopped');
    expect(output.join('\n')).not.toContain('stopped and removed');
  });

  it('reads only the selected home and refuses a membership in another home', async () => {
    await enroll();
    const foreign = path.join(root, 'member-home');
    writeDeploymentMembership({ serverUrl: SERVER, token: MEMBER_TOKEN, machineId: 'other', joinedAt: 1, updatedAt: 1 }, { mycoHome: foreign });
    expect(await run(['install', '--server', SERVER], { ...deps(), mycoHome: foreign })).toBe(false);
    expect(platform.commands).toEqual([]);
  });
});

it('legacy uninstall preserves a registered runner service when there is no legacy unit', async () => {
  await enroll();
  expect(await run(['install', '--server', SERVER], deps())).toBe(true);
  const unit = listWorkerUnits(home, 'darwin', true)[0]!;
  const registration = readRunnerRecord(SERVER, mycoHome);
  output.length = 0;
  expect(await worker(['uninstall', '--server', SERVER], deps())).toBe(true);
  expect(output).toEqual([`No legacy worker service is installed for ${SERVER}.`]);
  expect(fs.existsSync(unit.unitFile)).toBe(true);
  expect(platform.running.has(unit.spec.unit.label)).toBe(true);
  expect(readRunnerRecord(SERVER, mycoHome)).toEqual(registration);
});
