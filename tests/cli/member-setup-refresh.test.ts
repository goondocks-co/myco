import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
/**
 * A member's agent setup kept current as releases change it (#1499).
 *
 * Provisioning seeds the home's skills and links them into each agent's global skills folder, leaving what another
 * installation or the person put there as it is. It records which agents it set up with which build, and a refresh
 * sets those agents up again with the build that runs it; `myco doctor` names drift and the one command that fixes it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProvision } from '@myco/cli/member.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { BUNDLED_SKILLS } from '@myco/symbionts/skills.generated.js';

const SERVER = 'https://myco.example';
const SKILLS = Object.keys(BUNDLED_SKILLS).sort();

describe('a member\'s agent setup', () => {
  let home: string;
  let agentHome: string;
  let previousHome: string | undefined;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-setup-home-')));
    agentHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-setup-agents-')));
    previousHome = process.env.HOME;
    process.env.HOME = agentHome;
    writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 } as never, { mycoHome: home });
    recordDefaultDeployment(SERVER, { mycoHome: home });
    fs.mkdirSync(path.join(agentHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(agentHome, '.codex'), { recursive: true });
    out = [];
    err = [];
    process.exitCode = 0;
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(agentHome, { recursive: true, force: true });
    process.exitCode = 0;
  });

  const provision = (args: string[] = []) => runProvision(args, { mycoHome: home, cwd: agentHome, agents: () => ['claude-code', 'codex'], stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
  const link = (folder: string, name: string) => { try { return fs.readlinkSync(path.join(agentHome, folder, name)); } catch { return null; } };

  it('leaves a skill another installation links, and one the person put there, as they are; replaces a dead link; removes a retired one of its own', () => {
    const folder = path.join(agentHome, '.claude', 'skills');
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-other-install-'));
    fs.mkdirSync(path.join(folder, SKILLS[1]), { recursive: true });
    fs.symlinkSync(other, path.join(folder, SKILLS[0]));
    fs.writeFileSync(path.join(folder, SKILLS[1], 'SKILL.md'), 'mine');
    fs.symlinkSync(path.join(other, 'gone'), path.join(folder, SKILLS[2]));
    fs.symlinkSync(path.join(home, 'skills', 'retired-skill'), path.join(folder, 'retired-skill'));
    fs.mkdirSync(path.join(agentHome, '.agents/skills'), { recursive: true });
    fs.symlinkSync(other, path.join(agentHome, '.agents/skills/retired-skill'));
    try {
      expect(provision()).toBe(true);
      expect(link('.claude/skills', SKILLS[0])).toBe(other);
      expect(fs.readFileSync(path.join(folder, SKILLS[1], 'SKILL.md'), 'utf8')).toBe('mine');
      expect(link('.claude/skills', SKILLS[2])).toBe(path.join(home, 'skills', SKILLS[2]));
      expect(fs.existsSync(path.join(folder, 'retired-skill')) || link('.claude/skills', 'retired-skill') !== null).toBe(false);
      expect(link('.agents/skills', 'retired-skill')).toBe(other);
      expect(out.join('\n')).toContain(`Left ${SKILLS[0]}, ${SKILLS[1]} in ${folder} as they are`);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  const refresh = () => runProvision(['--refresh'], { mycoHome: home, cwd: agentHome, agents: () => ['claude-code', 'codex'], stdout: (l) => out.push(l), stderr: (l) => err.push(l) });

  it('refreshes no agent the person left out, and sets up none on a home with no record', () => {
    expect(refresh()).toBe(true);
    expect(out).toEqual(['Myco has not set up your agents on this machine; run `myco member provision` to set them up.']);
    expect(fs.existsSync(path.join(agentHome, '.claude', 'settings.json'))).toBe(false);
    out = [];
    expect(refresh()).toBe(true);
    expect(out).toEqual(['No agent is set up for Myco on this machine; `myco member provision` sets them up.']);
    expect(fs.existsSync(path.join(agentHome, '.claude', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(agentHome, '.codex', 'hooks.json'))).toBe(false);
  });

  it('copies every agent file it changes into one backup folder with the commands that put them back, and keeps none it left alone', () => {
    const settings = path.join(agentHome, '.claude', 'settings.json');
    fs.writeFileSync(settings, '{\n  "theme": "dark"\n}\n');
    expect(provision()).toBe(true);
    const backups = path.join(home, 'backups');
    const folders = fs.readdirSync(backups);
    expect(folders).toHaveLength(1);
    expect(folders[0]).toMatch(/^member-provision-/);
    const folder = path.join(backups, folders[0]);
    const entries = (JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8')) as { entries: Array<Record<string, unknown>> }).entries;
    const copy = entries.find((e) => e.original === settings) as { backup: string };
    expect(fs.readFileSync(copy.backup, 'utf8')).toBe('{\n  "theme": "dark"\n}\n');
    expect(entries).toContainEqual({ original: path.join(agentHome, '.codex', 'hooks.json'), created: true });
    const restore = fs.readFileSync(path.join(folder, 'restore.md'), 'utf8');
    expect(restore).toContain(`cp -p '${copy.backup}' '${settings}'`);
    expect(restore).toContain(`rm -f '${path.join(agentHome, '.codex', 'hooks.json')}'`);
    // Nothing changes the second time, so nothing is kept.
    expect(provision()).toBe(true);
    expect(fs.readdirSync(backups)).toEqual(folders);
  });

  it('writes through a settings file that is a link into dotfiles, keeping the link', () => {
    const dotfiles = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-dotfiles-'));
    try {
      const real = path.join(dotfiles, 'claude-settings.json');
      fs.writeFileSync(real, '{}\n');
      const settings = path.join(agentHome, '.claude', 'settings.json');
      fs.symlinkSync(real, settings);
      expect(provision()).toBe(true);
      expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(real, 'utf8')).toContain('--credential registry');
      const folder = path.join(home, 'backups', fs.readdirSync(path.join(home, 'backups'))[0]);
      const entries = (JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8')) as { entries: Array<{ original: string; backup?: string }> }).entries;
      expect(fs.readFileSync(entries.find((e) => e.original === fs.realpathSync(real))!.backup!, 'utf8')).toBe('{}\n');
    } finally { fs.rmSync(dotfiles, { recursive: true, force: true }); }
  });
});
