import { expect } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runnerUpdateStatePath, readRunnerUpdateState, runnerCurrentReleaseProbe, withRunnerUpdateState } from '@myco/runner/update.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { runRunnerUpdateHelper } from '@myco/runner/update-helper.js';

export const installGuardian = () => ({ unitFile: 'fixture', loaded: true, running: true, changed: true });
export const removeGuardian = () => {};
export const digest = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export const shellBinary = (file: string, version: string) => fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o755 });
const targetTriple = () => resolveTargetTriple(process.platform === 'darwin' ? 'darwin' : 'linux');
export const asset = assetName(targetTriple());
export const release = (version: string) => ({ tag_name: `myco/v${version}`, prerelease: version.includes('-'), assets: [
  { name: asset, browser_download_url: 'https://fixture.invalid/binary' },
  { name: 'SHA256SUMS', browser_download_url: 'https://fixture.invalid/sums' },
] });

export function runnerRelease(home: string, version: string) {
  const source = path.join(home, 'release');
  shellBinary(source, version);
  const sum = digest(source);
  const fetch = Object.assign(async () => Response.json([release(version)], { headers: { etag: 'fixture-etag' } }), { preconnect() {} });
  const stageDeps = {
    download: async (url: string, dest: string) => { if (url.endsWith('/binary')) fs.copyFileSync(source, dest); else fs.writeFileSync(dest, `${sum}  ${asset}\n`); },
    computeSha256: async (file: string) => digest(file),
  };
  const update = { fetch, stageDeps, targetTriple, probe: runnerCurrentReleaseProbe, installGuardian, removeGuardian, serviceInstalled: () => true };
  return { source, fetch, stageDeps, update };
}

export async function healthyLocal(f: { home: string; binaryPath: string }) {
  let running = true;
  await runRunnerUpdateHelper(runnerUpdateStatePath(f.home), {
    now: () => 2000, presence: () => 'absent', wait: async () => {},
    stop: () => { running = false; }, stopped: () => !running,
    start: () => {
      const tx = readRunnerUpdateState(f.home).transaction!;
      if (tx.taskOnly) throw new Error('expected a binary replacement');
      expect(JSON.parse(fs.readFileSync(path.join(f.home, 'install.json'), 'utf8'))).toMatchObject({
        source: tx.localCandidate ? 'checkout' : tx.installMarker.source === 'npm' ? 'npm' : 'curl',
        version: tx.toVersion, binary_sha256: digest(f.binaryPath),
      });
      running = true;
      withRunnerUpdateState(f.home, state => { state.transaction!.phase = 'healthy'; });
      return installGuardian();
    },
    probe: runnerCurrentReleaseProbe, removeGuardian,
  });
}

export async function withoutRunnerContact(home: string, duringTrial?: () => Promise<void>) {
  let clock = 0, running = true;
  await runRunnerUpdateHelper(runnerUpdateStatePath(home), {
    now: () => clock, presence: () => 'absent', probe: runnerCurrentReleaseProbe, removeGuardian,
    stop: () => { running = false; }, stopped: () => !running, start: () => { running = true; return installGuardian(); },
    wait: async () => {
      if (clock) throw new Error('runner health watch exceeded the contact deadline');
      await duringTrial?.();
      clock += 100_000;
    },
  });
}
