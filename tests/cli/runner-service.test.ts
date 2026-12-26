import { operatorState } from '@myco/runtime/operator-state.js';
import { setUpdatePreferences } from '@myco/member/automatic-update-state.js';
import { globalFetchDouble } from '../helpers/global-fetch.js';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/runner.js';
import { run as updateMachine } from '@myco/cli/update.js';
import { run as worker } from '@myco/cli/worker.js';
import { legacyExecutors, legacyWorkerInventory, preflightRunnerService, runnerServiceContact, LEGACY_WORKER_WORDS } from '@myco/cli/runner-service.js';
import { publishRunnerRecord, readRunnerRecord, recordRunnerContact, runnerRecordPath, withRunnerLock, RUNNER_RECORD_VERSION } from '@myco/runner/runner-registry.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { deploymentKeyFor } from '@myco/member/registry.js';
import { sweepWorkerServices } from '@myco/cli/worker-service.js';
import { installWorkerService, listWorkerUnits, workerServiceSpec } from '@myco/runner/service.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { runRunnerUpdateHelper } from '@myco/runner/update-helper.js';
import { installService, serviceOutput, servicePaths } from '@myco/server/service.js';
import { readWindowsAction } from '@myco/runtime/windows-task.js';
import { runnerUpdater } from '@myco/cli/runner-update.js';
import { acquireInstallationLease, publishAdoptedMarker } from '@myco/install/adoption.js';
import { writeInstallMarker, versionBinaryPath } from '@myco/install/managed-binary.js';
import { holdWorkerInstance, workerLockPath, workerHolder } from '@myco/runner/instance.js';
import { readRunnerUpdateState, runnerUpdateStatePath, withRunnerUpdateState } from '@myco/runner/update.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { FEATURES_HEADER, PROTOCOL_HEADER } from '@goondocks/myco-shared/member-protocol';
import { STUB_PROFILE, stubProfileHarness } from '../helpers/stub-profile-harness.js';
import { EXECUTION_PROFILE_FEATURE } from '@goondocks/myco-shared/execution-profile';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { presenceOf } from '@myco/utils/process-presence.js';
import { allocateRunDirectory, beginRunProcess } from '@myco/runner/run-directory.js';
import { runnerRunRoot } from '@myco/runner/runner-registry.js';
import { spawn } from 'node:child_process';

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
  it('refuses retired explicit agents before contacting the Deployment', async () => {
    await enroll();
    expect(await run(['run', '--harness', 'cursor', '--harness=grok-build', '--harness', 'codex'], deps('linux'))).toBe(false);
    expect(errors).toEqual([expect.stringContaining('Cursor was removed from runners because its terminal program was replaced.')]);
    expect(errors[0]).toContain('Grok Build was removed from runners because Myco cannot restrict all of its tools to the run’s permissions.');
    expect(errors[0]).toContain('Choose a supported --harness or omit --harness to use any supported agent.');
    expect(authorizations).toEqual([]);
  });

  it('records lease contact during a run that spans the stalled threshold, and starts a server update it hears of there', async () => {
    await enroll();
    const before = { ...process.env };
    const release = path.join(root, 'release-run');
    bindOperator(Date.now());
    const kicks: string[] = [];
    let now = Date.now(), renewals = 0;
    const scoped = { ...deps('linux'), now: () => now, version: '0.0.0-dev+fixture.b1', ownDeploymentUrls: async () => [] };
    try {
      stubProfileHarness({ holdUntil: release });
      const fetch_ = (async (input: RequestInfo | URL) => {
        const route = new URL(String(input)).pathname;
        if (route === '/runners/contact') return Response.json({ persisted: true, runner: { id: 'runner-one', deploymentId: 'dep-one', name: 'mini' } },
          { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
        if (route === '/worker/claim') return Response.json({ persisted: true, claimed: true, heartbeatMs: 20, leaseMs: 90_000,
          run: { id: 'long-run', projectId: 'proj_1', task: 'title-summary', harness: 'claude-code', profile: STUB_PROFILE,
            instruction: 'do it', instructions: null, runToken: MYCO_TOKENS.run.format('r'.repeat(43)), credentialEnv: {}, timeoutSeconds: 600 } });
        if (route === '/worker/lease') {
          now += 4_000;
          if (++renewals === 40) fs.writeFileSync(release, '');
          return Response.json({ persisted: true, held: true, leaseMs: 90_000, ...(renewals < 20 ? {} : { serverUpdatePending: true }) });
        }
        return Response.json({ persisted: true, ended: true });
      }) as typeof fetch;
      expect(await run(['run', '--once', '--harness', 'claude-code'], { ...scoped, fetch: fetch_,
        spawnOperator: (_command, args) => { kicks.push(args.at(-3)!); return { started: true, pid: process.pid }; } })).toBe(true);
      expect(kicks).toEqual(['hint']);
      expect(renewals).toBeGreaterThanOrEqual(40);
      expect(now - readRunnerRecord(SERVER, mycoHome)!.lastContactAt!).toBeLessThan(10_000);
    } finally {
      fs.writeFileSync(release, '');
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
    }
  });

  for (const { name, ends = false, handBack } of [
    { name: 'stops the job for an update asked for on its page, ends its process, then gives it back', handBack: () => Response.json({ persisted: true, handedBack: 1 }) },
    { name: 'stops the job for that update where the server is not there to take it back', handBack: () => new Response(null, { status: 503 }) },
    { name: 'reports a job whose turn had ended before it heard of that update, and gives nothing back', ends: true, handBack: () => Response.json({ persisted: true, handedBack: 0 }) },
  ]) it(name, async () => {
    await enroll();
    const before = { ...process.env };
    const release = path.join(root, 'release-run'), pidFile = path.join(root, 'agent-pid');
    const scoped = { ...deps('linux'), version: '2.0.0-alpha.1', ownDeploymentUrls: async () => [] };
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.1\n');
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const sent: string[] = [];
    let asks = 0;
    try {
      stubProfileHarness({ [ends ? 'staysUntil' : 'holdUntil']: release, pidFile });
      const fetch_ = (async (input: RequestInfo | URL) => {
        const route = new URL(String(input)).pathname;
        if (route === '/runners/contact') return Response.json({ persisted: true, runner: { id: 'runner-one', deploymentId: 'dep-one', name: 'renamed' } },
          { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
        if (route === '/worker/claim') return Response.json({ persisted: true, claimed: true, heartbeatMs: 20, leaseMs: 90_000,
          run: { id: 'held-run', projectId: 'proj_1', task: 'title-summary', harness: 'claude-code', profile: STUB_PROFILE,
            instruction: 'do it', instructions: null, runToken: MYCO_TOKENS.run.format('r'.repeat(43)), credentialEnv: {}, timeoutSeconds: 600 } });
        if (route === '/worker/lease') {
          // The agent goes once a renewal follows the one that asked.
          if (asks > 0) fs.writeFileSync(release, '');
          if (ends ? output.join('\n').includes('run held-run ended end_turn') : fs.existsSync(pidFile)) asks++;
          return Response.json({ persisted: true, held: true, leaseMs: 90_000, ...(asks > 0 ? { updateRequest: { id: 'asked', requestedAt: 1, clearBlock: true } } : {}) });
        }
        sent.push(route);
        if (route === '/worker/end') return Response.json({ persisted: true, ended: true });
        expect(presenceOf(Number(fs.readFileSync(pidFile, 'utf8')))).toBe('absent');
        return handBack();
      }) as typeof fetch;
      expect(await run(['run', '--once', '--harness', 'claude-code'], { ...scoped, fetch: fetch_, update: { targetTriple: () => 'linux-arm64' as const, fetch: globalFetchDouble(async () => NEWER('linux-arm64')) } })).toBe(true);
      expect([...new Set(sent)]).toEqual([ends ? '/worker/end' : '/worker/hand-back']);
      expect(output.join('\n').includes('so this machine can update; it starts again by itself')).toBe(name.endsWith('gives it back'));
      expect(output.join('\n').includes('starts it again after its lease ends')).toBe(name.endsWith('take it back'));
      expect(readRunnerUpdateState(mycoHome).requests?.[SERVER]?.id).toBe('asked');
      // The name given on the dashboard is the one a later `register --replace` asks for.
      expect(readRunnerRecord(SERVER, mycoHome)?.name).toBe('renamed');
    } finally {
      fs.writeFileSync(release, '');
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
    }
  });

  for (const os_ of ['darwin', 'linux'] as const) it(`install restarts a stalled service and preserves a runner within its lease on ${os_}`, async () => {
    await enroll();
    const scoped = deps(os_);
    installRunner(scoped, 'fixture');
    await recordRunnerContact(SERVER, { runnerId: 'runner-one', deploymentId: 'dep-one' }, 1, mycoHome);
    platform.commands.length = 0;
    expect(await run(['install', '--server', SERVER], { ...scoped, now: () => 90_001 })).toBe(true);
    expect(platform.commands.some(line => line.includes(' unload ') || line.includes(' disable '))).toBe(false);
    platform.commands.length = 0;
    expect(await run(['install', '--server', SERVER], { ...scoped, now: () => 180_001 })).toBe(true);
    const stop = platform.commands.findIndex(line => line.includes(' unload ') || line.includes(' disable '));
    const start = platform.commands.findIndex((line, i) => i > stop && (line.includes(' load ') || line.includes(' restart ')));
    expect(stop).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(stop);
    expect(platform.running.size).toBe(1);
  });

  it('reports stale contact, a live release download and fresh service contact', async () => {
    await enroll();
    const scoped = deps('linux');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.1\n');
    await recordRunnerContact(SERVER, { runnerId: 'runner-one', deploymentId: 'dep-one' }, 1, mycoHome);
    const status = { ...scoped, now: () => 180_000, version: '2.0.0-alpha.1' };
    expect(await run(['status', '--server', SERVER], status)).toBe(true);
    expect(output.join('\n')).toContain(`stalled since ${new Date(1).toISOString()}; restart it with myco runner install --server ${SERVER}`);
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    let started: () => void = () => {}, finish: () => void = () => {};
    const downloading = new Promise<void>(resolve => { started = resolve; });
    const completed = new Promise<void>(resolve => { finish = resolve; });
    const updater = runnerUpdater(SERVER, { ...status, update: {
      targetTriple: () => 'linux-arm64',
      fetch: globalFetchDouble(async () => Response.json([{ tag_name: 'myco/v2.0.0-alpha.2', prerelease: true, assets: [
        { name: 'myco-linux-arm64', browser_download_url: 'https://fixture.invalid/binary' },
        { name: 'SHA256SUMS', browser_download_url: 'https://fixture.invalid/sums' },
      ] }])),
      stage: async ({ home, platform, refs }) => {
        started(); await completed;
        const file = versionBinaryPath(home, platform, refs.targetVersion);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '#!/bin/sh\necho 2.0.0-alpha.2\n', { mode: 0o755 });
        return { versionDir: path.dirname(file), version: refs.targetVersion };
      },
    } }, () => {});
    const pending = updater.idle('caller');
    try {
      await downloading;
      output.length = 0;
      expect(await run(['status', '--server', SERVER], status)).toBe(true);
      expect(output.join('\n')).toContain('runner service: updating (Downloading and verifying the release)');
      expect(output.join('\n')).not.toContain('stalled since');
    } finally { finish(); await pending; }
    output.length = 0;
    expect(await run(['status', '--server', SERVER], status)).toBe(true);
    expect(output.join('\n')).toContain('runner service: stalled since');
    output.length = 0;
    await recordRunnerContact(SERVER, { runnerId: 'runner-one', deploymentId: 'dep-one' }, 180_000, mycoHome);
    expect(await run(['status', '--server', SERVER], status)).toBe(true);
    expect(output.join('\n')).toContain('runner service: running at login');
    expect(output.join('\n')).not.toContain('stalled since');
  });

  it('refuses an immediate update before stopping an older Windows guardian', async () => {
    await enroll();
    const scoped = deps('win32');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.1\n');
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    expect(await run(['update', '--now', '--server', SERVER], { ...scoped, binaryPath: path.join(root, 'new', 'myco'), update: { fetch: globalFetchDouble(async () => NEWER()) } })).toBe(false);
    expect(platform.starts).toHaveLength(1);
    expect(errors.join(' ')).toContain('service-run');
    expect(platform.running.size).toBe(1);
  });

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

  const alphaTwo = '2.0.0-alpha.2', alphaThree = '2.0.0-alpha.3', standing = `To see how it stands, run myco runner status --server ${SERVER}`;
  const updating = `This machine is already updating itself to Myco ${alphaThree}. Waiting for it to finish.`;
  const late = `It takes longer than this command waits, and goes on by itself. ${standing}`, taking = 'The runner on this machine takes the new release now.';
  const updated = `Myco: from ${alphaTwo} to ${alphaThree} (updated).`;
  for (const { meets, args = ['--now'], holder = 'myco runner update installation', elsewhere, phase, placed, ends, by, waits, settle, atOnce, saves, answers = false, says } of [
    { meets: 'its own update to the new release, and says it updated', ends: 'updated', placed: true, answers: true, says: [updating, updated] },
    { meets: 'its own update whose program is not the one on disk after it', ends: 'updated', says: [updating, `Myco ${alphaThree} was installed, but this machine has ${alphaTwo} now. Next: myco runner status --server ${SERVER}`] },
    { meets: 'its own update on trial, and says why that went back', phase: 'probation', ends: 'rolled_back',
      says: [`Myco ${alphaThree} is installed, and Myco is checking that the runner works with it. Waiting for it to finish.`,
        `The update to Myco ${alphaThree} did not go through: the runner stopped. This machine runs Myco ${alphaTwo}. Next: myco runner status --server ${SERVER}`] },
    { meets: 'its own update that takes longer, and names the command to look with', waits: 1, says: [updating, late] },
    { meets: 'its own trial that takes longer, and says what a failed check does', phase: 'probation', placed: true, waits: 1, answers: true,
      says: [`Myco ${alphaThree} is installed and still being checked. If the check fails, this runner goes back to Myco ${alphaTwo}. ${standing}`] },
    { meets: 'its own trial of another version than the one asked for', args: ['--now', '--target-version', '2.0.0-alpha.4'], phase: 'probation', placed: true, waits: 1,
      says: [`Myco ${alphaThree} is installed and still being checked. If the check fails, this runner goes back to Myco ${alphaTwo}. ${standing}`] },
    { meets: 'its own trial from a channel the machine has left', args: ['--now', '--channel', 'stable'], saves: 'stable', phase: 'probation', placed: true, waits: 1,
      says: [`Myco ${alphaThree} is installed and still being checked. If the check fails, this runner goes back to Myco ${alphaTwo}. ${standing}`] },
    { meets: 'something it cannot name, and waits for nothing', holder: 'fixture setup',
      says: ['Nothing to install: another Myco setup or update is running on this machine. The runner was not stopped.'] },
    { meets: 'the update of another Myco home, which is not its own', elsewhere: true, waits: 1,
      says: ['Nothing to install: another Myco setup or update is running on this machine. The runner was not stopped.'] },
    { meets: 'the runner taking a release its server got in the same run, and says it updated', args: [], holder: '', settle: true, ends: 'updated', placed: true, answers: true, says: [taking, updated] },
    { meets: 'a runner that took the release before the wait for it began', args: [], holder: '', settle: true, atOnce: true, ends: 'updated', placed: true, answers: true, says: [taking, updated] },
    { meets: 'the result of another runner while its own request waits', args: [], holder: '', settle: true, ends: 'updated', by: 'https://other.invalid', placed: true, waits: 1500, says: [taking, late] },
    { meets: 'a runner that found nothing for the version asked for', args: ['--target-version', alphaThree], holder: '', settle: true, ends: 'no_update',
      says: [taking, `Myco ${alphaThree} was not installed. This machine runs Myco ${alphaTwo}. Next: myco runner status --server ${SERVER}`] },
  ] as { meets: string; args?: string[]; holder?: string; elsewhere?: true; phase?: string; placed?: true; ends?: 'updated' | 'rolled_back' | 'no_update'; by?: string; waits?: number; settle?: true; atOnce?: true; saves?: 'stable'; answers?: boolean; says: string[] }[]) it(`update meets ${meets}`, async () => {
    await enroll();
    const scoped = deps('linux');
    const program = (version: string) => fs.writeFileSync(scoped.binaryPath, `#!/bin/sh\necho ${version}\n`);
    installRunner(scoped, `#!/bin/sh\necho ${alphaTwo}\n`);
    if (phase && placed) program(alphaThree);
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const running = LifecycleLock.acquire(workerLockPath(scoped.lockDir, SERVER), { command: 'fixture runner' });
    const lease = holder === '' || phase ? undefined : acquireInstallationLease(elsewhere ? path.join(root, 'elsewhere') : mycoHome, { command: holder });
    const download = elsewhere ? undefined : LifecycleLock.acquire(path.join(mycoHome, 'runner', '.update-operation.lock'), { command: 'fixture download' });
    withRunnerUpdateState(mycoHome, state => {
      state.attempts = { [alphaThree]: { id: 'try', failures: 0, nextRetryAt: 0 } };
      if (phase) state.transaction = { id: 'tx', attemptId: 'try', serverUrl: SERVER, fromVersion: alphaTwo, toVersion: alphaThree, home: mycoHome, binaryPath: scoped.binaryPath, serviceSpec: { binaryPath: scoped.binaryPath },
        installMarker: { channel: 'alpha', source: 'curl', bin: scoped.binaryPath }, ownerPid: 1, startedAt: 1, phase } as never;
      else if (!elsewhere) state.download = { id: 'one', pid: process.pid, since: 1, release: alphaThree };
    });
    if (saves) setUpdatePreferences(mycoHome, { channel: saves });
    const end = () => {
      if (ends === undefined) return;
      if (placed) program(alphaThree);
      withRunnerUpdateState(mycoHome, state => {
        const requestId = by === undefined ? state.requests?.[SERVER]?.id : 'theirs';
        if (by === undefined) delete state.requests;
        delete state.transaction; delete state.download;
        state.lastResults = { [by ?? SERVER]: { fromVersion: alphaTwo, toVersion: ends === 'no_update' ? alphaTwo : alphaThree, result: ends, at: 2, attemptId: by === undefined ? 'try' : 'other',
          ...(requestId === undefined ? {} : { requestId }), ...(ends === 'rolled_back' ? { reason: 'the runner stopped' } : {}) } };
      });
      if (lease?.acquired) lease.release();
    };
    const settled = atOnce ? undefined : setTimeout(end, 700);
    platform.commands.length = 0;
    try {
      expect(await run(['update', '--server', SERVER, ...args], { ...scoped, ownDeploymentUrls: async () => [SERVER], ...(waits === undefined ? {} : { ownUpdateWaitMs: waits }), ...(settle ? { settle } : {}),
        ...(atOnce ? { stdout: (line: string) => { output.push(line); if (line === taking) end(); } } : {}),
        update: { fetch: globalFetchDouble(async () => NEWER()) } })).toBe(answers);
      expect([...output, ...errors].filter(line => line !== 'Checking whether a newer release exists.').slice(-says.length)).toEqual(says);
      expect(platform.commands.filter(line => /stop|disable|restart/.test(line))).toEqual([]);
    } finally { clearTimeout(settled); if (lease?.acquired) lease.release(); for (const lock of [running, download]) if (lock?.acquired) lock.lock.release(); }
  });

  it('never waits on Windows for an update that has to replace the program the command runs from', async () => {
    await enroll();
    const scoped = { ...deps('win32'), ownDeploymentUrls: async () => [SERVER], update: { fetch: globalFetchDouble(async () => NEWER()) } };
    installRunner(scoped, `#!/bin/sh\n[ "$1" = service-run ] && echo service-run || echo ${alphaTwo}\n`);
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const running = LifecycleLock.acquire(workerLockPath(scoped.lockDir, SERVER), { command: 'fixture runner' });
    try {
      expect(await run(['update', '--server', SERVER], { ...scoped, settle: true })).toBe(true);
      expect(output.at(-1)).toStartWith('Update queued. The runner checks between jobs.');
      expect(readRunnerUpdateState(mycoHome).requests?.[SERVER]).toBeDefined();
      withRunnerUpdateState(mycoHome, state => { state.attempts = { [alphaThree]: { id: 'try', failures: 0, nextRetryAt: 0 } }; state.download = { id: 'one', pid: process.pid, since: 1, release: alphaThree }; });
      const download = LifecycleLock.acquire(path.join(mycoHome, 'runner', '.update-operation.lock'), { command: 'fixture download' });
      const lease = acquireInstallationLease(mycoHome, { command: 'myco runner update installation' });
      try { expect(await run(['update', '--now', '--server', SERVER], scoped)).toBe(false); }
      finally { if (lease.acquired) lease.release(); if (download.acquired) download.lock.release(); }
      expect([errors, output.at(-1)]).toEqual([[], `This machine is already updating itself to Myco ${alphaThree}. Windows can replace Myco only once this command has ended, so it doesn't wait for it. ${standing}`]);
    } finally { if (running.acquired) running.lock.release(); }
  });

  it('says an update was put off, and ends as not done, where only an earlier one has a result', async () => {
    await enroll();
    const scoped = deps('linux');
    installRunner(scoped, `#!/bin/sh\necho ${alphaTwo}\n`);
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    withRunnerUpdateState(mycoHome, state => {
      state.lastResults = { [SERVER]: { fromVersion: '2.0.0-alpha.1', toVersion: alphaTwo, result: 'updated', at: 1, requestId: 'earlier' } };
      Object.assign(state, { cleanup: { failedVersion: alphaThree, currentVersion: alphaTwo, platform: 'linux' }, nextCleanupAt: 60_000 });
    });
    expect(await run(['update', '--server', SERVER], { ...scoped, ownDeploymentUrls: async () => [SERVER], update: { fetch: globalFetchDouble(async () => NEWER()) } })).toBe(false);
    expect(output.slice(-2)).toEqual([`Myco: from ${alphaTwo} to ${alphaTwo} on channel alpha (runner update result).`, 'Update check deferred; check runner status for the next check.']);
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

  for (const os_ of ['darwin', 'linux', 'win32'] as const) it(`names the running job a plain update waits for, and with --now stops it, gives it back and updates on ${os_}`, async () => {
    await enroll();
    const scoped = { ...deps(os_), now: () => Date.now() };
    installRunner(scoped, '#!/bin/sh\nif [ "$1" = service-run ]; then echo service-run; else echo 2.0.0-alpha.1; fi\n');
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const held = LifecycleLock.acquire(workerLockPath(scoped.lockDir, SERVER), { command: 'fixture runner' });
    if (!held.acquired) throw new Error('fixture lock unavailable');
    const job = allocateRunDirectory(runnerRunRoot(SERVER, mycoHome), { purpose: 'attempt', runId: 'held-run', projectId: 'proj_1', serverUrl: SERVER, task: 'title-summary' });
    const agent = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
    beginRunProcess(job)!.started(agent.pid!);
    const gone = 2 ** 22 + 1, rewrite = (directory: string, fields: object): void => {
      const manifest = path.join(directory, '.myco-run.json');
      fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), ...fields }));
    };
    // What a runner recorded before a restart of the machine, under a number another process has now.
    const earlier = allocateRunDirectory(runnerRunRoot(SERVER, mycoHome), { purpose: 'attempt', runId: 'earlier-run', projectId: 'proj_1', serverUrl: SERVER });
    rewrite(earlier, { pid: gone - 1, processGroups: [process.pid] });
    const events: string[] = [];
    const print = spyOn(console, 'log').mockImplementation((line: unknown) => output.push(String(line)));
    const runner = (command: string, args: readonly string[]) => {
      if ((command === 'launchctl' && args[0] === 'unload') || (command === 'systemctl' && args.includes('disable')) || (command === 'schtasks' && args[0] === '/End')) {
        events.push('stop');
        // The service manager ended the runner before it could end its agent.
        rewrite(job, { pid: gone });
        held.lock.release();
      }
      return platform.runner(command, args);
    };
    const handBack = (async (input: RequestInfo | URL) => {
      expect(new URL(String(input)).pathname).toBe('/worker/hand-back');
      expect(presenceOf(agent.pid!)).toBe('absent');
      events.push('hand back');
      return os_ === 'darwin' ? Response.json({ error: 'unauthorized' }, { status: 401 }) : Response.json({ persisted: true, handedBack: 1 });
    }) as typeof fetch;
    const releases = globalFetchDouble(async () => {
      if (!events.includes('stop')) return NEWER();
      if (!events.includes('check')) expect(workerHolder(scoped.lockDir, SERVER)?.pid).toBe(process.pid);
      events.push('check'); return Response.json([]);
    });
    const update = (...args: string[]) => updateMachine(args, { home: mycoHome, currentVersion: '2.0.0-alpha.1', runnerRecords: () => [readRunnerRecord(SERVER, mycoHome)!],
      runnerServiceInstalled: () => true, isMemberHome: () => false,
      runRunner: (args, cliDeps) => run(args, { ...scoped, ...cliDeps, runner, fetch: handBack, version: '2.0.0-alpha.1', update: { fetch: releases }, ownDeploymentUrls: async () => [SERVER] }) });
    try {
      await update();
      expect(output.join('\n')).toMatch(/The runner updates when its running job has finished: titling and summarizing sessions, since \d{2}:\d{2} \(just now\)\. To stop that job and update at once, run myco update --now\. The job then starts again by itself\./);
      expect({ events, agent: presenceOf(agent.pid!) }).toEqual({ events: [], agent: 'present' });
      output.length = 0;
      await update('--now');
      expect(events.slice(0, 3)).toEqual(['stop', 'hand back', 'check']);
      expect(events.filter(event => event === 'hand back')).toHaveLength(1);
      expect(output.join('\n')).toMatch(/Stopping the running job: titling and summarizing sessions, since \d{2}:\d{2} \(just now\)\. It starts again by itself after the update\./);
      expect(output.join('\n').includes('The server did not take the job back at once.')).toBe(os_ === 'darwin');
      expect(platform.running.size).toBe(1);
      expect(readRunnerUpdateState(mycoHome).requests?.[SERVER]).toBeUndefined();
      expect(workerHolder(scoped.lockDir, SERVER)).toBeNull();
      // With the newest release installed there is nothing to stop a job for.
      output.length = 0;
      await update('--now');
      expect(output.join('\n')).toContain('(already current)');
      expect(output.join('\n')).not.toContain('Stopping');
    } finally { print.mockRestore(); held.lock.release(); if (presenceOf(agent.pid!) === 'present') agent.kill('SIGKILL'); }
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

  it('says in its status that it is newer than its server', async () => {
    await enroll();
    const fetch = (async () => Response.json({ ...await (await contact()('https://fixture.invalid/runners/contact')).json() as object, schemaVersion: SERVER_SCHEMA_VERSION - 1, target: 'cloudflare' })) as unknown as typeof globalThis.fetch;
    expect(await run(['status', '--server', SERVER], { ...deps('linux'), fetch })).toBe(false);
    expect(errors.join('\n')).toContain('Newer than its server, so it takes no work. Run myco server update --target cloudflare on the machine that manages it.');
  });

  it('claims with an equal Deployment schema after publishing local-artifact support for its custom lock', async () => {
    await enroll();
    const scoped = deps('linux');
    let claims = 0;
    const stopping = new AbortController();
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/runners/contact') {
        return Response.json({ persisted: true, schemaVersion: SERVER_SCHEMA_VERSION, runner: { id: 'runner-one', deploymentId: 'dep-one', name: 'mini', state: 'enabled' },
          credential: { id: 'credential-one', expiresAt: 9999999, refreshAfter: 8888888 } }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
      }
      expect(new URL(request.url).pathname).toBe('/worker/claim');
      claims++;
      const holder = workerHolder(scoped.lockDir, SERVER);
      expect(holder?.pid).toBe(process.pid);
      expect(readRunnerUpdateState(mycoHome).runtimeCapabilities?.[SERVER]).toEqual({ pid: holder!.pid, lockStartedAt: holder!.startedAt, localArtifacts: true });
      stopping.abort();
      return Response.json({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 1 }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
    }) as typeof globalThis.fetch;
    expect(await run(['run', '--server', SERVER, '--once'], { ...scoped, fetch, signal: stopping.signal,
      ownDeploymentUrls: async () => [], version: '0.0.0-dev+fixture.b1',
    })).toBe(true);
    expect(claims).toBe(1);
    expect(workerHolder(scoped.lockDir, SERVER)).toBeNull();
  });

  for (const supported of [undefined, false, true]) it(`source adoption ${supported ? 'queues for a capable' : supported === false ? 'refuses a stale capability from a' : 'refuses an older'} busy runner`, async () => {
    await enroll();
    const scoped = deps('linux');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0-alpha.2\n');
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: scoped.binaryPath });
    const candidate = path.join(root, 'candidate');
    fs.writeFileSync(candidate, 'source candidate');
    const held = LifecycleLock.acquire(workerLockPath(scoped.lockDir, SERVER), { command: 'fixture runner' });
    if (!held.acquired) throw new Error('fixture runner lock unavailable');
    const alias = Array.from({ length: 256 }, (_, i) => `https://alias-${i}.example`).find(url => workerLockPath(scoped.lockDir, url) < workerLockPath(scoped.lockDir, SERVER));
    if (!alias) throw new Error('fixture preceding alias unavailable');
    const aliasHeld = LifecycleLock.acquire(workerLockPath(scoped.lockDir, alias), { command: 'fixture alias' });
    if (!aliasHeld.acquired) throw new Error('fixture alias lock unavailable');
    aliasHeld.lock.update({ startedAt: 1 });
    try {
      if (supported !== undefined) {
        const holder = workerHolder(scoped.lockDir, SERVER);
        if (!holder) throw new Error('fixture runner holder unavailable');
        runnerUpdater(SERVER, scoped, line => output.push(line)).recordRuntimeCapability({ ...holder, startedAt: holder.startedAt + (supported ? 0 : 1) });
      }
      expect(await run(['update', '--server', SERVER], { ...scoped,
        ownDeploymentUrls: async () => [SERVER, alias],
        sourceArtifact: { binaryPath: candidate, version: '0.0.0-dev+fixture.b2', checkout: root, commit: 'a'.repeat(40) },
        update: { probe: () => ({ runs: true }) },
      })).toBe(supported === true);
      const queued = readRunnerUpdateState(mycoHome).requests?.[SERVER];
      if (supported) expect(output.join('\n')).toContain(' to 0.0.0-dev+fixture.b2 on channel alpha (queued;');
      else {
        expect(queued).toBeUndefined();
        expect(output.join('\n')).toContain('stop it through its normal controls, then retry');
      }
    } finally { aliasHeld.lock.release(); held.lock.release(); }
  });

  for (const source of [true, false]) it(source ? 'announces queued source replacement while the installed runner is busy' : 'queues nothing behind a busy runner that already has the newest release, queues whatever is unsure, and names no member step', async () => {
    await enroll();
    await member();
    const scoped = deps('linux');
    const version = source ? '0.0.0-dev+fixture.b1' : '2.0.0-alpha.2';
    installRunner(scoped, `#!/bin/sh\necho ${version}\n`);
    publishAdoptedMarker(mycoHome, scoped.binaryPath, version,
      source ? { kind: 'checkout', checkout: root, commit: 'a'.repeat(40) } : { kind: 'release' });
    const before = fs.readFileSync(scoped.binaryPath);
    const held = LifecycleLock.acquire(workerLockPath(scoped.lockDir, SERVER), { command: 'fixture busy runner' });
    if (!held.acquired) throw new Error('fixture runner lock unavailable');
    const print = spyOn(console, 'log').mockImplementation((line: unknown) => output.push(String(line)));
    let answer = (): Response => Response.json([]);
    const update = (...args: string[]) => updateMachine(args, { home: mycoHome, currentVersion: version,
      runnerRecords: () => [readRunnerRecord(SERVER, mycoHome)!], runnerServiceInstalled: () => true, isMemberHome: () => source,
      runRunner: (args, cliDeps) => run(args, { ...scoped, ...cliDeps, update: { fetch: globalFetchDouble(async () => answer()) }, ownDeploymentUrls: async () => [SERVER] }),
      refreshMember: async () => { throw new Error('pending runner update refreshed member setup'); },
    });
    const queued = () => readRunnerUpdateState(mycoHome).requests?.[SERVER];
    try {
      await update();
      expect(fs.readFileSync(scoped.binaryPath)).toEqual(before);
      if (!source) {
        expect(output.join('\n')).toMatch(/from 2\.0\.0-alpha\.2 to 2\.0\.0-alpha\.2 on channel \S+ \(already current\)/);
        expect(output.at(-1)).toBe('Agents refreshed: no (this home is not a member machine).');
        expect(queued()).toBeUndefined();
        // Installed and still on trial, it may yet be rolled back: that is said, and nothing waits to put it back.
        const trial = (toVersion: string, phase: string) => withRunnerUpdateState(mycoHome, state => { state.transaction = { id: 'tx', serverUrl: SERVER, fromVersion: '2.0.0-alpha.0', toVersion, home: mycoHome,
          binaryPath: scoped.binaryPath, serviceSpec: { binaryPath: scoped.binaryPath }, installMarker: { channel: 'alpha', source: 'curl', bin: scoped.binaryPath }, ownerPid: 1, startedAt: 1, phase } as never; });
        output.length = 0; trial(version, 'probation'); await update();
        await update('--target-version', version);
        expect(output.join('\n')).not.toContain('already current');
        expect(output.filter(line => line.includes('2.0.0-alpha.2 is installed and still being checked. If the check fails, this runner goes back to 2.0.0-alpha.0.'))).toHaveLength(2);
        expect(queued()).toBeUndefined();
        const unanswered = () => { throw new Error('offline'); };
        // A request that already waits is replaced, never left to install what the person has since turned down.
        answer = NEWER; await update('--channel', 'alpha'); expect(queued()).toMatchObject({ channel: 'alpha' });
        answer = () => Response.json([]); await update(); expect(queued()?.manual).toBe(true); expect(queued()?.channel).toBeUndefined();
        // Newer than its server: said, with the step and the way on, and left alone until the person says so.
        withRunnerUpdateState(mycoHome, state => { state.servers = { [SERVER]: { release: version, schema: 1, target: 'local' } }; });
        answer = NEWER;
        for (const args of [['--channel', 'alpha'], ['--channel', 'alpha', '--target-version', '2.0.0-alpha.3'], ['--target-version', '2.0.0-alpha.3'], ['--target-version', '2.0.0-alpha.1']]) {
          output.length = 0;
          withRunnerUpdateState(mycoHome, state => { delete state.requests; });
          await update(...args);
          expect(queued()).toBeUndefined();
          expect(output.join('\n')).toContain(args[0] === '--channel' ? 'Update the server first: run myco server update --target local on the machine that updates it.'
            : args[1] === '2.0.0-alpha.1' ? 'Nothing to install: 2.0.0-alpha.1 is older than 2.0.0-alpha.2, which is installed.' : 'Nothing to install: there is no release 2.0.0-alpha.3 for this machine on the stable channel.');
          expect(process.exitCode).toBe(1);
          process.exitCode = 0;
        }
        // One read of the releases answers a check: what it found is said though GitHub answers nothing after it.
        output.length = 0; answer = () => { answer = unanswered; return NEWER(); };
        await update('--check', '--channel', 'alpha');
        answer = NEWER;
        expect(output.join('\n')).toContain(`${SERVER} runs ${version}, so this machine can't take Myco 2.0.0-alpha.3 yet.`);
        expect(output.join('\n')).not.toContain('no newer release');
        await update('--channel', 'alpha', '--ahead-of-server'); expect(queued()?.aheadOfServer).toBe(true);
        withRunnerUpdateState(mycoHome, state => { delete state.servers; });
        for (const [reply, args, spoil] of [
          [() => Response.json([]), [], () => trial('2.0.0-alpha.1', 'waiting')],
          [unanswered, [], () => {}],
          [NEWER, ['--channel', 'alpha', '--target-version', '2.0.0-alpha.3'], () => fs.writeFileSync(runnerUpdateStatePath(mycoHome), '{')],
          [() => Response.json([]), [], () => expect(readRunnerUpdateState(mycoHome).metadataFailure).toBeDefined()],
          [NEWER, ['--channel', 'alpha'], () => fs.writeFileSync(scoped.binaryPath, '#!/bin/sh\nexit 1\n')],
        ] as const) {
          withRunnerUpdateState(mycoHome, state => { delete state.requests; delete state.transaction; });
          spoil(); answer = reply; await update(...args); expect(queued()?.manual).toBe(true);
        }
        return;
      }
      expect(output).toContain('Source build replacement with the selected channel release is queued; the binary stays unchanged until the runner is idle.');
      expect(output.join('\n')).toContain('Myco: from 0.0.0-dev+fixture.b1 to the newest release on channel');
      expect(queued()?.manual).toBe(true);
    } finally { print.mockRestore(); held.lock.release(); }
  });

  it('preflights in exactly the installed service PATH before starting it and preserves enrollment across a failed install', async () => {
    await enroll();
    const before = readRunnerRecord(SERVER, mycoHome);
    const target = { ...deps(), serverUrl: SERVER, executor: 'runner' as const };
    let previews = 0;
    const detect = (env?: NodeJS.ProcessEnv) => {
      previews++;
      expect(env?.PATH).toBe(workerServiceSpec(target, target.harnessDirs()).pathEnv);
      expect(env?.HOME).toBe(home);
      expect(env?.MYCO_HOME).toBe(mycoHome);
      expect(platform.running.size).toBe(0);
      return [{ id: 'claude-code', installed: true, authenticated: true }];
    };
    const refusing = (command: string, args: readonly string[]) => args[0] === 'load' ? { status: 1 } : platform.runner(command, args);
    expect(await run(['install', '--server', SERVER], { ...deps(), detect, runner: refusing })).toBe(false);
    expect(readRunnerRecord(SERVER, mycoHome)).toEqual(before);
    expect(await run(['install', '--server', SERVER], { ...deps(), detect })).toBe(true);
    expect(previews).toBe(2);
    expect(readRunnerRecord(SERVER, mycoHome)?.lastOffer).toBeUndefined();
    expect(output.join('\n')).toContain('preview in the service PATH');
    expect(readRunnerRecord(SERVER, mycoHome)).toEqual(before);
  });

  it('preflight resolves the service PATH rather than the calling shell and reports the shared Codex verdict', async () => {
    const install = path.join(home, '.local', 'bin');
    fs.mkdirSync(install, { recursive: true });
    fs.writeFileSync(path.join(install, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const target = { ...deps(), serverUrl: SERVER, executor: 'runner' as const };
    const preview = await preflightRunnerService(target, [], {
      detect: (env) => {
        expect(env?.PATH).toBe(workerServiceSpec(target, []).pathEnv);
        return [{ id: 'codex', installed: true, authenticated: false }];
      },
    });
    expect(preview?.codex).toEqual({ ok: true });
    const refused = await preflightRunnerService(target, [], { detect: () => [{ id: 'codex', installed: true, authenticated: true }], locate: () => {
      const installed = path.join(mycoHome, 'codex');
      fs.mkdirSync(mycoHome, { recursive: true });
      fs.writeFileSync(installed, 'fixture');
      return installed;
    } });
    expect(refused?.codex).toMatchObject({ ok: false, rule: 'contains-run' });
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

  it('reports an unavailable Codex preview and still installs with a malformed package manifest', async () => {
    await enroll();
    const installed = path.join(root, 'codex-install', 'bin', 'codex');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, 'synthetic executable');
    fs.writeFileSync(path.join(root, 'codex-install', 'package.json'), '{');
    expect(await run(['install', '--server', SERVER], { ...deps(), locate: () => installed })).toBe(true);
    expect(output.join('\n')).toContain('codex: preview unavailable (');
    expect(output.join('\n')).toContain('runner service installed and started');
    expect(errors).toEqual([]);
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

  it('retires a failed Windows task refresh without postponing release checks', async () => {
    const scoped = deps('win32');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0\n');
    withRunnerUpdateState(mycoHome, state => { state.taskRefresh = [SERVER]; state.nextCheckAt = 2000; });
    const updater = runnerUpdater(SERVER, { ...scoped, version: '2.0.0', runner: () => ({ status: null, error: new Error('scheduler offline') }) }, scoped.stdout, true);
    expect(await updater.idle()).toBe('continue');
    expect(readRunnerUpdateState(mycoHome)).toMatchObject({ taskRefresh: [], nextCheckAt: 2000 });
    expect(updater.statusPayload().lastResult?.reason).toContain('myco runner install');
  });

  it('preflights the inherited PATH that the Windows service command expands', async () => {
    const target = { ...deps(), platform: 'win32' as const, serverUrl: SERVER, executor: 'runner' as const };
    await preflightRunnerService(target, [], { detect: (env) => {
      expect(env?.PATH).toBe(workerServiceSpec(target, []).pathEnv.replace(/%PATH%/gi, () => process.env.PATH ?? ''));
      expect(env?.PATH).not.toContain('%PATH%');
      return [];
    } });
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

  it('returns structured legacy ownership and exact retirement arguments without service execution', async () => {
    const foreign = path.join(root, "other user's home");
    const url = 'https://legacy.example/?a=1&b=2';
    installWorkerService({ ...deps(), mycoHome: foreign, serverUrl: url }, [], { runner: platform.runner });
    platform.commands.length = 0;
    const unit = listWorkerUnits(home, 'darwin')[0]!;
    expect(await legacyExecutors(deps())).toEqual([{
      serverUrl: url, mycoHome: foreign, unitLabel: unit.spec.unit.label, unitFile: unit.unitFile, installed: true, servingPid: null,
      retire: { argv: ['myco', 'worker', 'uninstall', '--server', url], env: { MYCO_HOME: foreign } },
    }]);
    expect(platform.commands).toEqual([]);
  });

  it('includes foreground executors and resolves a native alias before reporting the serving process', async () => {
    member();
    const alias = 'https://native-alias.example';
    const scoped = { ...deps(), ownDeploymentUrls: async () => [SERVER, alias] };
    const held = LifecycleLock.acquire(workerLockPath(scoped.lockDir, alias), { command: 'myco worker' });
    if (!held.acquired) throw new Error('fixture lock unavailable');
    try {
      expect(await legacyExecutors(scoped)).toEqual([{
        serverUrl: SERVER, mycoHome, unitLabel: null, unitFile: null, installed: false, servingPid: process.pid, retire: null,
      }]);
      installWorkerService({ ...scoped, serverUrl: SERVER }, [], { runner: platform.runner });
      const installed = await legacyExecutors(scoped);
      expect(installed).toHaveLength(1);
      expect(installed[0]).toMatchObject({ serverUrl: SERVER, installed: true, servingPid: process.pid });
    } finally { held.lock.release(); }
  });

  it('keeps unreadable legacy ownership and unclassified foreground processes in the structured inventory', async () => {
    const installed = installWorkerService({ ...deps(), serverUrl: SERVER }, [], { runner: platform.runner });
    fs.writeFileSync(installed.unitFile, 'unreadable ownership');
    const held = LifecycleLock.acquire(workerLockPath(path.join(root, 'locks'), 'https://unrecorded.example'));
    if (!held.acquired) throw new Error('fixture lock unavailable');
    try {
      const inventory = await legacyExecutors(deps());
      expect(inventory).toHaveLength(2);
      expect(inventory[0]).toMatchObject({ installed: true, mycoHome: null, serverUrl: null, retire: null });
      expect(inventory[1]).toEqual({ installed: false, mycoHome: null, serverUrl: null, retire: null, unitLabel: null, unitFile: null, servingPid: process.pid });
      expect((await legacyWorkerInventory(deps())).join('\n')).toContain(`unit ${installed.unitFile} has unreadable ownership`);
    } finally { held.lock.release(); }
  });

  for (const os_ of ['darwin', 'linux'] as const) it(`updates and reports the installed service program from a sibling CLI on ${os_}`, async () => {
    const serviceBinary = path.join(root, 'service-bin', 'myco');
    fs.mkdirSync(path.dirname(serviceBinary), { recursive: true });
    fs.writeFileSync(serviceBinary, '#!/bin/sh\nprintf "2.0.0-alpha.2\\n"\n', { mode: 0o755 });
    installWorkerService({ ...deps(os_), binaryPath: serviceBinary, serverUrl: SERVER, executor: 'runner' }, [], { runner: platform.runner });
    writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: deps(os_).binaryPath });
    const updater = runnerUpdater(SERVER, deps(os_), line => output.push(line));
    expect(updater.contactPayload()).toMatchObject({ currentVersion: '2.0.0-alpha.2', channel: 'alpha' });
    const source = runnerUpdater(SERVER, { ...deps(os_), version: '0.0.0-dev+fixture.b2',
      sourceArtifact: { binaryPath: path.join(root, 'candidate'), version: '0.0.0-dev+fixture.b2', checkout: root, commit: 'a'.repeat(40) },
    }, line => output.push(line));
    expect(source.contactPayload()).toMatchObject({ currentVersion: '2.0.0-alpha.2', channel: 'alpha' });
    const foreground = runnerUpdater(SERVER, { ...deps(os_), version: '2.0.0-alpha.3' }, line => output.push(line), true);
    foreground.onContact({ updateRequest: { id: 'foreground-request', requestedAt: 1000 } });
    expect(await foreground.idle()).toBe('continue');
    expect(foreground.contactPayload().lastResult).toMatchObject({ result: 'refused', reason: 'runner service is not installed' });
    expect(fs.readFileSync(serviceBinary, 'utf8')).toContain('2.0.0-alpha.2');
    fs.writeFileSync(serviceBinary, '#!/bin/sh\nprintf "0.0.0-dev+fixture.b1\\n"\n', { mode: 0o755 });
    const sourceInstalled = runnerUpdater(SERVER, { ...deps(os_), version: '0.0.0-dev+fixture.b2',
      sourceArtifact: { binaryPath: path.join(root, 'candidate'), version: '0.0.0-dev+fixture.b2', checkout: root, commit: 'a'.repeat(40) },
    }, line => output.push(line));
    expect(sourceInstalled.contactPayload().currentVersion).toBe('0.0.0-dev+fixture.b1');
  });
  it('retires a path-prefixed legacy Windows worker', async () => {
    const scoped = deps('win32');
    const url = SERVER + '/myco';
    const spec = workerServiceSpec({ ...scoped, serverUrl: url }, []);
    const file = servicePaths(spec, 'win32').unitFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Actions><Exec><Command>cmd.exe</Command>' +
      '<Arguments>/c "set "PATH=/tools;%PATH%" &amp;&amp; set "MYCO_HOME=' + mycoHome + '" &amp;&amp; "' + spec.binaryPath +
      '" worker --server ' + url + ' &gt;&gt; /logs/out 2&gt;&gt; /logs/err"</Arguments></Exec></Actions></Task>');
    platform.runner('schtasks', ['/Create', '/TN', spec.unit.unitName, '/XML', file]);
    expect(await worker(['uninstall', '--server', url], scoped)).toBe(true);
    expect(platform.loaded.has(spec.unit.unitName)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('retirement names the exact legacy unit when path-prefixed addresses share a lock', async () => {
    const a = `${SERVER}/a`, b = `${SERVER}/b`;
    const units = [a, b].map(serverUrl => installWorkerService({ ...deps(), serverUrl }, [], { runner: platform.runner }));
    expect(await worker(['uninstall', '--server', SERVER], deps())).toBe(false);
    expect(units.every(unit => fs.existsSync(unit.unitFile))).toBe(true);
    const selected = listWorkerUnits(home, 'darwin').at(-1)!;
    expect(await worker(['uninstall', '--server', selected.serverUrl!], deps())).toBe(true);
    for (const unit of units) expect(fs.existsSync(unit.unitFile)).toBe(unit.unitFile !== selected.unitFile);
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


  for (const mode of ['member only', 'runner only', 'both']) {
    for (const os_ of ['darwin', 'linux'] as const) {
      it(`${mode} installs only an enrolled runner on ${os_}`, async () => {
        if (mode !== 'runner only') member();
        if (mode !== 'member only') await enroll();
        const installed = await run(['install', '--server', SERVER], deps(os_));
        expect(installed).toBe(mode !== 'member only');
        if (mode === 'member only') {
          expect(platform.commands).toEqual([]);
          expect(errors.join('\n')).toContain(`myco runner register ${SERVER}`);
        } else {
          const spec = workerServiceSpec({ ...deps(os_), serverUrl: SERVER, executor: 'runner' }, []);
          const file = os_ === 'darwin' ? path.join(home, 'Library', 'LaunchAgents', `${spec.unit.label}.plist`) : path.join(home, '.config', 'systemd', 'user', `${spec.unit.unitName}.service`);
          const bytes = fs.readFileSync(file, 'utf8');
          expect(bytes).toContain(mycoHome);
          expect(bytes).toContain(os_ === 'darwin' ? '<string>runner</string>' : 'myco runner run');
          expect(bytes).not.toContain(MEMBER_TOKEN);
          expect(bytes).not.toContain(TOKEN);
          expect(await run(['install', '--server', SERVER], deps(os_))).toBe(true);
          expect(await run(['doctor', '--server', SERVER], deps(os_))).toBe(true);
          expect(output.join('\n')).toContain('harnesses offered: unknown');
          expect(readRunnerRecord(SERVER, mycoHome)?.lastContactAt).toBeUndefined();
        }
      });
    }
  }

  it('uninstall retains registration and capture byte for byte', async () => {
    await enroll(); member();
    const spool = path.join(mycoHome, 'member', 'sentinel'); fs.mkdirSync(path.dirname(spool), { recursive: true }); fs.writeFileSync(spool, 'capture');
    await run(['install', '--server', SERVER], deps());
    const before = readRunnerRecord(SERVER, mycoHome);
    expect(await run(['uninstall', '--server', SERVER], deps())).toBe(true);
    expect(readRunnerRecord(SERVER, mycoHome)).toEqual(before);
    expect(fs.readFileSync(spool, 'utf8')).toBe('capture');
    expect(output.join('\n')).toContain(`then run \`myco runner uninstall --server ${SERVER}\` again`);
  });

  it.each([
    ['plain 401', () => Response.json({ error: 'unauthorized' }, { status: 401 }), "the server does not accept this runner's sign-in"],
    ['proxy 401', () => new Response('<html>Sign in</html>', { status: 401, headers: { 'content-type': 'text/html' } }), "the server does not accept this runner's sign-in"],
    ['transport error', () => { throw new Error('connection refused'); }, 'the server could not be reached'],
    ['503', () => new Response(null, { status: 503 }), 'did not answer successfully'],
    ['protocol header', () => Response.json({ code: 'runner_removed' }, { status: 401, headers: { [PROTOCOL_HEADER]: '1' } }), 'no Myco server answers at this address'],
  ] as const)('retains the runner record after %s', async (_label, reply, words) => {
    await enroll();
    const before = readRunnerRecord(SERVER, mycoHome);
    expect(await run(['uninstall'], { ...deps(), fetch: globalFetchDouble(async () => reply()) })).toBe(true);
    expect(readRunnerRecord(SERVER, mycoHome)).toEqual(before);
    expect(output.join('\n')).toContain(words);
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

  it('refuses an older foreground executor through an unrecorded origin alias', async () => {
    await enroll();
    const held = LifecycleLock.acquire(path.join(root, 'locks', `${deploymentKeyFor('https://old-alias.example')}.lock`));
    try {
      expect(await run(['install', '--server', SERVER], deps())).toBe(false);
      expect(await run(['run', '--server', SERVER, '--once'], deps())).toBe(false);
      expect(platform.commands).toEqual([]);
      expect(errors.join('\n')).toContain('stop the foreground executor in its owning terminal');
      expect(authorizations).toEqual([]);
    } finally { if (held.acquired) held.lock.release(); }
  });

  it('refuses foreground execution beside a legacy unit with an unverified origin alias', async () => {
    await enroll();
    const legacy = installWorkerService({ ...deps(), serverUrl: 'https://other-origin.example' }, [], { runner: platform.runner });
    expect(await run(['run', '--server', SERVER, '--once'], deps())).toBe(false);
    expect(errors.join('\n')).toContain('identity across origin aliases is unverified');
    expect(errors.join('\n')).toContain("myco worker uninstall --server 'https://other-origin.example'");
    expect(authorizations).toEqual([]);
    expect(fs.existsSync(legacy.unitFile)).toBe(true);
  });

  it('names the owning home when legacy service retirement crosses homes', async () => {
    await enroll();
    const foreign = path.join(root, 'legacy-home');
    installWorkerService({ ...deps(), mycoHome: foreign, serverUrl: SERVER }, [], { runner: platform.runner });
    expect(await run(['install', '--server', SERVER], deps())).toBe(false);
    expect(errors.join('\n')).toContain(`MYCO_HOME='${foreign}' myco worker uninstall --server '${SERVER}'`);
    expect(await worker(['uninstall', '--server', SERVER], { ...deps(), mycoHome: foreign })).toBe(true);
    expect(await run(['install', '--server', SERVER], deps())).toBe(true);
  });

  it('quotes legacy URLs in the printed retirement command', async () => {
    await enroll();
    installWorkerService({ ...deps(), serverUrl: 'https://legacy.example/?a=1&b=2' }, [], { runner: platform.runner });
    expect(await run(['install', '--server', SERVER], deps())).toBe(false);
    expect(errors.join('\n')).toContain("--server 'https://legacy.example/?a=1&b=2'");
  });

  it('doctor renews an expired recoverable runner credential through the runner path', async () => {
    await enroll();
    await withRunnerLock(SERVER, (lock) => publishRunnerRecord(lock, { ...readRunnerRecord(SERVER, mycoHome)!, tokenExpiresAt: 500, refreshAfter: 400 }), mycoHome);
    let successor = '';
    const fetch_: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/runners/rotate') {
        expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
        successor = (await request.json() as { candidate: string }).candidate;
        return Response.json({ persisted: true, rotated: true, credentialId: 'successor-id', expiresAt: 9999999, refreshAfter: 8888888 });
      }
      expect(request.headers.get('authorization')).toBe(`Bearer ${successor}`);
      return contact()(input, init);
    }) as typeof fetch;
    expect(await run(['doctor', '--server', SERVER], { ...deps(), fetch: fetch_ })).toBe(true);
    expect(readRunnerRecord(SERVER, mycoHome)?.token).toBe(successor);
    expect(output.join('\n')).not.toContain(successor);
  });

  it('refused runner authentication never tries the available member credential', async () => {
    await enroll(); member();
    expect(await run(['doctor', '--server', SERVER], { ...deps(), fetch: contact(true) })).toBe(false);
    expect(authorizations).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(output.join('\n')).toContain('no member credential is used');
    expect(output.join('\n')).not.toContain(TOKEN);
    expect(output.join('\n')).not.toContain(MEMBER_TOKEN);
  });

  it.skipIf(process.platform === 'win32')('expedites one installed runner check across repeated protocol refusals', async () => {
    await enroll();
    const scoped = deps('linux');
    installRunner(scoped, '#!/bin/sh\necho 2.0.0\n');
    writeInstallMarker(mycoHome, { channel: 'stable', source: 'curl', bin: scoped.binaryPath });
    withRunnerUpdateState(mycoHome, state => { state.nextCheckAt = 50_000; });
    bindOperator();
    const kicks: string[] = [];
    for (const at of [1000, 2000]) {
      await run(['run', '--server', SERVER], { ...scoped, version: '2.0.0', now: () => at, signal: AbortSignal.timeout(2000),
        spawnOperator: (_command, args) => { kicks.push(args.at(-3)!); return { started: true, pid: process.pid }; },
        fetch: globalFetchDouble(async () => Response.json({ error: 'protocol_version_unsupported' }, { status: 409 })),
        update: { serviceInstalled: () => true, fetch: globalFetchDouble(async () => Response.json([])) } });
      expect(readRunnerUpdateState(mycoHome).lastCheckAt).toBe(1000);
      expect(kicks).toEqual(['daily']);
    }
  });

  it('tells a running runner to register again when its credential disappears', async () => {
    await enroll();
    const fetch = globalFetchDouble(async () => {
      fs.unlinkSync(runnerRecordPath(SERVER, mycoHome));
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    });
    expect(await run(['run', '--server', SERVER], { ...deps(), fetch, signal: AbortSignal.timeout(2000) })).toBe(false);
    expect(errors).toEqual([`myco runner run: ${SERVER} does not accept this runner's credential; register it afresh with \`myco runner register ${SERVER} --replace\``]);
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

  it('global removal inspects enrolled runner services even when their unit is absent', async () => {
    await enroll();
    await run(['install', '--server', SERVER], deps());
    const unit = workerServiceSpec({ ...deps(), serverUrl: SERVER, executor: 'runner' }, []).unit;
    fs.rmSync(path.join(home, 'Library', 'LaunchAgents', `${unit.label}.plist`));
    const runner = (command: string, args: readonly string[]) => ['unload', 'remove'].includes(args[0]!) ? { status: 1 } : platform.runner(command, args);
    expect(() => sweepWorkerServices({ ...deps(), runner })).toThrow('could not be stopped');
    expect(platform.running.has(unit.label)).toBe(true);
  });



  it('verifies stopping a live executor even when its unit file is missing', async () => {
    await enroll();
    await run(['install', '--server', SERVER], deps());
    const unit = workerServiceSpec({ ...deps(), serverUrl: SERVER, executor: 'runner' }, []).unit;
    fs.rmSync(path.join(home, 'Library', 'LaunchAgents', `${unit.label}.plist`));
    const runner = (command: string, args: readonly string[]) => ['unload', 'remove'].includes(args[0]!) ? { status: 1 } : platform.runner(command, args);
    expect(await run(['uninstall', '--server', SERVER], { ...deps(), runner })).toBe(false);
    expect(errors.join('\n')).toContain('could not be stopped');
    expect(platform.running.has(unit.label)).toBe(true);
  });


  it('reads only the selected home and refuses a membership in another home', async () => {
    await enroll();
    const foreign = path.join(root, 'member-home');
    writeDeploymentMembership({ serverUrl: SERVER, token: MEMBER_TOKEN, machineId: 'other', joinedAt: 1, updatedAt: 1 }, { mycoHome: foreign });
    expect(await run(['install', '--server', SERVER], { ...deps(), mycoHome: foreign })).toBe(false);
    expect(platform.commands).toEqual([]);
  });
});

it('status shows the service offer and one service contact time while reporting the Deployment state without CLI detection', async () => {
  await enroll();
  await recordRunnerContact(SERVER, { runnerId: 'runner-one', deploymentId: 'dep-one' }, 500, mycoHome, { offered: ['claude-code', 'codex'], withheld: [] });
  withRunnerUpdateState(mycoHome, state => { state.requests = { [SERVER]: { id: 'waiting', requestedAt: 500, manual: true } }; });
  for (const state of ['enabled', 'paused'] as const) {
    output.length = 0;
    const different = { ...deps(), detect: () => { throw new Error('status must not detect in the CLI environment'); }, fetch: contact(false, state) };
    expect(await run(['status'], different)).toBe(true);
    const text = output.join('\n');
    expect(text).toContain(`Deployment state: ${state}`);
    expect(text).toContain('update requested at 1970-01-01T00:00:00.500Z');
    expect(text).toContain('harnesses offered: claude-code, codex');
    expect(text).toContain('observed: 1970-01-01T00:00:00.500Z');
    expect(text.match(/last contact:/g)).toHaveLength(1);
    expect(text).toContain('last contact: 1970-01-01T00:00:00.500Z');
    expect(text).not.toContain('contact acknowledged:');
  }
  output.length = 0;
  expect(await run(['status'], { ...deps(), detect: () => { throw new Error('status must not detect in the CLI environment'); }, fetch: contact(true) })).toBe(false);
  expect(output.join('\n')).toContain('contact refused or unavailable: unauthorized');
  expect(output.join('\n').match(/last contact:/g)).toHaveLength(1);
});

it('legacy uninstall prints only its removal even when this Deployment also has a runner record', async () => {
  await enroll();
  installWorkerService({ ...deps(), serverUrl: SERVER }, [], { runner: platform.runner });
  output.length = 0;
  expect(await worker(['uninstall', '--server', SERVER], deps())).toBe(true);
  expect(output.join('\n')).toContain('legacy worker service stopped and removed');
  expect(output.join('\n')).not.toContain('no runner service');
  expect(output.join('\n')).not.toContain('The runner is still registered');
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
