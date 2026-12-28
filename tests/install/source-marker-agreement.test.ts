import { afterAll, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readInstallMarker } from '@myco/install/marker-reader.js';
import { publishAdoptedMarker, assertSourceAdoptionAllowed } from '@myco/install/adoption.js';
import { identifyLegacyExecutable } from '@myco/cli/cutover-executable.js';
import { run as remove } from '@myco/cli/remove.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-source-marker-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const sha = (bytes: string) => crypto.createHash('sha256').update(bytes).digest('hex');
const home = path.join(root, 'myco');
const binary = path.join(home, 'bin', 'myco');
const checkout = path.join(root, 'checkout');
const marker = () => ({ channel: 'stable', source: 'checkout', checkout, commit: 'a'.repeat(40),
  version: '0.0.0-dev+abcdef12.b1', binary_sha256: sha('source binary'), bin: binary, prerelease: true });
const sources = ['checkout', 'curl', 'npm'] as const;
const installedMarker = (source: typeof sources[number]) => source === 'checkout' ? marker() :
  { channel: 'stable', source, version: '2.0.0', binary_sha256: sha('source binary'), bin: binary, prerelease: false };
const writeMarker = (value: unknown) => { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'install.json'), JSON.stringify(value)); };

describe('source installation ownership', () => {
  it('records the installed binary after source and release adoption and keeps update preferences', () => {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    const preference = path.join(home, 'install-update.json');
    fs.writeFileSync(preference, '{"automaticUpdates":false}');
    for (const previousSource of sources) {
      writeMarker({ ...installedMarker(previousSource), version: previousSource === 'checkout' ? marker().version : 'stale', binary_sha256: '0'.repeat(64), extra: 'discard' });
      fs.writeFileSync(binary, 'new source binary');
      const source = publishAdoptedMarker(home, binary, '0.0.0-dev+fixture.b2', { kind: 'checkout', checkout, commit: 'b'.repeat(40) });
      fs.writeFileSync(binary, 'new release binary');
      const release = publishAdoptedMarker(home, binary, '2.0.1', { kind: 'release' });
      for (const adopted of [source, release]) {
        writeMarker(adopted);
        expect(readInstallMarker(home, true)).toEqual(adopted);
        expect(adopted.binary_sha256).toBe(sha(adopted.source === 'checkout' ? 'new source binary' : 'new release binary'));
        expect(adopted).not.toHaveProperty('extra');
      }
      expect(release.source).toBe('curl');
      expect(release).not.toHaveProperty('checkout');
      expect(release).not.toHaveProperty('commit');
      expect(fs.readFileSync(preference, 'utf8')).toBe('{"automaticUpdates":false}');
    }
  });

  it('refuses a mismatching checkout only for source adoption and accepts stale release records', () => {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, 'different bytes');
    writeMarker(marker());
    expect(() => assertSourceAdoptionAllowed(home, binary)).toThrow('Run `myco update`');
    expect(() => publishAdoptedMarker(home, binary, '2.0.1', { kind: 'release' })).not.toThrow();
    for (const source of ['curl', 'npm'] as const) {
      writeMarker({ ...installedMarker(source), version: 'stale', binary_sha256: '0'.repeat(64) });
      expect(() => assertSourceAdoptionAllowed(home, binary)).not.toThrow();
      const repaired = publishAdoptedMarker(home, binary, '2.0.1', { kind: 'release' });
      expect(repaired.source).toBe(source);
      expect(repaired.binary_sha256).toBe(sha('different bytes'));
    }
  });

  it('classifies only a hash-bound source binary as modern during cutover recovery', () => {
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, 'source binary');
    const unit = { executable: binary, home };
    for (const source of sources) {
      writeMarker(installedMarker(source));
      expect(identifyLegacyExecutable(unit).currentIs2).toBe(true);
    }
    writeMarker({ ...marker(), commit: 'short' });
    expect(identifyLegacyExecutable(unit).currentIs2).toBe(false);
    writeMarker({ ...marker(), binary_sha256: '0'.repeat(64) });
    expect(identifyLegacyExecutable(unit).currentIs2).toBe(false);
  });

  it('recognizes a checkout marker as dedicated-home purge ownership', async () => {
    const restore = bindSandboxChildHome(root);
    const previousExitCode = process.exitCode;
    const platform = recordingPlatform();
    const deps = { mycoHome: home, worker: { home: root, platform: 'darwin' as const, runner: platform.runner, binaryPath: binary } };
    try {
      for (const source of sources) {
        writeMarker(installedMarker(source));
        fs.mkdirSync(path.dirname(binary), { recursive: true });
        fs.writeFileSync(binary, 'source binary');
        await remove(['--purge', '--yes'], deps);
        expect(process.exitCode).not.toBe(1);
        expect(fs.existsSync(home)).toBe(false);
      }
      writeMarker({ ...marker(), commit: 'short' });
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.writeFileSync(binary, 'source binary');
      await expect(remove(['--purge', '--yes'], deps)).rejects.toThrow('not a Myco install marker');
      expect(fs.existsSync(binary)).toBe(true);
    } finally {
      restore();
      process.exitCode = previousExitCode;
    }
  });
});
