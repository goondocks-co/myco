import { deriveSymbiontManifest } from '../helpers/symbiont-manifest.js';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { hookCommands } from '@myco/symbionts/member-hooks.js';
import { hookNameInCommand } from '@myco/member/constants.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { claimSubsystem, releaseSubsystemClaim, resolveClaimsHome, SYMBIONT_CONFIG_SUBSYSTEM } from '@myco/member/subsystem-claim.js';
import { tempMycoHome } from '../member/helpers/server.js';

let root: string;
let home: string;
let savedHome: string | undefined;
let mycoHome: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-global-project-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-global-agent-'));
  mycoHome = tempMycoHome();
  savedHome = process.env.HOME;
  process.env.HOME = home;
  writeRegistryEntry({ version: REGISTRY_VERSION, root, projectId: 'proj_1', serverUrl: 'https://myco.example', token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome });
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});
const installer = (name: string) => new SymbiontInstaller(loadManifests().find((m) => m.name === name)!, root, resolvePackageRoot(), false, mycoHome);
/** Claude Code's installer reading its settings template from a package root that ships `template`. */
function withSettingsTemplate(template: Record<string, unknown>): SymbiontInstaller {
  const packageRoot = path.join(root, 'package-with-template');
  const file = path.join(packageRoot, 'src/symbionts/templates/claude-code/settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(template));
  return new SymbiontInstaller(loadManifests().find((m) => m.name === 'claude-code')!, root, packageRoot, false, mycoHome);
}

describe('settings ownership recovery and restoration', () => {
  it.each(['codex', 'claude-code'])('rolls back %s ownership when writing user settings fails', (name) => {
    const member = installer(name);
    const target = path.join(home, name === 'codex' ? '.codex/config.toml' : '.claude/settings.json');
    const audit = path.join(mycoHome, 'installer-audit', `${name}-global-settings.json`);
    const open = fs.openSync;
    const failing = spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (String(file).startsWith(target + '.tmp-')) throw Object.assign(new Error('settings write denied'), { code: 'EACCES' });
      return open(file, flags, mode);
    });
    try { expect(() => member.installSettings()).toThrow(/settings write denied/); }
    finally { failing.mockRestore(); }
    expect(fs.existsSync(audit)).toBe(false);
    const user = name === 'codex' ? '[features]\nhooks = true\n' : JSON.stringify(member.loadTemplate('settings'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, user);
    expect(member.uninstallSettings()).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe(user);
  });
  it('preserves the first scalar value through a changed-value reinstall', () => {
    const target = path.join(home, '.claude/settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"features":{"hooks":false}}');
    const member = withSettingsTemplate({ features: { hooks: true } });
    member.installSettings();
    fs.writeFileSync(target, '{"features":{"hooks":"user edit"}}');
    member.installSettings();
    member.uninstallSettings();
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ features: { hooks: false } });
  });
  it('does not restore array entries the user removed after install', () => {
    const target = path.join(home, '.claude/settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"permissions":{"allow":["user"]}}');
    const member = withSettingsTemplate({ permissions: { allow: ['myco'] } });
    member.installSettings();
    fs.writeFileSync(target, '{"permissions":{"allow":["myco"]}}');
    member.uninstallSettings();
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ permissions: { allow: [] } });
  });
  it.each(['codex', 'claude-code'])('restores the prior %s settings bytes after reinstall and uninstall', (name) => {
    const target = path.join(home, name === 'codex' ? '.codex/config.toml' : '.claude/settings.json');
    const original = name === 'codex' ? '# user preference\n[features]\n hooks=false # user choice\n\n[projects.personal]\ntrust_level = "trusted"\n' : '{}';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, original);
    const member = installer(name);
    member.install();
    member.install();
    member.uninstallMemberRegistration();
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
  });
});

describe('global member installation', () => {
  it('preserves unrelated Claude hooks and settings while writing its user-wide MCP file', () => {
    const target = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const foreign = { hooks: [{ type: 'command', command: 'other-hook' }] };
    fs.writeFileSync(target, JSON.stringify({ model: 'mine', hooks: { Stop: [foreign] } }));
    installer('claude-code').install();
    const config = JSON.parse(fs.readFileSync(target, 'utf8'));
    expect(config.model).toBe('mine');
    expect(config.hooks.Stop).toContainEqual(foreign);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers.myco.url).toBe('https://myco.example/mcp');
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('provisions globally while leaving unreadable repository configuration untouched', () => {
    const localConfig = path.join(root, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(localConfig), { recursive: true });
    fs.writeFileSync(localConfig, '[mcp_servers.myco');
    expect(installer('codex').install().hooks).toBe(true);
    expect(fs.readFileSync(localConfig, 'utf8')).toBe('[mcp_servers.myco');
    expect(fs.existsSync(path.join(home, '.codex'))).toBe(true);
  });

  it('refuses an unclassified global capture installation before writing either registration', () => {
    const target = path.join(home, '.codex', 'hooks.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const original = JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: '/opt/myco hook stop --myco-managed' }] }] } });
    fs.writeFileSync(target, original);
    expect(() => installer('codex').install()).toThrow(/Run myco doctor to check which installation owns capture/);
    expect(fs.readFileSync(target, 'utf8')).toBe(original);
    expect(fs.existsSync(path.join(home, '.codex', 'config.toml'))).toBe(false);
  });

  it('refuses agent settings another installation holds before writing any', () => {
    claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, 'peer', { claimsHome: resolveClaimsHome() });
    try {
      expect(() => installer('codex').install()).toThrow(/claimed by another installation/);
      expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
    } finally { releaseSubsystemClaim(SYMBIONT_CONFIG_SUBSYSTEM, 'peer', { claimsHome: resolveClaimsHome() }); }
  });
});

describe('member-global lifecycle contracts', () => {
  for (const manifest of loadManifests().filter(manifest => manifest.registration?.memberHooksTarget)) {
    it(`${manifest.name}: installs, stays current, is idempotent and removes its registration`, () => {
      const member = installer(manifest.name).forDeployment('https://srv.example');
      const snapshot = () => Object.fromEntries(member.memberGlobalTargets().all
        .filter(file => fs.existsSync(file)).map(file => [file, fs.readFileSync(file, 'utf8')]));
      member.install();
      expect(member.isConfigured()).toBe(true);
      expect(member.memberRegistrationCurrent()).toBe(true);
      const first = snapshot();
      expect(Object.keys(first).length).toBeGreaterThan(0);
      const commands = hookCommands(member.renderMemberHooks('registry') ?? {});
      // Capture is filed under the agent a hook names: a hook copied from another agent files it there.
      expect(commands.filter(command => command.match(/--symbiont\s+(\S+)/)?.[1] !== manifest.name)).toEqual([]);
      const hooks = commands.map(command => hookNameInCommand(command));
      // An agent whose plugin captures installs no such hooks.
      if (manifest.registration!.hooksFormat !== 'plugin-file' && manifest.capabilities?.turnRowSource === 'transcript') {
        // Its transcript is what is captured: it is registered at the start and sent at each turn's end, and no hook writes a call it holds a second time.
        expect(hooks).toEqual(expect.arrayContaining(['session-start', 'stop']));
        if (manifest.capabilities.transcriptFidelity !== 'no_tool_results' && !manifest.capabilities.promptRecallToolDelivery) expect(hooks).not.toContain('post-tool-use');
      }
      member.install();
      expect(snapshot()).toEqual(first);
      member.uninstallMemberRegistration();
      expect(member.memberRegistrationPresent()).toBe(false);
      expect(Object.values(snapshot()).join('\n')).not.toContain('--credential');
    });
  }
});

it('refuses unreadable settings before removing any member registration', () => {
  const base = loadManifests().find(manifest => manifest.name === 'codex')!;
  const manifest = deriveSymbiontManifest(base, { registration: { ...base.registration!,
    settingsTarget: '.codex/member-settings.json', globalSettingsTarget: '~/.codex/member-settings.json', settingsFormat: 'json',
  } });
  const member = new SymbiontInstaller(manifest, root, resolvePackageRoot(), false, mycoHome);
  member.install();
  const settings = path.join(home, '.codex/member-settings.json');
  fs.writeFileSync(settings, '{broken');
  const snapshot = () => Object.fromEntries(member.memberGlobalTargets().all.filter(file => fs.existsSync(file))
    .map(file => [file, fs.readFileSync(file, 'utf8')]));
  const before = snapshot();
  expect(() => member.uninstallMemberRegistration()).toThrow(/could not read/);
  expect(snapshot()).toEqual(before);
});

it('keeps a user-modified setting and clears its installation audit on removal', () => {
  const member = installer('codex');
  member.install();
  const file = path.join(home, '.codex/config.toml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('hooks = true', 'hooks = false'));
  member.uninstallMemberRegistration();
  expect(parseToml(fs.readFileSync(file, 'utf8')).features).toEqual({ hooks: false });
  expect(fs.existsSync(path.join(mycoHome, 'installer-audit/codex-global-settings.json'))).toBe(false);
});
