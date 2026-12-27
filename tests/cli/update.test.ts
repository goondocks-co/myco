import { claimSubsystem, SYMBIONT_CONFIG_SUBSYSTEM } from '@myco/member/subsystem-claim.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { readAutomaticUpdate } from '@myco/member/automatic-update-state.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, type UpgradeDeps } from '@myco/cli/update.js';
import { checkAutomaticUpdate } from '@myco/cli/doctor-member.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { run as alias } from '@myco/cli/upgrade.js';
import { placeExecutable } from '@myco/install/place-binary.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { publishAdoptedMarker } from '@myco/install/adoption.js';
import { readInstallMarker } from '@myco/install/marker-reader.js';
import { readUpdateNotice } from '@myco/upgrade/check-cache.js';
import { resolveMycoPackageCheck } from '@myco/upgrade/checker.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { globalFetchDouble } from '../helpers/global-fetch.js';
import { readRunnerUpdateState, withRunnerUpdateState } from '@myco/runner/update.js';
import { operatorState } from '@myco/runtime/operator-state.js';
import { newRunnerBearer, publishRunnerRecord, withRunnerLock, RUNNER_RECORD_VERSION } from '@myco/runner/runner-registry.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';
import { DEFAULT_LOCAL_RECORD, peekLocalPaths, writeLocalRecord } from '@myco/server/local.js';
import { writeDeploymentRecord } from '@myco/server/cloudflare.js';

/** The files of a release for one kind of machine: a test that names a machine gives its files, one that doesn't gives those of the machine that runs it. */
const releaseFiles = (triple = resolveTargetTriple()) => [assetName(triple), 'SHA256SUMS'].map(name => ({ name, browser_download_url: `https://fixture.invalid/${name}` }));

let network: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;
let exit: ReturnType<typeof spyOn<typeof process, 'exit'>>;
let home: string;
let restore: () => void;
let output: string[];
let log: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;
beforeEach(() => {
  exit = spyOn(process, 'exit').mockImplementation(code => { throw new Error(`process.exit(${code})`); });
  network = spyOn(globalThis, 'fetch').mockImplementation(globalFetchDouble(async input => {
    throw new Error(`Unexpected real network call: ${String(input)}`);
  }));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-command-'));
  restore = bindSandboxChildHome(home);
  output = [];
  log = spyOn(console, 'log').mockImplementation((...args) => { output.push(args.join(' ')); });
  error = spyOn(console, 'error').mockImplementation((...args) => { output.push(args.join(' ')); });
  writeInstallMarker(home, { channel: 'alpha', source: 'curl', bin: path.join(home, 'bin', 'myco') });
});
afterEach(() => {
  const calls = network.mock.calls.slice();
  network.mockRestore();
  exit.mockRestore();
  log.mockRestore(); error.mockRestore(); restore(); process.exitCode = 0;
  fs.rmSync(home, { recursive: true, force: true });
  expect(calls).toEqual([]);
});
const prepareStage = (events: string[]) => async () => {
  events.push('verify');
  const versionDir = path.join(home, 'release');
  fs.mkdirSync(versionDir, { recursive: true });
  fs.writeFileSync(path.join(versionDir, 'myco'), '2.0.0-alpha.3');
  fs.writeFileSync(path.join(versionDir, 'myco.exe'), '2.0.0-alpha.3');
  return { version: '2.0.0-alpha.3', versionDir };
};
const place = (events: string[]) => (source: string, dest: string) => {
  events.push('adopt');
  placeExecutable(source, dest);
};
const installedBinary = (version: string) => {
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, version);
};
const refs = (version: string) => ({ targetVersion: version, assetName: 'myco-darwin-arm64', assetUrl: 'fixture', sha256sumsUrl: 'sums' });
it('upgrade is exactly the update operation', () => { expect(alias).toBe(run); });
it('adopts before refreshing agents and tells a Deployment operator how to update it', async () => {
  // What a runner once learned of its server holds nothing back on a machine that is not one.
  withRunnerUpdateState(home, state => { state.servers = { 'https://former.invalid': { release: '2.0.0-alpha.1', schema: 1 } }; });
  installedBinary('2.0.0-alpha.2');
  writeLocalRecord(DEFAULT_LOCAL_RECORD, peekLocalPaths(home));
  writeDeploymentRecord({ accountId: 'fixture', workerName: 'worker', databaseName: 'db', bucketName: 'objects', versionId: 'v1', deployedAt: '2026-01-01' }, home);
  const stale = path.join(home, 'member', 'keep-current.json');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, JSON.stringify({ lastAttemptAt: 1_700_000_000_000, lastOutcome: { kind: 'already-current', version: '2.0.0-alpha.2', reason: "channel target 2.0.0-alpha.2 is older or outside 'alpha'; staying put" } }));
  const events: string[] = [];
  await run([], {
    home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => true,
    resolveRefs: async channel => { expect(channel).toBe('alpha'); return refs('2.0.0-alpha.3'); },
    stageBinary: prepareStage(events),
    placeBinary: place(events), probeVersion: file => fs.readFileSync(file, 'utf8'),
    refreshMember: async () => { events.push('refresh'); },
  });
  expect(events).toEqual(['verify', 'adopt', 'refresh']);
  expect(output.join('\n')).toContain('from 2.0.0-alpha.2 to 2.0.0-alpha.3 on channel alpha');
  expect(output).toContain('To update the local server now, run myco server update --target local.');
  expect(output).toContain('To update the Cloudflare server now, run myco server update --target cloudflare.');
  expect(output.join('\n')).toContain('Agents refreshed: yes.');
  expect(readUpdateNotice(home, '2.0.0-alpha.2')).toContain('myco update');
  const running = getPluginVersion();
  setPluginVersion('2.0.0-alpha.3');
  try {
    const detail = checkAutomaticUpdate(home).detail;
    expect(detail).toContain('updated to 2.0.0-alpha.3');
    expect(detail).not.toContain('2.0.0-alpha.2');
  } finally { setPluginVersion(running); }
});
it('records an installed update when a peer owns setup and token conversion fails', async () => {
  installedBinary('2.0.0-alpha.2');
  claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, path.join(home, 'peer'));
  writeDeploymentMembership({ serverUrl: 'https://broken.invalid', token: 'invalid', machineId: 'm', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  await run([], {
    home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => true, resolveRefs: async () => refs('2.0.0-alpha.3'),
    stageBinary: prepareStage([]), placeBinary: place([]), probeVersion: file => fs.readFileSync(file, 'utf8'),
  });
  expect(process.exitCode).toBe(1);
  expect(output.join(' ')).toContain('Agents refreshed: no (Could not upgrade 1');
  expect(readAutomaticUpdate(home)?.lastOutcome).toMatchObject({ kind: 'adopted', version: '2.0.0-alpha.3' });
});
it('refreshes an already current member and surfaces refresh failure with the exact recovery command', async () => {
  let refreshed = 0;
  const deps: UpgradeDeps = { home, currentVersion: '2.0.0-alpha.3', resolveRefs: async () => null, isMemberHome: () => true,
    refreshMember: async () => { refreshed++; throw new Error('timed out'); } };
  await run([], deps);
  expect(refreshed).toBe(1);
  expect(output.join('\n')).toContain('Agents refreshed: no (timed out). Next: myco member provision --refresh');
  expect(process.exitCode).toBe(1);
});
it('check reports only, never stages, adopts or refreshes, and stores a channel-scoped doctor check', async () => {
  const forbidden = async () => { throw new Error('check mutated the install'); };
  await run(['--check'], {
    home, currentVersion: '2.0.0-alpha.2', stageBinary: forbidden, placeBinary: forbidden, refreshMember: forbidden,
    checkFn: async () => ({ id: 'myco', display_name: 'Myco', package_name: '@goondocks/myco', installed: true, installed_version: '2.0.0-alpha.2',
      latest_version: '2.0.0-alpha.3', latest_stable: null, latest_beta: null, update_available: true, revert_available: false }),
  });
  expect(output.join('\n')).toContain('Agents refreshed: no (check only).');
  expect(readUpdateNotice(home, '2.0.0-alpha.2')).toContain('2.0.0-alpha.3');
  expect(readUpdateNotice(home, '2.0.0-alpha.3')).toBeNull();
  expect(readUpdateNotice(home, '2.0.0-alpha.2', Date.now() + 25 * 60 * 60 * 1000)).toBeNull();
});
it('a check and the update give one answer, in one set of words, where a server holds the release back', async () => {
  const [from, to, serverUrl] = ['2.0.0-alpha.2', '2.0.0-alpha.3', 'https://server.invalid'];
  installedBinary(from);
  withRunnerUpdateState(home, state => { state.servers = { [serverUrl]: { release: from, schema: 1, target: 'local' } }; });
  await withRunnerLock(serverUrl, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl, runnerId: 'one', name: 'mini', token: newRunnerBearer() }), home);
  const forbidden = async () => { throw new Error('a held release reached the install'); };
  const offered = [{ tag_name: `myco/v${to}`, prerelease: true, assets: releaseFiles() }];
  const said = async (...flags: string[]) => {
    output.length = 0;
    await run(flags, { home, currentVersion: from, isMemberHome: () => false, runnerServiceInstalled: () => false, probeVersion: file => fs.readFileSync(file, 'utf8'),
      fetch: globalFetchDouble(async () => Response.json(offered)), fetchReleases: async () => offered, stageBinary: forbidden, placeBinary: forbidden });
    return output.join('\n');
  };
  for (const flags of [[], [to]]) {
    const words = `Update the server first: run myco server update --target local on the machine that updates it. ${serverUrl} runs ${from}, so this machine can't take Myco ${to} yet. Then run myco update again.`;
    expect(await said(...flags)).toStartWith(words);
    expect(readUpdateNotice(home, from)).toBeNull();
    const checked = await said('--check', ...flags);
    expect(checked).toContain(words);
    expect(checked).not.toMatch(/Update available|to apply|up to date/);
    expect(readUpdateNotice(home, from)).toBeNull();
  }
  expect(await said('--check', '--ahead-of-server')).toContain('Run `myco update --ahead-of-server` to apply.');
  expect(readUpdateNotice(home, from), 'what only a person going ahead may install is advised to no one').toBeNull();
});
it('leaves out the server update only where a recent answer says the server has what is installed', async () => {
  const [from, installed, url] = ['2.0.0-alpha.2', '2.0.0-alpha.3', 'https://cloud.invalid'];
  writeDeploymentRecord({ accountId: 'fixture', workerName: 'worker', databaseName: 'db', bucketName: 'objects', versionId: 'v1', deployedAt: '2026-01-01', url }, home);
  withRunnerUpdateState(home, state => { state.servers = { [url]: { release: installed, schema: 1 } }; });
  const line = 'To update the Cloudflare server now, run myco server update --target cloudflare.';
  const record = { version: RUNNER_RECORD_VERSION, serverUrl: url, runnerId: 'one', name: 'mini', token: newRunnerBearer() } as const;
  const said = async (lastContactAt: number | undefined, queued: boolean) => {
    await withRunnerLock(url, lock => publishRunnerRecord(lock, { ...record, ...(lastContactAt === undefined ? {} : { lastContactAt }) }), home);
    withRunnerUpdateState(home, state => { state.requests = queued ? { [url]: { id: 'request', requestedAt: 1, manual: true } } : {}; });
    output.length = 0;
    installedBinary(from);
    await run([], { home, currentVersion: from, isMemberHome: () => false, runnerServiceInstalled: () => queued, runRunner: async () => true, resolveRefs: async () => refs(installed),
      stageBinary: prepareStage([]), placeBinary: place([]), probeVersion: file => fs.readFileSync(file, 'utf8') });
    return output.includes(line);
  };
  expect(await said(Date.now(), false)).toBe(false);
  expect(await said(Date.now() - 8 * 86_400_000, false), 'the server may have been put back since').toBe(true);
  expect(await said(undefined, false), 'a runner that never reached it knows nothing of it').toBe(true);
  expect(await said(Date.now(), true), 'the busy runner has yet to choose its release').toBe(true);
});
it('says which server moved and which still waits where the second of two is declined or fails', async () => {
  const [from, to, cloud, local] = ['2.0.0-alpha.2', '2.0.0-alpha.3', 'https://cloud.invalid', 'http://127.0.0.1:8787'];
  installedBinary(from);
  const held = { fingerprint: 'proof', generation: 'one', machineId: 'machine', memberId: 'owner', automaticPickup: true };
  fs.mkdirSync(path.join(home, 'server'), { recursive: true });
  for (const [kind, origin, at] of [['cloudflare', cloud, { account: 'a', database: 'd', databaseName: 'd', worker: 'w' }], ['local', local, { volume: '/fixture', deployment: 'local-one' }]] as const) {
    const { bindingFile } = operatorState(kind);
    fs.mkdirSync(path.dirname(bindingFile.file(home)), { recursive: true });
    bindingFile.write(home, { target: kind, origin, ...at, ...held } as Parameters<typeof bindingFile.write>[1]);
    await withRunnerLock(origin, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: origin, deploymentId: `${kind}-one`, runnerId: 'one', name: 'mini', token: newRunnerBearer() }), home);
  }
  const forbidden = async () => { throw new Error('a held release reached the install'); };
  const next = 'myco server update --target local, then myco update', standing = `${cloud} runs ${to} now. `;
  for (const [answer, text, code] of [
    ['n', `${standing}${local} was not updated, and this machine stays as it is. When you are ready, run ${next}.`, 0],
    ['y', `The server update did not finish: offline\n${standing}This machine stays as it is. Next: ${next}.`, 1],
  ] as const) {
    withRunnerUpdateState(home, state => { state.servers = { [cloud]: { release: '2.0.0-alpha.1', schema: 1 }, [local]: { release: from, schema: 1 } }; });
    output.length = 0;
    const asked: string[] = [];
    await run([], { home, currentVersion: from, isMemberHome: () => false, runnerServiceInstalled: () => false, stageBinary: forbidden, placeBinary: forbidden, probeVersion: file => fs.readFileSync(file, 'utf8'),
      fetchReleases: async () => [{ tag_name: `myco/v${to}`, prerelease: true, assets: releaseFiles() }],
      ask: async question => { asked.push(question); return asked.length === 1 ? 'y' : answer; },
      updateServer: async (_home, { target }) => { if (target === 'local') throw new Error('offline'); return to; } });
    expect(asked).toEqual([expect.stringContaining(cloud), expect.stringContaining(local)]);
    expect(output.join('\n')).toEndWith(text);
    expect(output.join('\n')).not.toContain('Nothing was changed');
    expect(Object.values(readRunnerUpdateState(home).servers!).map(({ release }) => release)).toEqual([to, from]);
    expect(process.exitCode).toBe(code);
    process.exitCode = 0;
  }
});
it('never stages an older channel-selected target', async () => {
  let staged = false;
  await run(['--channel', 'alpha'], {
    home, currentVersion: '2.0.0-alpha.3', isMemberHome: () => false, targetTriple: () => 'darwin-arm64',
    resolveRefs: async () => refs('2.0.0-alpha.1'),
    stageBinary: async () => { staged = true; throw new Error('downgrade reached staging'); },
  });
  expect(staged).toBe(false);
  expect(output.join('\n')).toContain('staying put');
  expect(output.join('\n'), 'the channel it follows already needs no word').not.toContain('This run uses');
});
it('a runner home delegates all selection flags to the idle-only runner path and never adopts directly', async () => {
  const collected: string[][] = [];
  for (const flags of [[], ['--check'], ['--channel', 'beta', '--target-version', '2.1.0-beta.1']]) {
    await run(flags, { home, currentVersion: '2.0.0-alpha.3',
      runnerRecords: () => [{ version: 1, serverUrl: 'https://fixture.invalid', runnerId: 'runner', name: 'fixture', token: 'fixture' }],
      runnerServiceInstalled: () => true,
      runRunner: async args => { collected.push([...args]); return true; },
      resolveRefs: async () => { throw new Error('runner bypassed its update owner'); },
      placeBinary: async () => { throw new Error('runner adopted outside idle boundary'); },
    });
  }
  expect(collected).toEqual([
    ['update', '--server', 'https://fixture.invalid'],
    ['update', '--server', 'https://fixture.invalid', '--check'],
    ['update', '--server', 'https://fixture.invalid', '--channel', 'beta', '--target-version', '2.1.0-beta.1'],
  ]);
});

for (const mode of ['registered-but-uninstalled member', 'foreground-only runner']) it(`updates the binary on a ${mode} without delegating to a missing service`, async () => {
  installedBinary('2.0.0-alpha.2');
  const events: string[] = [];
  await run([], {
    home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => mode.includes('member'),
    runnerRecords: () => [{ version: 1, serverUrl: 'https://fixture.invalid', runnerId: 'runner', name: 'fixture', token: 'fixture' }],
    runRunner: async () => { throw new Error('uninstalled service delegated'); },
    resolveRefs: async () => refs('2.0.0-alpha.3'),
    stageBinary: prepareStage(events),
    placeBinary: place(events), probeVersion: file => fs.readFileSync(file, 'utf8'),
    refreshMember: async () => { events.push('refresh'); },
  });
  expect(events).toEqual(mode.includes('member') ? ['verify', 'adopt', 'refresh'] : ['verify', 'adopt']);
  expect(output.join('\n')).toContain('from 2.0.0-alpha.2 to 2.0.0-alpha.3 on channel alpha');
  expect(output.join('\n')).toContain(mode.includes('member') ? 'Agents refreshed: yes.' : 'Agents refreshed: no (this home is not a member machine).');
});
it('targeted and other-channel checks preserve the recorded-channel doctor notice', async () => {
  const { recordUpdateCheck, CACHE_FILENAME } = await import('@myco/upgrade/check-cache.js');
  recordUpdateCheck(home, 'alpha', '2.0.0-alpha.1', '2.0.0-alpha.3');
  const before = fs.readFileSync(path.join(home, CACHE_FILENAME), 'utf8');
  await run(['--check', '--target-version', '2.0.0-alpha.2'], {
    home, currentVersion: '2.0.0-alpha.1', targetTriple: () => 'darwin-arm64',
    fetchReleases: async () => ['2.0.0-alpha.5', '2.0.0-alpha.2'].map(version => ({ tag_name: `myco/v${version}`, prerelease: true, assets: releaseFiles('darwin-arm64') })),
  });
  expect(output.join('\n'), 'the version asked for, not the newest').toContain('from 2.0.0-alpha.1 to 2.0.0-alpha.2 on channel alpha');
  recordUpdateCheck(home, 'beta', '2.0.0-alpha.1', '2.0.0-beta.1');
  expect(fs.readFileSync(path.join(home, CACHE_FILENAME), 'utf8')).toBe(before);
  expect(readUpdateNotice(home, '2.0.0-alpha.1')).toContain('2.0.0-alpha.3');
});

it('resolves an unmarked home channel from that home and preserves it in override check instructions', async () => {
  const { effectiveUpdateChannel } = await import('@myco/upgrade/check-cache.js');
  const unmarked = path.join(home, 'unmarked'); fs.mkdirSync(unmarked);
  fs.writeFileSync(path.join(unmarked, 'config.yaml'), 'daemon:\n  update_channel: beta\n');
  expect(effectiveUpdateChannel(unmarked)).toBe('beta');
  await run(['--check', '--channel', 'beta', '--target-version', '2.0.0-beta.1'], {
    home, currentVersion: '2.0.0-alpha.1', targetTriple: () => 'darwin-arm64',
    fetchReleases: async () => [{ tag_name: 'myco/v2.0.0-beta.1', prerelease: true, assets: releaseFiles('darwin-arm64') }],
  });
  expect(output.join('\n')).toContain('myco update --target-version 2.0.0-beta.1 --channel beta');
  expect(output[0]).toBe('This run uses the beta channel. The machine still follows alpha. To keep beta, run `myco config set update.channel beta`.');
});

it('skip-binary on a runner host still blocks agent refresh while an update is pending', async () => {
  const { runnerUpdateStatePath } = await import('@myco/runner/update.js');
  const file = runnerUpdateStatePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, nextCheckAt: 0, lastCheckAt: null, latestVersion: null, failures: 0, requests: { fixture: { id: 'fixture', requestedAt: Date.now() } } }));
  let refreshed = false;
  await run(['--skip-binary'], {
    home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => true,
    runnerRecords: () => [{ version: 1, serverUrl: 'https://fixture.invalid', runnerId: 'runner', name: 'fixture', token: 'fixture' }],
    runnerServiceInstalled: () => true,
    runRunner: async () => { throw new Error('skip requested a runner update'); },
    refreshMember: async () => { refreshed = true; },
  });
  expect(refreshed).toBe(false);
  expect(output.join('\n')).toContain('binary update skipped (--skip-binary requested)');
  expect(output.join('\n')).toContain('Agents refreshed: not yet (runner update pending). Agents this home set up refresh by themselves');
});

it('names retained update directories in the cleanup outcome', async () => {
  const events: string[] = [];
  await run([], {
    home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => false,
    resolveRefs: async () => refs('2.0.0-alpha.3'), stageBinary: prepareStage(events),
    placeBinary: place(events), probeVersion: file => fs.readFileSync(file, 'utf8'),
    fs: { ...fs, rmSync: (file, options) => {
      if (String(file).includes('.myco-update-')) throw new Error('cleanup blocked');
      fs.rmSync(file, options);
    } },
  });
  expect(output.join('\n')).toContain('Update files were kept at');
  expect(output.join('\n')).toContain('.myco-update-');
  expect(output.join('\n')).toContain('cleanup blocked');
  expect(output.join('\n')).not.toContain('An earlier version');
  expect(process.exitCode ?? 0).toBe(0);
});

const sourceVersion = '0.0.0-dev+fixture.b1';
const sourceCommit = 'a'.repeat(40);
const sourceArgs = () => ['--source-checkout', home, '--source-commit', sourceCommit];

it('adopts the running source candidate before refreshing member setup', async () => {
  const candidate = path.join(home, 'source-candidate');
  fs.writeFileSync(candidate, sourceVersion);
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '2.0.0-alpha.2');
  const events: string[] = [];
  await run(sourceArgs(), {
    home, currentVersion: sourceVersion, sourceBinary: candidate, isMemberHome: () => true,
    probeVersion: file => fs.readFileSync(file, 'utf8'), placeBinary: place(events),
    resolveRefs: async () => { throw new Error('source intent resolved a release'); },
    refreshMember: async () => { events.push('refresh'); },
  });
  expect(events).toEqual(['adopt', 'refresh']);
  expect(readInstallMarker(home, true)).toMatchObject({ source: 'checkout', checkout: home, commit: sourceCommit, version: sourceVersion });
  expect(output.join('\n')).toContain(`from 2.0.0-alpha.2 to ${sourceVersion} (source build)`);
  expect(output.join('\n')).not.toContain('on channel');
  expect(output.join('\n')).toContain('Agents refreshed: yes.');
});

it('routes a source candidate through the installed runner owner', async () => {
  writeLocalRecord(DEFAULT_LOCAL_RECORD, peekLocalPaths(home));
  const candidate = path.join(home, 'candidate');
  const { withRunnerUpdateState } = await import('@myco/runner/update.js');
  let queued = false;
  await run(sourceArgs(), {
    home, currentVersion: sourceVersion, sourceBinary: candidate,
    runnerRecords: () => [{ version: 1, serverUrl: 'https://fixture.invalid', runnerId: 'runner', name: 'fixture', token: 'fixture' }],
    runnerServiceInstalled: () => true,
    runRunner: async (args, deps) => {
      expect(args).toEqual(['update', '--server', 'https://fixture.invalid']);
      expect(deps?.sourceArtifact).toEqual({ binaryPath: candidate, version: sourceVersion, checkout: home, commit: sourceCommit });
      queued = true;
      withRunnerUpdateState(home, state => {
        state.requests = { fixture: { id: 'fixture', requestedAt: Date.now() } };
      });
      deps?.stdout?.('Myco: source replacement queued; waiting for the runner to become idle');
      return true;
    },
    placeBinary: () => { throw new Error('source candidate bypassed runner'); },
  });
  expect(queued).toBe(true);
  expect(output.join('\n')).toContain('source replacement queued');
  expect(output.join('\n')).toContain('Agents refreshed: no (this home is not a member machine). Next: myco runner status');
  expect(output.join('\n')).toContain('To update the local server now, run myco server update --target local.');
});

it('refuses incomplete or conflicting source intents before updating', async () => {
  for (const args of [
    ['--source-checkout', home], ['--source-commit', sourceCommit],
    ...[['--check'], ['--skip-binary'], ['--channel', 'alpha'], ['--automatic', 'off'], ['2.0.0-alpha.3'], ['--target-version', '2.0.0-alpha.3']].map(flags => [...sourceArgs(), ...flags]),
  ]) {
    await expect(run(args, { home, currentVersion: sourceVersion })).rejects.toThrow('myco update:');
  }
  for (const [checkout, commit, version] of [['relative', sourceCommit, sourceVersion], [home, 'short', sourceVersion], [home, sourceCommit, '2.0.0']]) {
    await expect(run(['--source-checkout', checkout!, '--source-commit', commit!], { home, currentVersion: version })).rejects.toThrow('Source adoption requires');
  }
});

it('replaces a source build with a release on plain update and announces the switch', async () => {
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, sourceVersion);
  publishAdoptedMarker(home, binary, sourceVersion, { kind: 'checkout', checkout: home, commit: sourceCommit });
  const events: string[] = [];
  await run([], {
    home, currentVersion: sourceVersion, isMemberHome: () => false,
    resolveRefs: async () => refs('2.0.0-alpha.3'), stageBinary: prepareStage(events),
    probeVersion: file => fs.readFileSync(file, 'utf8'), placeBinary: place(events),
  });
  expect(events).toEqual(['verify', 'adopt']);
  expect(output.join('\n')).toContain('Replacing this source build with the selected channel release.');
  expect(readInstallMarker(home, true)).toMatchObject({ source: 'curl', version: '2.0.0-alpha.3' });
  expect(readInstallMarker(home, true)).not.toHaveProperty('checkout');
});

it('checks a source build for the release without announcing replacement or changing provenance', async () => {
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, sourceVersion);
  publishAdoptedMarker(home, binary, sourceVersion, { kind: 'checkout', checkout: home, commit: sourceCommit });
  const marker = fs.readFileSync(path.join(home, 'install.json'), 'utf8');
  await run(['--check'], { home, currentVersion: sourceVersion,
    checkFn: async (current, channel, installed) => {
      expect(current).toBe(sourceVersion);
      return resolveMycoPackageCheck(current, channel, installed, globalFetchDouble(async () => Response.json(['1.4.99', '2.0.0-alpha.3'].map(version => ({
        tag_name: `myco/v${version}`, prerelease: version.includes('-'), assets: [{ name: assetName(resolveTargetTriple()) }, { name: 'SHA256SUMS' }],
      })))));
    },
  });
  expect(output.join('\n')).toContain('Update available:');
  expect(output.join('\n')).toContain(`from ${sourceVersion} to 2.0.0-alpha.3`);
  expect(output.join('\n')).not.toContain('1.4.99');
  expect(output.join('\n')).not.toContain('Replacing this source build');
  expect(fs.readFileSync(path.join(home, 'install.json'), 'utf8')).toBe(marker);
});

it('keeps adopted source provenance on refresh failure and retries setup without another binary switch', async () => {
  const candidate = path.join(home, 'partial-source');
  fs.writeFileSync(candidate, sourceVersion);
  const events: string[] = [];
  let refreshes = 0;
  const deps: UpgradeDeps = {
    home, currentVersion: sourceVersion, sourceBinary: candidate, isMemberHome: () => true,
    probeVersion: file => fs.readFileSync(file, 'utf8'), placeBinary: place(events),
    refreshMember: async () => { if (++refreshes === 1) throw new Error('setup refused'); },
  };
  await run(sourceArgs(), deps);
  expect(process.exitCode).toBe(1);
  expect(readInstallMarker(home, true)).toMatchObject({ source: 'checkout', version: sourceVersion });
  expect(output.join('\n')).toContain('Agents refreshed: no (setup refused). Next: myco member provision --refresh');
  process.exitCode = 0;
  await run(['--skip-binary'], deps);
  expect(events).toEqual(['adopt']);
  expect(refreshes).toBe(2);
  expect(output.join('\n')).toContain('Agents refreshed: yes.');
});

it('fails an explicit source install refused by a retained runtime command pin without refreshing agents', async () => {
  const candidate = path.join(home, 'source-candidate');
  fs.writeFileSync(candidate, sourceVersion);
  const pin = path.join(home, 'runtime.command');
  fs.writeFileSync(pin, path.join(home, 'another-binary') + '\n', { mode: 0o600 });
  let refreshed = false;
  await run(sourceArgs(), { home, cwd: home, currentVersion: sourceVersion, sourceBinary: candidate,
    isMemberHome: () => true, refreshMember: async () => { refreshed = true; } });
  expect(process.exitCode).toBe(1);
  expect(output.join('\n')).toContain('runtime pin selects another binary');
  expect(refreshed).toBe(false);
  expect(fs.readFileSync(pin, 'utf8')).toBe(path.join(home, 'another-binary') + '\n');
  expect(readInstallMarker(home, true)?.source).toBe('curl');
});

it('prints setup after the first source install into a home without membership', async () => {
  fs.rmSync(path.join(home, 'install.json'));
  const candidate = path.join(home, 'first-source');
  fs.writeFileSync(candidate, sourceVersion);
  await run(sourceArgs(), {
    home, currentVersion: sourceVersion, sourceBinary: candidate, isMemberHome: () => false,
    probeVersion: file => fs.readFileSync(file, 'utf8'), placeBinary: place([]),
  });
  expect(readInstallMarker(home, true)).toMatchObject({ source: 'checkout', version: sourceVersion });
  expect(output.join('\n')).toContain(`Installed ${sourceVersion} (source build)`);
  expect(output.join('\n')).not.toContain('from ');
  expect(output.join('\n')).toContain('Next: myco setup');
});


it('keeps a source build when stable has no eligible 2.x release and explains channel selection', async () => {
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, sourceVersion);
  writeInstallMarker(home, { channel: 'stable', source: 'curl', bin: binary });
  publishAdoptedMarker(home, binary, sourceVersion, { kind: 'checkout', checkout: home, commit: sourceCommit });
  const before = fs.readFileSync(path.join(home, 'install.json'));
  await run([], {
    home, currentVersion: sourceVersion, isMemberHome: () => false,
    fetch: globalFetchDouble(async () => Response.json([{ tag_name: 'myco/v1.4.99', prerelease: false, assets: [] },
      { tag_name: 'myco/v2.0.0-alpha.3', prerelease: true, assets: [{ name: assetName(resolveTargetTriple()) }, { name: 'SHA256SUMS' }] }])),
    probeVersion: file => fs.readFileSync(file, 'utf8'),
    stageBinary: async () => { throw new Error('ineligible release reached staging'); },
  });
  expect(output.join('\n')).toContain(`kept source build ${sourceVersion}`);
  expect(output.join('\n')).toContain('myco update --channel alpha');
  expect(output.join('\n')).not.toContain('Replacing this source build');
  expect(fs.readFileSync(path.join(home, 'install.json'))).toEqual(before);
  expect(fs.readFileSync(binary, 'utf8')).toBe(sourceVersion);
});

it('does not announce source replacement when preparing a release fails', async () => {
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, sourceVersion);
  publishAdoptedMarker(home, binary, sourceVersion, { kind: 'checkout', checkout: home, commit: sourceCommit });
  await run([], { home, currentVersion: sourceVersion, isMemberHome: () => false,
    resolveRefs: async () => refs('2.0.0-alpha.3'), probeVersion: file => fs.readFileSync(file, 'utf8'),
    stageBinary: async () => ({ error: 'download failed' }),
  });
  expect(output.join('\n')).toContain('download failed');
  expect(output.join('\n')).not.toContain('Replacing this source build');
  expect(process.exitCode).toBe(1);
});

for (const args of [[], ['--target-version', '2.0.0-alpha.3'], ['--check'], ['--check', '--target-version', '2.0.0-alpha.3']]) {
  it(`uses the injected fetch for release selection: ${args.join(' ') || 'channel update'}`, async () => {
    let requests = 0;
    installedBinary('2.0.0-alpha.2');
    await run(args, {
      home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => false,
      fetch: async () => {
        requests++;
        return Response.json([{ tag_name: 'myco/v2.0.0-alpha.3', prerelease: true, assets: [
          { name: assetName(resolveTargetTriple()), browser_download_url: 'fixture' },
          { name: 'SHA256SUMS', browser_download_url: 'sums' },
        ] }]);
      },
      stageBinary: prepareStage([]), placeBinary: place([]), probeVersion: file => fs.readFileSync(file, 'utf8'),
    });
    expect(requests).toBe(1);
    expect(process.exitCode ?? 0).toBe(0);
    expect(output.join('\n')).toContain('from 2.0.0-alpha.2 to 2.0.0-alpha.3');
  });
}

it('uses the injected release list for channel selection', async () => {
  let requests = 0;
  await run([], {
    home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => false,
    fetchReleases: async () => { requests++; return []; },
  });
  expect(requests).toBe(1);
  expect(process.exitCode ?? 0).toBe(0);
  expect(output.join('\n')).toContain('no newer eligible release');
});

it('updates npm-origin 2.x alphas through GitHub resolution and guarded adoption without package files', async () => {
  installedBinary('2.0.0-alpha.12');
  const binary = path.join(home, 'bin', 'myco');
  writeInstallMarker(home, { source: 'npm', channel: 'alpha', bin: binary });
  const events: string[] = [];
  const urls: string[] = [];
  const target = '2.0.0-alpha.13';
  const triple = resolveTargetTriple();
  const name = assetName(triple);
  await run([], {
    home, currentVersion: '2.0.0-alpha.12', isMemberHome: () => true,
    fetch: async input => {
      urls.push(String(input));
      expect(String(input)).toStartWith('https://api.github.com/repos/goondocks-co/myco/releases');
      return Response.json([{ tag_name: `myco/v${target}`, prerelease: true, assets: [
        { name, browser_download_url: `https://github.com/goondocks-co/myco/releases/download/myco/v${target}/${name}` },
        { name: 'SHA256SUMS', browser_download_url: 'https://github.com/goondocks-co/myco/releases/download/sums' },
      ] }]);
    },
    stageBinary: async ({ refs }) => {
      expect(refs.assetUrl).toStartWith('https://github.com/goondocks-co/myco/releases/download/');
      expect(refs.sha256sumsUrl).toEndWith('/sums');
      const directory = path.join(home, 'verified');
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, process.platform === 'win32' ? 'myco.exe' : 'myco'), target);
      events.push('verified GitHub asset');
      return { version: target, versionDir: directory };
    },
    placeBinary: place(events), probeVersion: file => fs.readFileSync(file, 'utf8'),
    refreshMember: async () => { events.push('refresh'); },
  });
  expect(urls).toHaveLength(1);
  expect(events).toEqual(['verified GitHub asset', 'adopt', 'refresh']);
  expect(fs.readFileSync(binary, 'utf8')).toBe(target);
  expect(output.join('\n')).toContain(`from 2.0.0-alpha.12 to ${target}`);
});

it('applies dashboard update settings to the next updater check and retains a later local command', async () => {
  const { cacheMachineSettings, machineSettingsHeaders } = await import('@myco/member/machine-settings.js');
  const { updateBinary } = await import('@myco/upgrade/guarded-binary.js');
  const { run: config } = await import('@myco/cli/member-config.js');
  const { MACHINE_UPDATE_HEADER } = await import('@goondocks/myco-shared/member-protocol');
  const mycoHome = path.join(home, '.myco');
  fs.mkdirSync(mycoHome, { recursive: true });
  writeInstallMarker(mycoHome, { channel: 'alpha', source: 'curl', bin: path.join(mycoHome, 'bin', 'myco') });
  const updateRequests = {
    'update.channel': { id: crypto.randomUUID(), value: 'beta' },
    'update.automatic': { id: crypto.randomUUID(), value: false },
  };
  const answer = { leaves: {}, updateRequests };
  cacheMachineSettings('https://settings.example', answer, mycoHome);
  const channels: string[] = [];
  const check = () => updateBinary('automatic', {}, {
    home: mycoHome, currentVersion: '2.0.0-alpha.1', cwd: home,
    resolveRefs: async channel => { channels.push(channel); return null; },
  });
  expect(await check()).toMatchObject({ kind: 'skipped', reason: 'automatic updates are turned off' });
  await run(['--automatic', 'on'], { home: mycoHome });
  expect(await check()).toMatchObject({ kind: 'already-current' });
  expect(channels).toEqual(['beta']);
  expect(await config(['set', 'update.channel', 'stable'], 'registry', { mycoHome })).toBe(true);
  const { machineSettingsPath } = await import('@myco/member/registry.js');
  fs.rmSync(machineSettingsPath('https://settings.example', mycoHome));
  cacheMachineSettings('https://settings.example', answer, mycoHome);
  expect(await check()).toMatchObject({ kind: 'already-current' });
  expect(channels).toEqual(['beta', 'stable']);
  expect(JSON.parse(machineSettingsHeaders('https://settings.example', mycoHome)[MACHINE_UPDATE_HEADER]!)).toMatchObject({ values: { 'update.channel': 'stable', 'update.automatic': true } });
});

it('keeps later local commands when older dashboard preferences are still waiting', async () => {
  const { cacheMachineSettings, machineSettingsHeaders } = await import('@myco/member/machine-settings.js');
  const { run: config } = await import('@myco/cli/member-config.js');
  const { effectiveUpdateChannel } = await import('@myco/upgrade/check-cache.js');
  const { automaticUpdatesEnabled } = await import('@myco/install/marker-reader.js');
  const { MACHINE_UPDATE_HEADER } = await import('@goondocks/myco-shared/member-protocol');
  const requests = {
    'update.channel': { id: crypto.randomUUID(), value: 'beta', savedAt: Date.now() - 1 },
    'update.automatic': { id: crypto.randomUUID(), value: true, savedAt: Date.now() - 1 },
  };
  await run(['--automatic', 'off'], { home });
  expect(await config(['set', 'update.channel', 'stable'], 'registry', { mycoHome: home })).toBe(true);
  cacheMachineSettings('https://settings.example', { leaves: {}, updateRequests: requests }, home);
  expect(effectiveUpdateChannel(home)).toBe('stable');
  expect(automaticUpdatesEnabled(home)).toBe(false);
  expect(JSON.parse(machineSettingsHeaders('https://settings.example', home)[MACHINE_UPDATE_HEADER]!)).toMatchObject({
    values: { 'update.channel': 'stable', 'update.automatic': false }, requests,
  });
});

it('checks the marker channel when the installation preferences are damaged and reports their error', async () => {
  const { updateBinary } = await import('@myco/upgrade/guarded-binary.js');
  const { readUpdateChannelPreference } = await import('@myco/install/marker-reader.js');
  fs.writeFileSync(path.join(home, 'install-update.json'), '{');
  let selected: string | null = null;
  expect(await updateBinary('manual', {}, { home, cwd: home, currentVersion: '2.0.0-alpha.1',
    resolveRefs: async channel => { selected = channel; return null; },
  })).toMatchObject({ kind: 'already-current' });
  expect<string | null>(selected).toBe('alpha');
  expect(readUpdateChannelPreference(home)).toMatchObject({ channel: null, error: expect.any(String) });
});

it('repairs a non-object preference file through the local channel command', async () => {
  const { run: config } = await import('@myco/cli/member-config.js');
  const { readUpdateChannelPreference } = await import('@myco/install/marker-reader.js');
  fs.writeFileSync(path.join(home, 'install-update.json'), 'null');
  expect(await config(['set', 'update.channel', 'stable'], 'registry', { mycoHome: home })).toBe(true);
  expect(readUpdateChannelPreference(home)).toEqual({ channel: 'stable' });
});
