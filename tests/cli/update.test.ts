import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, type UpgradeDeps } from '@myco/cli/update.js';
import { placeExecutable } from '@myco/install/place-binary.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { publishAdoptedMarker } from '@myco/install/adoption.js';
import { readInstallMarker } from '@myco/install/marker-reader.js';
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
  process.exitCode = 0;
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
const place = (events: string[]) => (source: string, dest: string) => {
  events.push('adopt');
  placeExecutable(source, dest);
};
const installedBinary = (version: string) => {
  const binary = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, version);
};
/** A release that is downloaded and unpacked. */
const staged = (version: string) => async () => {
  const versionDir = path.join(home, 'staged');
  fs.mkdirSync(versionDir, { recursive: true });
  fs.writeFileSync(path.join(versionDir, process.platform === 'win32' ? 'myco.exe' : 'myco'), version);
  return { version, versionDir };
};
const refs = (version: string) => ({ targetVersion: version, assetName: 'myco-darwin-arm64', assetUrl: 'fixture', sha256sumsUrl: 'sums' });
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
      serverRelease: async () => undefined,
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
it('goes by the release a server answers now, not the older one its runner heard last, and never by an older answer', async () => {
  const [from, to, url] = ['2.0.0-alpha.2', '2.0.0-alpha.3', 'https://cloud.invalid'];
  await withRunnerLock(url, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: url, runnerId: 'one', name: 'mini', token: newRunnerBearer() }), home);
  const update = async (heard: string, answers: () => Promise<string | undefined>) => {
    installedBinary(from);
    withRunnerUpdateState(home, state => { state.servers = { [url]: { release: heard, schema: 1 } }; });
    await run([], { home, currentVersion: from, isMemberHome: () => false, runnerServiceInstalled: () => false, serverRelease: answers,
      fetchReleases: async () => [{ tag_name: `myco/v${to}`, prerelease: true, assets: releaseFiles() }], placeBinary: place([]),
      stageBinary: staged(to), probeVersion: file => fs.readFileSync(file, 'utf8') });
    return [fs.readFileSync(path.join(home, 'bin', 'myco'), 'utf8'), readRunnerUpdateState(home).servers![url]!.release];
  };
  expect(await update(from, async () => to)).toEqual([to, to]);
  expect(await update(from, async () => { throw new Error('offline'); })).toEqual([from, from]);
  expect(await update(to, async () => from)).toEqual([to, to]);
  // The runner hears the newer release while an answer from before it is on its way.
  expect(await update('2.0.0-alpha.1', async () => { withRunnerUpdateState(home, state => { state.servers![url]!.release = to; }); return from; })).toEqual([to, to]);
});

it('names the server update still to do only where the server does not already run the installed release', async () => {
  const to = '2.0.0-alpha.3', url = 'https://cloud.invalid', next = 'To update the Cloudflare server now';
  writeDeploymentRecord({ accountId: 'a'.repeat(32), workerName: 'w', databaseName: 'd', bucketName: 'b', versionId: null, deployedAt: '2026-10-10T00:00:00Z', url }, home);
  for (const [serving, told, heard] of [[to, false], ['2.0.0-alpha.2', true], [undefined, true], ['2.0.0-alpha.2', false, to], [undefined, false, to]] as const) {
    if (heard !== undefined) {
      await withRunnerLock(url, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: url, runnerId: 'one', name: 'mini', token: newRunnerBearer(), lastContactAt: Date.now() }), home);
      withRunnerUpdateState(home, state => { state.servers = { [url]: { release: heard, schema: 1 } }; });
    }
    installedBinary('2.0.0-alpha.2');
    output.length = 0;
    await run([], { home, currentVersion: '2.0.0-alpha.2', isMemberHome: () => false, runnerServiceInstalled: () => false, serverRelease: async () => serving,
      resolveRefs: async () => refs(to), placeBinary: place([]),
      stageBinary: staged(to), probeVersion: file => fs.readFileSync(file, 'utf8') });
    expect(output.join('\n')).toContain(`to ${to}`);
    expect(output.join('\n').includes(next), String(serving)).toBe(told);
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

const sourceVersion = '0.0.0-dev+fixture.b1';
const sourceCommit = 'a'.repeat(40);
const sourceArgs = () => ['--source-checkout', home, '--source-commit', sourceCommit];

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
