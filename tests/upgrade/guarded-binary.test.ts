import { setUpdatePreferences } from '@myco/member/automatic-update-state.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateBinary, type BinaryUpdateDeps } from '@myco/upgrade/guarded-binary.js';
import { hasAdoptFailed } from '@myco/upgrade/adopt-failed.js';
import { placeExecutable } from '@myco/install/place-binary.js';
import { writeAutomaticUpdatePreference, writeInstallMarker } from '@myco/install/managed-binary.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { bindSandboxChildHome, sandboxChildEnv } from '../../scripts/test-environment.ts';

const from = '2.0.0-alpha.2';
const to = '2.0.0-alpha.3';
let root: string;
let home: string;
let live: string;
let stage: string;
let restore: () => void;
let deps: BinaryUpdateDeps;
let stages: number;
/** A release as the list of them gives it, with its program for one platform. */
const released = (version: string, asset: string) => ({ tag_name: `myco/v${version}`, prerelease: true, assets: [
  { name: asset, browser_download_url: 'fixture' }, { name: 'SHA256SUMS', browser_download_url: 'sums' },
] });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-guarded-update-'));
  restore = bindSandboxChildHome(root);
  home = path.join(root, '.myco');
  live = path.join(home, 'bin', process.platform === 'win32' ? 'myco.exe' : 'myco');
  stage = path.join(root, 'release');
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.mkdirSync(stage);
  fs.writeFileSync(live, from, { mode: 0o755 });
  writeInstallMarker(home, { bin: live, source: 'curl', channel: 'alpha' });
  fs.writeFileSync(path.join(stage, 'myco'), to);
  fs.writeFileSync(path.join(stage, 'myco.exe'), to);
  stages = 0;
  deps = {
    home, cwd: root, localAppData: path.join(root, 'localappdata'), currentVersion: from, mycoBinary: live,
    resolveRefs: async () => ({ targetVersion: to, assetName: 'fixture', assetUrl: 'fixture', sha256sumsUrl: 'fixture' }),
    targetTriple: () => 'linux-x64', fetchReleases: async () => [released(to, 'myco-linux-x64')],
    stageBinary: async () => { stages++; return { version: to, versionDir: stage }; },
    placeBinary: (source, dest, options) => placeExecutable(source, dest, { ...options, ready: () => ({ runs: true }) }),
    probeVersion: file => fs.readFileSync(file, 'utf8'),
  };
});
afterEach(() => { restore(); fs.rmSync(root, { recursive: true, force: true }); });

it('installs nothing from a channel the machine left during the download, unless this run named it', async () => {
  const stageBinary = deps.stageBinary!;
  deps.stageBinary = async (...args) => { setUpdatePreferences(home, { channel: 'stable' }); return stageBinary(...args); };
  for (const [caller, kind] of [['manual', 'failed'], ['automatic', 'skipped']] as const) {
    setUpdatePreferences(home, { channel: 'alpha' });
    expect(await updateBinary(caller, {}, deps)).toMatchObject({ kind, reason: `the release channel changed to stable during the download, so ${to} from alpha was not installed. Next: myco update` });
    expect(fs.readFileSync(live, 'utf8')).toBe(from);
  }
  expect(await updateBinary('manual', { channel: 'alpha' }, deps)).toMatchObject({ kind: 'adopted', version: to });
});

it('off skips automatic updates before a lease, release resolution or download; manual updates still adopt', async () => {
  writeAutomaticUpdatePreference(home, false);
  let resolutions = 0;
  let downloads = 0;
  const acquire = spyOn(LifecycleLock, 'acquire');
  const resolve = deps.resolveRefs!;
  deps.resolveRefs = async channel => { resolutions++; return resolve(channel); };
  deps.stageDeps = { download: async () => { downloads++; throw new Error('unexpected download'); }, computeSha256: async () => '' };
  try {
    expect(await updateBinary('automatic', {}, deps)).toEqual({ kind: 'skipped', reason: 'automatic updates are turned off' });
    expect(acquire).not.toHaveBeenCalled();
    expect(resolutions).toBe(0);
    expect(downloads).toBe(0);
    expect(stages).toBe(0);
  } finally { acquire.mockRestore(); }
  expect((await updateBinary('manual', {}, deps)).kind).toBe('adopted');
  expect(resolutions).toBe(1);
  expect(stages).toBe(1);
  expect(fs.readFileSync(live, 'utf8')).toBe(to);
});

it('skips a different project pin before resolving releases, while allowing a pin to this binary', async () => {
  fs.mkdirSync(path.join(root, '.myco'), { recursive: true });
  const pin = path.join(root, '.myco', 'runtime.command');
  fs.writeFileSync(pin, path.join(root, 'other-myco'), { mode: 0o600 });
  expect(await updateBinary('manual', {}, deps)).toEqual({ kind: 'skipped', reason: `runtime pin selects another binary: ${path.join(root, 'other-myco')}` });
  expect(stages).toBe(0);
  fs.writeFileSync(pin, live);
  expect((await updateBinary('manual', {}, deps)).kind).toBe('adopted');
});

it('denylists a verified download that cannot run during staging', async () => {
  delete deps.stageBinary;
  deps.stageDeps = {
    download: async (url, file) => { fs.writeFileSync(file, url === 'fixture' ? 'fixture' : ''); },
    computeSha256: async () => 'a'.repeat(64),
    ready: () => ({ runs: false, detail: 'killed on launch' }),
  };
  deps.resolveRefs = async () => ({ targetVersion: to, assetName: 'fixture', assetUrl: 'binary', sha256sumsUrl: 'sums' });
  deps.stageDeps.download = async (url, file) => { fs.writeFileSync(file, url === 'sums' ? `${'a'.repeat(64)}  fixture\n` : 'fixture'); };
  expect(await updateBinary('manual', {}, deps)).toMatchObject({ kind: 'failed', reason: expect.stringContaining('killed on launch') });
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
  expect(hasAdoptFailed(home, process.platform, to, deps.localAppData)).toBe(true);
});

for (const failure of ['throws', 'wrong version']) it(`never replaces the live bytes when the staged version check ${failure}`, async () => {
  deps.probeVersion = file => {
    if (file === live) return from;
    if (failure === 'throws') throw new Error('version probe timed out');
    return '2.0.0-alpha.4';
  };
  expect(await updateBinary('manual', {}, deps)).toMatchObject({ kind: 'failed', reason: expect.stringContaining(failure === 'throws' ? 'timed out' : 'expected') });
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
  expect(hasAdoptFailed(home, process.platform, to, deps.localAppData)).toBe(true);
  expect(fs.existsSync(path.join(path.dirname(live), process.platform === 'win32' ? 'myco.prev.exe' : 'myco.prev'))).toBe(false);
});

for (const platform of ['linux', 'win32'] as const) it(`restores the previous bytes after a failed post-check on ${platform}`, async () => {
  deps.platform = platform;
  deps.probeVersion = file => {
    const version = fs.readFileSync(file, 'utf8');
    if (file === live && version === to) throw new Error('replacement failed');
    return version;
  };
  expect(await updateBinary('manual', {}, deps)).toMatchObject({ kind: 'rolled-back', version: from, reason: expect.stringContaining('replacement failed') });
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
  expect(hasAdoptFailed(home, platform, to, deps.localAppData)).toBe(true);
  if (process.platform !== 'win32') expect(fs.statSync(live).mode & 0o111).not.toBe(0);
});

for (const platform of ['linux', 'win32'] as const) it(`preserves an earlier backup when securing the new backup fails on ${platform}`, async () => {
  deps.platform = platform;
  const previous = path.join(path.dirname(live), platform === 'win32' ? 'myco.prev.exe' : 'myco.prev');
  fs.writeFileSync(previous, 'earlier backup');
  deps.fs = {
    rmSync: fs.rmSync,
    linkSync: () => { throw new Error('cannot secure backup'); },
    renameSync: (source, dest) => {
      if (source === live) throw new Error('cannot secure backup');
      fs.renameSync(source, dest);
    },
  };
  expect(await updateBinary('manual', {}, deps)).toMatchObject({ kind: 'failed', reason: expect.stringContaining('cannot secure backup') });
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
  expect(fs.readFileSync(previous, 'utf8')).toBe('earlier backup');
});

it('a person’s update waits for another one of the same executable, says so once, and gives up at its limit', async () => {
  const customHome = path.join(root, 'custom');
  writeInstallMarker(customHome, { bin: live, source: 'curl', channel: 'alpha' });
  let entered!: () => void;
  let unblock!: () => void;
  const enteredStage = new Promise<void>(resolve => { entered = resolve; });
  const releaseStage = new Promise<void>(resolve => { unblock = resolve; });
  deps.stageBinary = async () => {
    stages++;
    if (stages === 1) { entered(); await releaseStage; }
    return { version: to, versionDir: stage };
  };
  const first = updateBinary('automatic', {}, deps);
  await enteredStage;
  try {
    const said: string[] = [];
    const turn = { everyMs: 5, say: (line: string) => { said.push(line); unblock(); } };
    expect(await updateBinary('automatic', {}, { ...deps, turn })).toEqual({ kind: 'skipped', reason: 'an update is running' });
    expect(said).toHaveLength(0);
    expect(await updateBinary('manual', {}, { ...deps, home: customHome, turn: { ...turn, limitMs: 1 } })).toEqual({ kind: 'failed', reason: 'an update is running' });
    expect(stages).toBe(1);
    // The one it waited for has installed the release, so nothing is left to do.
    expect(await updateBinary('manual', {}, { ...deps, home: customHome, turn })).toMatchObject({ kind: 'already-current', version: to });
    expect(said).toHaveLength(1);
    expect(stages).toBe(1);
  } finally { unblock(); await first; }
});

it('refuses a 1.x release even from an injected resolver', async () => {
  deps.currentVersion = '1.4.8';
  fs.writeFileSync(live, '1.4.8');
  deps.resolveRefs = async () => ({ targetVersion: '1.9.0', assetName: 'fixture', assetUrl: 'fixture', sha256sumsUrl: 'fixture' });
  expect((await updateBinary('manual', {}, deps)).kind).toBe('already-current');
  expect(stages).toBe(0);
});

it.skipIf(process.platform === 'win32')('refuses a manual Windows downgrade that would strand service tasks', async () => {
  const older = '2.0.0-alpha.1';
  deps.platform = 'win32';
  deps.targetTriple = () => 'windows-x64';
  deps.fetchReleases = async () => [released(older, 'myco-windows-x64.exe')];
  fs.writeFileSync(path.join(stage, 'myco.exe'), '#!/bin/sh\necho ' + older + '\n');
  fs.chmodSync(path.join(stage, 'myco.exe'), 0o755);
  deps.placeBinary = placeExecutable;
  deps.probeVersion = file => file === live ? from : older;
  expect(await updateBinary('manual', { targetVersion: older }, deps)).toMatchObject({
    kind: 'failed', reason: expect.stringContaining('service-run'),
  });
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
});

it('restores Windows previous bytes by renaming the held new exe aside', async () => {
  deps.platform = 'win32';
  let held = false;
  deps.probeVersion = file => {
    const version = fs.readFileSync(file, 'utf8');
    if (file === live && version === to) { held = true; throw new Error('post-check failed'); }
    return version;
  };
  deps.fs = { ...fs,
    rmSync: (file, options) => {
      if (held && (file === live || String(file).includes('.myco-retired-'))) throw Object.assign(new Error('held executable'), { code: 'EBUSY' });
      fs.rmSync(file, options);
    },
    renameSync: (source, dest) => {
      if (held && dest === live && fs.existsSync(live)) throw new Error('cannot rename over held executable');
      fs.renameSync(source, dest);
    },
  };
  const outcome = await updateBinary('manual', {}, deps);
  expect(outcome.kind).toBe('rolled-back');
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
  expect(hasAdoptFailed(home, 'win32', to, deps.localAppData)).toBe(true);
  if (outcome.kind === 'rolled-back') {
    expect(outcome.retainedPrevious).toHaveLength(1);
    expect(fs.readFileSync(outcome.retainedPrevious![0]!.path, 'utf8')).toBe(to);
  }
});

it.skipIf(process.platform !== 'win32')('Windows rolls back while a process executes the failed new exe', async () => {
  fs.copyFileSync(process.execPath, live);
  fs.copyFileSync(process.execPath, path.join(stage, 'myco.exe'));
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let probes = 0;
  deps.probeVersion = async file => {
    if (file !== live) return to;
    if (probes++ === 0) return from;
    child = Bun.spawn([live, '-e', 'console.log("ready"); await Bun.sleep(60000)'], {
      cwd: root, env: sandboxChildEnv(root, { LOCALAPPDATA: deps.localAppData! }), stdout: 'pipe', stderr: 'pipe',
    });
    if (typeof child.stdout === 'number' || child.stdout === undefined) throw new Error('missing child stdout');
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain('ready');
    throw new Error('post-check failed');
  };
  try {
    const outcome = await updateBinary('manual', {}, deps);
    expect(outcome.kind).toBe('rolled-back');
    expect(child?.exitCode).toBeNull();
    expect(fs.readFileSync(live)).toEqual(fs.readFileSync(process.execPath));
    expect(hasAdoptFailed(home, 'win32', to, deps.localAppData)).toBe(true);
    if (outcome.kind === 'rolled-back') {
      expect(outcome.retainedPrevious).toHaveLength(1);
      expect(fs.readFileSync(outcome.retainedPrevious![0]!.path)).toEqual(fs.readFileSync(process.execPath));
    }
  } finally { if (child) { child.kill(); await child.exited; } }
});

it('preserves Windows missing-executable recovery if failure bookkeeping also fails', async () => {
  deps.platform = 'win32';
  const previous = path.join(path.dirname(live), 'myco.prev.exe');
  deps.probeVersion = file => {
    const version = fs.readFileSync(file, 'utf8');
    if (file === live && version === to) throw new Error('post-check failed');
    return version;
  };
  deps.fs = { ...fs, renameSync: (source, dest) => {
    if (source === previous && dest === live) throw new Error('restore blocked');
    fs.renameSync(source, dest);
  } };
  let writes = 0;
  deps.failureRecordWriter = file => {
    expect(file).toBe(path.join(home, 'bin', 'adopt-failed.json'));
    writes++;
    throw Object.assign(new Error('ENOSPC recording failed version'), { code: 'ENOSPC' });
  };
  const outcome = await updateBinary('manual', {}, deps);
  expect(writes).toBe(1);
  expect(outcome.kind).toBe('failed');
  if (outcome.kind === 'failed') {
    expect(outcome.reason).toContain('restore blocked');
    expect(outcome.reason).toContain(`Recovery: move "${previous}" "${live}"`);
  }
  expect(fs.existsSync(live)).toBe(false);
  expect(outcome.warnings).toHaveLength(1);
  expect(outcome.warnings![0]).toContain('ENOSPC recording failed version');
});

const sourceA = '0.0.0-dev+fixture.baaa';
const sourceB = '0.0.0-dev+fixture.bbbb';
const sourceIntent = { checkout: '/build/myco', commit: 'a'.repeat(40) };

async function adoptSource(version: string) {
  const candidate = path.join(root, `source-${version.slice(-4)}`);
  fs.writeFileSync(candidate, version, { mode: 0o755 });
  return updateBinary('manual', { source: sourceIntent }, { ...deps, currentVersion: version, sourceBinary: candidate });
}

it('refuses only source adoption on a checkout hash mismatch and allows a release to repair it', async () => {
  expect((await adoptSource(sourceA)).kind).toBe('adopted');
  fs.writeFileSync(live, sourceB);
  const before = fs.readFileSync(path.join(home, 'install.json'));
  expect(await adoptSource(sourceB)).toMatchObject({ kind: 'failed', reason: expect.stringContaining('Run `myco update`') });
  expect(fs.readFileSync(path.join(home, 'install.json'))).toEqual(before);
  expect((await updateBinary('manual', {}, { ...deps, currentVersion: sourceB })).kind).toBe('adopted');
  expect(JSON.parse(fs.readFileSync(path.join(home, 'install.json'), 'utf8')).source).toBe('curl');
});

for (const platform of ['linux', 'win32'] as const) it(`restores binary and marker if source provenance publication fails on ${platform}`, async () => {
  deps.platform = platform;
  expect((await adoptSource(sourceA)).kind).toBe('adopted');
  const oldMarker = fs.readFileSync(path.join(home, 'install.json'));
  let failed = false;
  deps.markerPublisher = (file, text) => {
    expect(file).toBe(path.join(home, 'install.json'));
    expect(JSON.parse(text).version).toBe(sourceB);
    failed = true;
    throw new Error('marker publication failed');
  };
  {
    expect(await adoptSource(sourceB)).toMatchObject({ kind: 'failed', reason: expect.stringContaining('marker publication failed') });
    expect(failed).toBe(true);
    expect(fs.readFileSync(live, 'utf8')).toBe(sourceA);
    expect(fs.readFileSync(path.join(home, 'install.json'))).toEqual(oldMarker);
    expect(fs.existsSync(path.join(home, 'install-adoption.json'))).toBe(false);
  }
});

for (const platform of ['linux', 'win32'] as const) for (const phase of ['before-backup', 'after-backup', 'after-swap', 'after-marker'] as const) it(`recovers interrupted ${phase} binary and marker publication on ${platform}`, async () => {
  const { beginBinaryPublication, publishAdoptedMarker } = await import('@myco/install/adoption.js');
  deps.platform = platform;
  expect((await adoptSource(sourceA)).kind).toBe('adopted');
  const markerBefore = fs.readFileSync(path.join(home, 'install.json'));
  const previous = path.join(path.dirname(live), platform === 'win32' ? 'myco.prev.exe' : 'myco.prev');
  beginBinaryPublication(home, live, previous);
  if (phase !== 'before-backup') {
    fs.copyFileSync(live, previous);
    if (platform === 'win32') fs.rmSync(live);
    if (phase !== 'after-backup') fs.writeFileSync(live, sourceB);
    if (phase === 'after-marker') publishAdoptedMarker(home, live, sourceB, { kind: 'checkout', ...sourceIntent });
  }
  const candidate = path.join(root, 'bad-candidate');
  fs.writeFileSync(candidate, 'wrong');
  const outcome = await updateBinary('manual', { source: sourceIntent }, { ...deps, sourceBinary: candidate, currentVersion: sourceB });
  expect(outcome.kind).toBe('failed');
  expect(fs.readFileSync(live, 'utf8')).toBe(sourceA);
  expect(fs.readFileSync(path.join(home, 'install.json'))).toEqual(markerBefore);
  expect(fs.existsSync(path.join(home, 'install-adoption.json'))).toBe(false);
});

it('recovers an interrupted first install without leaving successful provenance', async () => {
  const { beginBinaryPublication, publishAdoptedMarker } = await import('@myco/install/adoption.js');
  fs.rmSync(live);
  fs.rmSync(path.join(home, 'install.json'));
  beginBinaryPublication(home, live, path.join(path.dirname(live), process.platform === 'win32' ? 'myco.prev.exe' : 'myco.prev'));
  fs.writeFileSync(live, sourceA);
  publishAdoptedMarker(home, live, sourceA, { kind: 'checkout', ...sourceIntent });
  const candidate = path.join(root, 'wrong-first-install');
  fs.writeFileSync(candidate, 'wrong');
  expect((await updateBinary('manual', { source: sourceIntent }, { ...deps, currentVersion: sourceB, sourceBinary: candidate })).kind).toBe('failed');
  expect(fs.existsSync(live)).toBe(false);
  expect(fs.existsSync(path.join(home, 'install.json'))).toBe(false);
});

it('uses the native Windows held-executable handoff for a local source candidate', async () => {
  deps.platform = 'win32';
  const held = fs.openSync(live, 'r');
  const previous = path.join(path.dirname(live), 'myco.prev.exe');
  let movedAside = false;
  deps.fs = { ...fs,
    linkSync: () => { throw new Error('Windows source adoption cannot hard-link its backup'); },
    renameSync: (source, destination) => {
      if (source === live && destination === previous) movedAside = true;
      if (destination === live) {
        expect(movedAside).toBe(true);
        expect(fs.existsSync(live)).toBe(false);
      }
      fs.renameSync(source, destination);
    },
  };
  try {
    expect((await adoptSource(sourceA)).kind).toBe('adopted');
    expect(fs.readFileSync(held, 'utf8')).toBe(from);
    expect(fs.readFileSync(previous, 'utf8')).toBe(from);
    expect(fs.readFileSync(live, 'utf8')).toBe(sourceA);
  } finally { fs.closeSync(held); }
});

for (const phase of ['waiting', 'placing', 'adopted', 'probation', 'rollback', 'healthy']) it(`preserves runner publication ownership during ${phase}`, async () => {
  const journal = path.join(home, 'runner', 'update.json');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  const original = JSON.stringify({ version: 1, nextCheckAt: 0, lastCheckAt: null, latestVersion: null, failures: 0,
    transaction: { id: 'pending', serverUrl: 'https://fixture.invalid', home, binaryPath: live, fromVersion: from, toVersion: to,
      phase, ownerPid: process.pid, startedAt: 1, serviceSpec: { binaryPath: live },
      installMarker: { source: 'curl', channel: 'alpha', bin: live } } });
  fs.writeFileSync(journal, original);
  const marker = fs.readFileSync(path.join(home, 'install.json'));
  for (const caller of ['manual', 'automatic'] as const) {
    expect(await updateBinary(caller, {}, deps)).toMatchObject({
      kind: caller === 'manual' ? 'failed' : 'skipped', reason: 'a runner binary handoff is pending',
    });
  }
  expect(stages).toBe(0);
  expect(fs.readFileSync(live, 'utf8')).toBe(from);
  expect(fs.readFileSync(path.join(home, 'install.json'))).toEqual(marker);
  expect(fs.readFileSync(journal, 'utf8')).toBe(original);
});

it('leaves a release this machine’s runner went back from, until its block ends or a person names it', async () => {
  const journal = path.join(home, 'runner', 'update.json');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ version: 1, nextCheckAt: 0, lastCheckAt: null, latestVersion: null, failures: 0,
    blockedVersions: { [to]: { until: 1_000, reason: 'it did not stay up' } } }));
  deps.now = () => 999;
  for (const caller of ['automatic', 'manual'] as const)
    expect(await updateBinary(caller, {}, deps)).toMatchObject({ kind: 'skipped', reason: expect.stringContaining('it did not stay up') });
  expect([stages, fs.readFileSync(live, 'utf8')]).toEqual([0, from]);
  expect(await updateBinary('manual', { targetVersion: to }, deps)).toMatchObject({ kind: 'adopted', version: to });
  fs.writeFileSync(live, from);
  deps.now = () => 1_000;
  expect(await updateBinary('automatic', {}, deps)).toMatchObject({ kind: 'adopted', version: to });
});

it('restores prior provenance when marker durability fails after publication', async () => {
  const { atomicWriteFileSync } = await import('@myco/utils/atomic-write.js');
  expect((await adoptSource(sourceA)).kind).toBe('adopted');
  const marker = fs.readFileSync(path.join(home, 'install.json'));
  deps.markerPublisher = (file, text) => {
    atomicWriteFileSync(file, text, { durable: true, mode: 0o600 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(sourceB);
    throw new Error('directory flush failed after publication');
  };
  expect(await adoptSource(sourceB)).toMatchObject({ kind: 'failed', reason: expect.stringContaining('directory flush failed') });
  expect(fs.readFileSync(live, 'utf8')).toBe(sourceA);
  expect(fs.readFileSync(path.join(home, 'install.json'))).toEqual(marker);
});
