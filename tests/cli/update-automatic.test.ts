import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, UPDATE_HELP, type UpgradeDeps } from '@myco/cli/update.js';
import { readAutomaticUpdatePreference } from '@myco/install/marker-reader.js';
import { readInstallMarker, writeInstallMarker } from '@myco/install/managed-binary.js';
import { attemptAutomaticUpdate, readAutomaticUpdate } from '@myco/member/automatic-update-state.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

const originalVersion = getPluginVersion();
let root: string;
let home: string;
let restore: () => void;
let output: string[];
let log: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
const markerFile = () => path.join(home, 'install.json');
const preferenceFile = () => path.join(home, 'install-update.json');
beforeEach(() => {
  setPluginVersion('2.0.0-alpha.3');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-automatic-'));
  restore = bindSandboxChildHome(root);
  home = path.join(root, '.myco');
  writeInstallMarker(home, { channel: 'alpha', source: 'curl', bin: path.join(home, 'bin', process.platform === 'win32' ? 'myco.exe' : 'myco') });
  output = [];
  log = spyOn(console, 'log').mockImplementation((...args) => { output.push(args.join(' ')); });
  error = spyOn(console, 'error').mockImplementation((...args) => { output.push(args.join(' ')); });
});
afterEach(() => {
  setPluginVersion(originalVersion);
  log.mockRestore(); error.mockRestore(); restore(); process.exitCode = 0;
  fs.rmSync(root, { recursive: true, force: true });
});
const forbidden = () => { throw new Error('setting command performed update work'); };
const deps = (): UpgradeDeps => ({
  home, cwd: root, currentVersion: '2.0.0-alpha.3', runnerRecords: () => [], runnerServiceInstalled: forbidden,
  resolveRefs: forbidden, stageBinary: forbidden, checkFn: forbidden, refreshMember: forbidden,
});

it('persists off and on beside the channel without running any update or refresh', async () => {
  const before = readInstallMarker(home, true)!;
  for (const automatic of ['off', 'on']) {
    await run(['--automatic', automatic], deps());
    expect(readInstallMarker(home, true)).toEqual(before);
    expect(readAutomaticUpdatePreference(home)).toEqual({ enabled: automatic === 'on' });
    expect(output.at(-1)).toBe(`Automatic updates are turned ${automatic}.`);
  }
  expect(UPDATE_HELP).toContain('--automatic <off|on>');
});

it('keeps a saved preference when another marker publication updates the installation', async () => {
  await run(['--automatic', 'off'], deps());
  const snapshot = readInstallMarker(home, true)!;
  writeInstallMarker(home, { ...snapshot, channel: 'beta' });
  fs.writeFileSync(markerFile(), '{broken');
  writeInstallMarker(home, { ...snapshot, channel: 'beta' });
  expect(readAutomaticUpdatePreference(home)).toEqual({ enabled: false });
  expect(readInstallMarker(home, true)?.channel).toBe('beta');
});

it('turning on makes the very next pass due even after a fresh skipped attempt', async () => {
  const now = () => 1_000_000;
  await run(['--automatic', 'off'], deps());
  await attemptAutomaticUpdate(home, now, async () => ({ kind: 'skipped', reason: 'automatic updates are turned off' }));
  expect(readAutomaticUpdate(home)?.lastAttemptAt).toBe(now());
  await run(['--automatic', 'on'], deps());
  let attempts = 0;
  const outcome = await attemptAutomaticUpdate(home, now, async () => {
    attempts++;
    return { kind: 'already-current', version: '2.0.0-alpha.3', reason: 'current' };
  });
  expect(attempts).toBe(1);
  expect(outcome?.lastOutcome.kind).toBe('already-current');
});

it('turning on refuses without writing while the helper holds the attempt lease', async () => {
  const now = () => 1_000_000;
  await run(['--automatic', 'off'], deps());
  await attemptAutomaticUpdate(home, now, async () => ({ kind: 'skipped', reason: 'automatic updates are turned off' }));
  const state = path.join(home, 'member', 'keep-current.json');
  const previousState = fs.readFileSync(state);
  const previousPreference = fs.readFileSync(preferenceFile());
  const held = LifecycleLock.acquire(`${state}.lock`);
  expect(held.acquired).toBe(true);
  if (!held.acquired) throw new Error('fixture could not hold the helper lease');
  try {
    await expect(run(['--automatic', 'on'], { ...deps(), automaticUpdateWaitMs: 0 })).rejects.toThrow('An automatic update is running; try again when it finishes.');
    expect(fs.readFileSync(state)).toEqual(previousState);
    expect(fs.readFileSync(preferenceFile())).toEqual(previousPreference);
  } finally { held.lock.release(); }
  await run(['--automatic', 'on'], deps());
  expect((await attemptAutomaticUpdate(home, now, async () => ({ kind: 'already-current', version: '2.0.0-alpha.3', reason: 'current' })))?.lastOutcome.kind).toBe('already-current');
});
