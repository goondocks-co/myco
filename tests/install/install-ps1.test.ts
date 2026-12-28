/** The Windows installer's real classification and release selection, with fixture GitHub responses. */
import { afterAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { beforeGa, PWSH, release, removeInstallRoot, select } from './install-ps1-fixture.js';

afterAll(() => removeInstallRoot());

describe('the Windows installer', () => {

  it.skipIf(PWSH === '')('preserves unknown binaries, member homes, cutovers, links and empty files without selecting 1.x', () => {
    for (const state of [undefined, 'member', 'cutover', 'symlink', 'empty', 'vault'] as const) {
      const run = select(beforeGa, { current: '2.0.0-alpha.1', evidence: 'unknown', state, install: process.platform === 'win32' ? undefined : '1.4.9' });
      expect(run.status).not.toBe(0);
      expect(run.out).toContain(`unclassifiable binary`);
      expect(run.out).toContain(run.exe);
      expect(run.out).toContain('--replace-1.4');
      expect(run.out).toContain('https://myco.sh/install.');
      expect(run.out).not.toContain('Found: myco/v1.');
      expect(fs.readFileSync(run.exe)).toEqual(run.before!);
      expect(fs.lstatSync(run.exe).isSymbolicLink()).toBe(state === 'symlink');
      if (state === 'symlink') expect(fs.readlinkSync(run.exe)).toBe(run.linkBefore!);
    }
  });

  it.skipIf(PWSH === '')('never selects 1.x in a member or cutover home even with positive 1.x evidence', () => {
    for (const state of ['member', 'cutover'] as const) {
      const run = select(beforeGa, { current: '1.4.8', state });
      expect(run.status).not.toBe(0);
      expect(run.out).not.toContain('Found: myco/v1.');
      expect(fs.readFileSync(run.exe)).toEqual(run.before!);
    }
  });

  it.skipIf(PWSH === '' || process.platform === 'win32')('launch checks isolate every configuration home under the probe home', () => {
    const run = select(beforeGa, { install: '2.0.0-beta.2', probe: true });
    expect(run.status).toBe(0);
    const homes = Object.fromEntries(fs.readFileSync(path.join(run.home, 'probe-env.log'), 'utf8').trim().split('\n').map(line => line.split('=')));
    expect(homes.HOME).toStartWith(path.join(run.home, 'bin/.myco-install-'));
    expect(path.basename(homes.HOME!)).toBe('probe-home');
    for (const key of ['HOME', 'MYCO_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
      const relative = path.relative(homes.HOME!, homes[key]!);
      expect(homes[key]).not.toBe('');
      expect(relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))).toBe(true);
    }
  });

  it.skipIf(PWSH === '')('a stale 1.4 marker cannot downgrade the live 2.x binary', () => {
    const run = select([...beforeGa, release('2.0.0')], { current: '2.0.0-beta.2', stale: true });
    expect(run.status).toBe(0);
    expect(run.out).toContain('Found: myco/v2.0.0');
    expect(run.out).not.toContain('Found: myco/v1.');
    const beforeStable = select(beforeGa, { current: '2.0.0-beta.2', stale: true, install: process.platform === 'win32' ? undefined : '2.0.0-beta.2' });
    expect(beforeStable.status).toBe(0);
    expect(beforeStable.out).toContain('Found: myco/v2.0.0-beta.2');
    if (process.platform !== 'win32') expect(JSON.parse(fs.readFileSync(path.join(beforeStable.mycoHome, 'install.json'), 'utf8')).channel).toBe('beta');
  });


  it.skipIf(PWSH === '' || process.platform === 'win32')('never publishes a truncated Windows preservation copy into a slot', () => {
    const run = select(beforeGa, { current: '1.4.8', replace: true, install: '2.0.0-beta.2', truncatePreserve: true });
    expect(run.status).not.toBe(0); expect(run.out).toContain('does not match');
    expect(fs.readFileSync(run.exe)).toEqual(run.before!);
    expect(fs.existsSync(path.join(path.dirname(run.exe), 'versions', '1.4.8', 'myco.exe'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(run.exe), 'versions', '2.0.0-beta.2'))).toBe(false);
  });

  it.skipIf(PWSH === '' || process.platform === 'win32')('keeps the Windows copy and installation if publishing its record fails', () => {
    const run = select(beforeGa, { current: '1.4.8', replace: true, install: '2.0.0-beta.2', failRecord: true });
    expect(run.status).toBe(0); expect(run.out).toContain('but could not record it');
    expect(fs.readFileSync(path.join(path.dirname(run.exe), 'versions', '1.4.8', 'myco.exe'))).toEqual(run.before!);
    expect(fs.readFileSync(run.exe)).not.toEqual(run.before!);
  });

  it.skipIf(PWSH === '' || process.platform === 'win32')('installs fixture releases and only refreshes a joined 2.x member', () => {
    for (const scenario of [
      { install: '2.0.0-beta.2' },
      { install: '2.0.0-beta.2', current: '1.4.8', replace: true },
      { install: '2.0.0-beta.2', joined: true },
      { install: '1.4.9', current: '1.4.8' },
    ]) {
      const run = select(beforeGa, scenario);
      expect({ scenario, status: run.status, out: run.status ? run.out : '' }).toEqual({ scenario, status: 0, out: '' });
      const marker = JSON.parse(fs.readFileSync(path.join(run.mycoHome, 'install.json'), 'utf8'));
      expect(marker).toMatchObject({ version: scenario.install, channel: scenario.install.startsWith('1.') ? 'stable' : 'beta' });
      const commands = path.join(run.mycoHome, 'commands.log');
      if (scenario.joined) expect(fs.readFileSync(commands, 'utf8')).toBe('member provision --refresh\n');
      else expect(fs.existsSync(commands)).toBe(false);
      if (scenario.install.startsWith('1.')) {
        expect(run.out).toContain('To move to 2.0:');
        expect(run.out).toContain('--replace-1.4');
        expect(run.out).not.toContain('myco login');
        expect(run.out).not.toContain('myco server create');
        expect(run.out).toContain('After installing 2.0, guide the move with:\n    myco setup --cutover');
        expect(run.out).not.toContain('invite link');
      }
      if (scenario.replace) {
        expect(run.out).toContain("  To guide the move to 2.0, run:\n    myco setup --cutover\n  Setup can also run Myco's work on an always-on machine (a runner).\n  Manual path: myco login <your-myco-address>, then myco cutover --dry-run (changes nothing).");
      }
      if (!scenario.joined) {
        expect(run.out).not.toContain('`');
        expect(run.out).toMatch(/^    myco setup(?: --cutover)?$/m);
      }
      if (!scenario.current && !scenario.joined) {
        expect(run.out).toContain("  Run:\n    myco setup\n  Choose to start your own Myco, join one, or run Myco's work\n  on an always-on machine (a runner).");
      }
    }
  });

  it.skipIf(PWSH === '' || process.platform === 'win32')('refuses an exit-zero artifact that reports another version', () => {
    const run = select([release('2.0.0-beta.2')], { install: '2.0.0-beta.1' });
    expect(run.status).not.toBe(0);
    expect(run.out).toContain('did not report the selected version');
    expect(fs.existsSync(path.join(run.mycoHome, 'install.json'))).toBe(false);
    expect(fs.existsSync(path.join(run.home, 'bin', 'myco.exe'))).toBe(false);
  });

  it.skipIf(PWSH === '')('selects on ARM64 only releases that carry the ARM64 asset, and never updates 1.4 there', () => {
    const x64Only = release('2.0.0', { assets: [{ name: 'myco-windows-x64.exe' }, { name: 'SHA256SUMS' }] });
    expect(select([x64Only, release('2.0.0-beta.2')], { arch: 'ARM64' }).out).toContain('Found: myco/v2.0.0-beta.2');
    expect(select([x64Only, release('2.0.0-beta.2')], { arch: 'AMD64' }).out).toMatch(/Found: myco\/v2\.0\.0\r?$/m);
    const legacy = select([...beforeGa, release('2.0.0')], { arch: 'ARM64', current: '1.4.8' });
    expect([legacy.status === 0, legacy.out.includes('Found: myco/v1.')]).toEqual([false, false]);
    expect(legacy.out).toContain('Myco 1.4 is on this machine. Nothing was installed.');
  });

});
