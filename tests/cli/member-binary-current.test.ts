import { operatorState } from '@myco/runtime/operator-state.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runHelperVerb, type HelperVerbDeps } from '@myco/cli/member-helper.js';
import { readAutomaticUpdate, AUTOMATIC_UPDATE_INTERVAL_MS, attemptAutomaticUpdate, recordInstalledUpdate } from '@myco/member/automatic-update-state.js';
import { binaryUpdatePath, type BinaryUpdateDeps } from '@myco/upgrade/guarded-binary.js';
import { hasAdoptFailed } from '@myco/upgrade/adopt-failed.js';
import { checkAutomaticUpdate } from '@myco/cli/doctor-member.js';
import { homeReport } from '@myco/cli/member-doctor.js';
import { keepCurrent } from '@myco/cli/member-keep-current.js';
import { provisionGlobally, provisionAgents, runProvision, runStatus } from '@myco/cli/member.js';
import { readProvisionRecord, recordProvision } from '@myco/member/provision-record.js';
import { writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { writeAutomaticUpdatePreference, writeInstallMarker } from '@myco/install/managed-binary.js';
import { placeExecutable } from '@myco/install/place-binary.js';
import { claimSubsystem, SYMBIONT_CONFIG_SUBSYSTEM } from '@myco/member/subsystem-claim.js';
import { helperLogPath } from '@myco/member/helper.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { recordingPlatform } from '../member/helpers/service-platform.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

operatorState('cloudflare');

const SERVER = 'https://fixture.invalid';
const FROM = '2.0.0-alpha.2';
const TO = '2.0.0-alpha.3';
let root: string;
let home: string;
let live: string;
let clock: number;
let restore: () => void;
const originalVersion = getPluginVersion();
const now = () => clock;
/**
 * Run this process as the compiled binary at `executable`: the file becomes a link to the executable this process
 * started from, so it is the running file by identity, and `process.execPath` names it. Replace the file by rename,
 * never by writing through the link.
 */
function compiledProcess(executable: string) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  const argv1 = process.argv[1];
  fs.rmSync(executable, { force: true });
  fs.symlinkSync(descriptor.value as string, executable);
  Object.defineProperty(process, 'execPath', { ...descriptor, value: executable });
  process.argv[1] = '/$bunfs/main';
  return () => { Object.defineProperty(process, 'execPath', descriptor); process.argv[1] = argv1; };
}
/** Put an installed binary at `file`, by rename, whose `--version` runs `body` (a POSIX shell fragment). */
function installedBinary(file: string, body: string) {
  const staged = path.join(root, `staged-${path.basename(file)}-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(staged, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.renameSync(staged, file);
}
/** The version an installed fixture binary answers: the word its script echoes, or the file's text. */
const fixtureVersion = (file: string) => {
  const text = fs.readFileSync(file, 'utf8');
  return /^echo (\S+)$/m.exec(text)?.[1] ?? text;
};
const args = () => ['--project', 'proj_fixture', '--server', SERVER, '--home', home];
const pass = (deps: HelperVerbDeps = {}) => runHelperVerb(args(), {
  now, lingerMs: 0, keepCurrent: () => null, pass: async () => {}, ...deps,
});
let binaryDeps: BinaryUpdateDeps;
beforeEach(() => {
  setPluginVersion(FROM);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-daily-update-'));
  restore = bindSandboxChildHome(root);
  home = path.join(root, '.myco');
  live = path.join(home, 'bin', process.platform === 'win32' ? 'myco.exe' : 'myco');
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.writeFileSync(live, FROM, { mode: 0o755 });
  writeInstallMarker(home, { bin: live, source: 'curl', channel: 'alpha' });
  clock = 1_000_000;
  writeRegistryEntry({ version: 2, projectId: 'proj_fixture', root, serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  binaryDeps = {
    home, cwd: root, currentVersion: FROM, mycoBinary: live,
    resolveRefs: async () => null,
    probeVersion: fixtureVersion,
    stageBinary: async () => { throw new Error('no download allowed'); },
  };
});
/** The executable this process runs, which `compiledProcess` links to: no test may write through the link. */
const runtime = fs.realpathSync(process.execPath);
const runtimeIdentity = () => { const stat = fs.statSync(runtime); return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs }; };
const runtimeBefore = runtimeIdentity();
afterEach(() => {
  setPluginVersion(originalVersion); restore(); fs.rmSync(root, { recursive: true, force: true }); process.exitCode = 0;
  expect(runtimeIdentity()).toEqual(runtimeBefore);
});

it('serializes the due check across overlapping project helpers', async () => {
  let release!: () => void;
  const first = attemptAutomaticUpdate(home, now, async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { kind: 'already-current', version: FROM, reason: 'current' };
  });
  const second = await attemptAutomaticUpdate(home, now, async () => { throw new Error('second attempt'); });
  expect(second).toBeNull();
  release();
  expect((await first)?.lastOutcome.kind).toBe('already-current');
});

it('off records one skip an interval without network and doctor/status show how to turn it on', async () => {
  writeAutomaticUpdatePreference(home, false);
  let resolved = 0;
  let staged = 0;
  const deps = { ...binaryDeps,
    resolveRefs: async () => { resolved++; return null; },
    stageBinary: async () => { staged++; return { error: 'unexpected download' }; },
  };
  await pass({ binaryUpdateDeps: deps });
  const first = readAutomaticUpdate(home);
  expect(first?.lastOutcome).toEqual({ kind: 'skipped', reason: 'automatic updates are turned off' });
  clock++;
  await pass({ binaryUpdateDeps: deps });
  expect(readAutomaticUpdate(home)).toEqual(first);
  expect(resolved).toBe(0);
  expect(staged).toBe(0);
  const check = checkAutomaticUpdate(home);
  expect(check).toMatchObject({ status: 'ok', detail: 'off; run myco update --automatic on to turn automatic updates on' });
  expect((await homeReport(home, {
    cwd: root, now, fetch: async () => Response.json({}), worker: { platform: 'linux', runner: recordingPlatform().runner, ownDeploymentUrls: async () => [] },
  })).find(row => row.name === 'Automatic update')).toEqual(check);
  const lines: string[] = [];
  runStatus(['--all'], { mycoHome: home, cwd: root, now, worker: { platform: 'linux', runner: recordingPlatform().runner }, stdout: line => lines.push(line), stderr: () => {} });
  expect(lines.join('\n')).toContain(check.detail);
  expect(check.detail).not.toContain(new Date(first!.lastAttemptAt).toISOString());
});

it('a non-default home records one skip an interval and never stages', async () => {
  home = path.join(root, 'custom-home');
  writeRegistryEntry({ version: 2, projectId: 'proj_fixture', root, serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  let staged = 0;
  let resolved = 0;
  const deps = {
    ...binaryDeps, resolveRefs: async () => { resolved++; return null; },
    stageBinary: async () => { staged++; return { error: 'unexpected' }; },
  };
  await pass({ binaryUpdateDeps: deps });
  await pass({ binaryUpdateDeps: deps });
  const first = readAutomaticUpdate(home);
  expect(first?.lastOutcome).toEqual({ kind: 'skipped', reason: 'this is not the default Myco home' });
  expect(fs.readFileSync(helperLogPath(home), 'utf8').match(/automatic update:/g)).toHaveLength(1);
  clock += AUTOMATIC_UPDATE_INTERVAL_MS + 1;
  await pass({ binaryUpdateDeps: deps });
  expect(readAutomaticUpdate(home)?.lastAttemptAt).toBe(clock);
  expect(staged).toBe(0);
  expect(resolved).toBe(0);
  expect(fs.readFileSync(live, 'utf8')).toBe(FROM);
});

it.each([false, true])('an adopted version refreshes in the same pass; peer claim = %p', async peer => {
  setPluginVersion(FROM);
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  const config = path.join(root, '.codex', 'config.toml');
  const before = fs.readFileSync(config, 'utf8');
  if (peer) claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, path.join(root, 'peer'));
  else claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, home);
  const stage = path.join(root, 'release');
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, 'myco'), TO);
  fs.writeFileSync(path.join(stage, 'myco.exe'), TO);
  let refreshes = 0;
  let delivered = false;
  await pass({
    binaryUpdateDeps: {
      ...binaryDeps, resolveRefs: async () => ({ targetVersion: TO, assetName: 'fixture', assetUrl: 'fixture', sha256sumsUrl: 'fixture' }),
      stageBinary: async () => ({ version: TO, versionDir: stage }),
      placeBinary: (source, dest, options) => placeExecutable(source, dest, { ...options, ready: () => ({ runs: true }) }),
    },
    refreshMember: async (binary, selected, timeout) => {
      expect(binary).toBe(live);
      expect(selected).toBe(home);
      expect(timeout).toBe(120_000);
      expect(fs.readFileSync(binary, 'utf8')).toBe(TO);
      expect(readAutomaticUpdate(home)?.lastOutcome).toEqual({ kind: 'adopted', version: TO });
      refreshes++;
      setPluginVersion(TO);
      keepCurrent(home, { binaryFound: () => true });
      setPluginVersion(FROM);
    },
    keepCurrent: () => { throw new Error('old helper must not provision with old manifests'); },
    pass: async () => { delivered = true; },
  });
  expect(readAutomaticUpdate(home)?.lastOutcome).toEqual({ kind: 'adopted', version: TO });
  expect(refreshes).toBe(1);
  expect(delivered).toBe(true);
  expect(readProvisionRecord(home)?.version).toBe(peer ? FROM : TO);
  if (peer) expect(fs.readFileSync(config, 'utf8')).toBe(before);
});

it('the doctor names the version installed since the last look', async () => {
  await attemptAutomaticUpdate(home, now, async () => ({ kind: 'already-current', version: FROM, reason: 'current' }), async () => {});
  setPluginVersion(FROM);
  expect(checkAutomaticUpdate(home).detail).toEndWith(`up to date at ${FROM} (current)`);
  setPluginVersion(TO);
  expect(checkAutomaticUpdate(home)).toMatchObject({ status: 'ok', detail: expect.stringContaining(`${TO} is installed now`) });
  // Whichever build runs the doctor, and also after an update that was rolled back.
  setPluginVersion(FROM);
  const restoreProcess = compiledProcess(live);
  installedBinary(live, `echo ${TO}`);
  try {
    expect(checkAutomaticUpdate(home).detail).toContain(`${TO} is installed now`);
    recordInstalledUpdate(home, { kind: 'rolled-back', version: FROM, reason: 'it did not start' });
    expect(checkAutomaticUpdate(home)).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${TO} is installed now`) });
  } finally { restoreProcess(); }
});

it('restores an expired post-check without marking the release as broken', async () => {
  const stage = path.join(root, 'deadline-release');
  fs.mkdirSync(stage);
  fs.writeFileSync(path.join(stage, 'myco'), TO);
  fs.writeFileSync(path.join(stage, 'myco.exe'), TO);
  await pass({ binaryUpdateDeps: {
    ...binaryDeps,
    resolveRefs: async () => ({ targetVersion: TO, assetName: 'fixture', assetUrl: 'fixture', sha256sumsUrl: 'fixture' }),
    stageBinary: async () => ({ version: TO, versionDir: stage }),
    placeBinary: (source, dest, options) => placeExecutable(source, dest, { ...options, ready: () => ({ runs: true }) }),
    probeVersion: file => {
      const version = fs.readFileSync(file, 'utf8');
      if (file === live && version === TO) clock += 120_001;
      return version;
    },
  } });
  expect(readAutomaticUpdate(home)?.lastOutcome).toMatchObject({
    kind: 'failed', reason: expect.stringContaining('ran out of time'),
  });
  expect(fs.readFileSync(live, 'utf8')).toBe(FROM);
  expect(hasAdoptFailed(home, process.platform, TO)).toBe(false);
});

it.each([false, true].flatMap(source => [true, false].flatMap(complete => [false, true].map(previous => ({ source, complete, previous })))) )('an older helper preserves another helper’s adopted setup; source = $source; refresh complete = $complete; previous slot = $previous', async ({ source, complete, previous }) => {
  const FROM = source ? '0.0.0-dev+fixture.bolder' : '2.0.0-alpha.2';
  const TO = source ? '0.0.0-dev+fixture.bnewer' : '2.0.0-alpha.3';
  setPluginVersion(TO);
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  fs.writeFileSync(live, TO, { mode: 0o755 });
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  const config = path.join(root, '.codex', 'config.toml');
  const before = fs.readFileSync(config, 'utf8');
  if (!complete) {
    recordProvision(home, { version: FROM, serverUrl: SERVER, agents: ['codex'] });
    await attemptAutomaticUpdate(home, now, async () => ({ kind: 'adopted', version: TO, reason: 'one agent still needs repair' }));
  }
  setPluginVersion(FROM);
  fs.writeFileSync(live, FROM, { mode: 0o755 });
  const executable = previous ? path.join(path.dirname(live), process.platform === 'win32' ? 'myco.prev.exe' : 'myco.prev') : live;
  if (previous) fs.renameSync(live, executable);
  const restoreProcess = compiledProcess(executable);
  installedBinary(live, `echo ${TO}`);
  let delivered = false;
  try {
    await pass({
      binaryUpdateDeps: binaryDeps,
      keepCurrent: selected => keepCurrent(selected, { binaryFound: () => true }),
      pass: async () => { delivered = true; },
    });
    expect(delivered).toBe(true);
    expect(readProvisionRecord(home)?.version).toBe(complete ? TO : FROM);
    expect(fs.readFileSync(config, 'utf8')).toBe(before);
    expect(fs.readFileSync(helperLogPath(home), 'utf8')).toContain(`a different build of Myco is installed (${TO}); this process leaves agent setup alone.`);
  } finally { restoreProcess(); }
});

it('one broken harness leaves healthy harnesses provisioned once and a manual refresh clears the doctor warning', async () => {
  setPluginVersion(FROM);
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  recordProvision(home, { version: FROM, serverUrl: SERVER, agents: ['codex', 'gemini'] });
  await attemptAutomaticUpdate(home, now, async () => ({ kind: 'adopted', version: TO }), async () => { throw new Error('one harness cannot be repaired'); });
  expect(checkAutomaticUpdate(home).status).toBe('warn');
  setPluginVersion(TO);
  expect(runProvision(['--refresh'], { mycoHome: home, cwd: root, stdout: () => {}, stderr: () => {} })).toBe(false);
  expect(process.exitCode).toBe(1);
  keepCurrent(home, { binaryFound: () => true });
  const last = keepCurrent(home, { binaryFound: () => true });
  expect(last?.harnesses).toContainEqual(expect.objectContaining({ id: 'codex', state: 'ready' }));
  expect(last?.harnesses).toContainEqual(expect.objectContaining({ id: 'gemini', state: 'repair_failed' }));
  expect(readProvisionRecord(home)?.version).toBe(TO);
  expect(checkAutomaticUpdate(home)).toMatchObject({ status: 'ok', detail: expect.stringContaining('agent setup has since been checked') });
});

for (const route of ['keep-current', 'refresh', 'join-reconcile']) {
  for (const fault of ['slow', 'non-zero', 'truncated', 'unreadable']) {
    it(`a ${fault} installed binary check lets ${route} repair proceed with a diagnostic`, () => {
      setPluginVersion(TO);
      writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
      provisionGlobally('codex', null, home, { serverUrl: SERVER });
      setPluginVersion(FROM);
      const restoreProcess = compiledProcess(live);
      const marker = path.join(home, 'install.json');
      if (fault === 'truncated') fs.writeFileSync(marker, '{"channel":"alpha"');
      if (fault === 'slow') installedBinary(live, 'sleep 10');
      if (fault === 'non-zero') installedBinary(live, 'exit 3');
      const read = fs.readFileSync;
      const denied = fault === 'unreadable' ? spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(file) === marker) throw Object.assign(new Error('marker permission denied'), { code: 'EACCES' });
        return Reflect.apply(read, fs, [file, ...rest]);
      }) as typeof fs.readFileSync) : null;
      const messages: string[] = [];
      const err = spyOn(process.stderr, 'write').mockImplementation(((line: string) => { messages.push(String(line)); return true; }) as typeof process.stderr.write);
      const warn = spyOn(console, 'warn').mockImplementation((line: unknown) => { messages.push(String(line)); });
      try {
        if (route === 'keep-current') expect(keepCurrent(home, { binaryFound: () => true })?.ready).toContain('Codex');
        else if (route === 'refresh') expect(runProvision(['--refresh'], { mycoHome: home, cwd: root, stdout: () => {}, stderr: () => {} })).toBe(true);
        else expect(provisionAgents(['codex'], home, SERVER, null).skipped).toEqual([]);
        expect(readProvisionRecord(home)?.version).toBe(FROM);
        expect(messages.join('')).toContain('The installed Myco version could not be checked');
        expect(messages.join('')).toContain('agent repair will continue using this build');
        if (fault === 'non-zero') expect(messages.join('')).toContain('exited 3');
        if (fault === 'truncated' || fault === 'unreadable') expect(() => binaryUpdatePath(home)).toThrow();
      } finally { warn.mockRestore(); err.mockRestore(); denied?.mockRestore(); restoreProcess(); }
    });
  }
}
