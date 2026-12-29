/**
 * `myco login` sets up the agents installed on this machine (#1499).
 *
 * A person who follows "install, then login" captures from their first session: every agent the machine has is
 * provisioned for the Deployment, through the cutover's own detection and ownership preview. An agent whose entries
 * belong to another installation is left byte for byte as it is and named.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acceptsJoining } from '../helpers/accepting.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { run } from '@myco/cli/login.js';
import { runProvision } from '@myco/cli/member.js';
import { deploymentKeyFor } from '@myco/member/registry.js';
import { unjoinedRig } from '../member/helpers/server.js';
import { recordingPlatform } from '../member/helpers/service-platform.js';
import { LEGACY_AGENT_DEFERRAL } from '@goondocks/myco-shared/setup-guidance';
import { Database } from 'bun:sqlite';
import { legacyMigrationState } from '@myco/member/legacy-migration.js';
import { legacyVaultStamp } from '@myco/member/legacy-sources.js';
import { readVaultContent } from '@myco/member/legacy-backup.js';
import { withLegacyBinaryTraps, writeRetainedLegacyVault } from '../helpers/legacy-migration-fixture.js';

describe('myco login sets up the agents on this machine', () => {
  let home: string;
  let root: string;
  let out: string[];
  let err: string[];
  const userHome = os.homedir();
  const claudeDir = path.join(userHome, '.claude');
  const codexDir = path.join(userHome, '.codex');
  const agentFiles = [claudeDir, codexDir, path.join(userHome, '.claude.json')];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-login-agents-home-'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-login-agents-root-'));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    for (const file of agentFiles) fs.rmSync(file, { recursive: true, force: true });
    out = [];
    err = [];
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    for (const file of agentFiles) fs.rmSync(file, { recursive: true, force: true });
  });

  const platform = recordingPlatform();
  const deps = (rig: ReturnType<typeof unjoinedRig>, extra: Record<string, unknown> = {}) => ({
    fetch: rig.fetch as typeof fetch, mycoHome: home, machineId: 'machine_person', cwd: root, ask: acceptsJoining,
    stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l),
    worker: {
      home, platform: 'darwin' as const, binaryPath: path.join(home, 'bin', 'myco'), detect: () => [], harnessDirs: () => [],
      ownDeploymentUrls: async () => [], lockDir: path.join(home, 'locks'), runner: platform.runner,
    },
    ...extra,
  });
  const invite = async (rig: ReturnType<typeof unjoinedRig>) =>
    `https://s/join#${(await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' })).key}`;
  const read = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

  it('leaves an agent whose hooks belong to another installation byte for byte as it is, names it, and sets up the rest', async () => {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    const foreignHome = path.join(root, 'other-install');
    fs.mkdirSync(foreignHome);
    const foreign = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${foreignHome}/bin/myco hook session-start --symbiont claude-code --myco-managed` }] }] } }, null, 2);
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), foreign);
    const rig = unjoinedRig();
    expect(await run([await invite(rig)], deps(rig))).toBe(true);
    expect(read(path.join(claudeDir, 'settings.json'))).toBe(foreign);
    expect(out.join('\n')).toMatch(/Skipped Claude Code: .*another installation/);
    expect(out.join('\n')).toContain('Capture is set up for Codex.');
    expect(read(path.join(codexDir, 'hooks.json')) ?? '').toContain('--credential registry');
  });

  it('sets up nothing with --no-agents, and a later `member provision` sets them all up from the membership alone', async () => {
    fs.mkdirSync(claudeDir, { recursive: true });
    const rig = unjoinedRig();
    expect(await run([await invite(rig), '--no-agents'], deps(rig))).toBe(true);
    expect(read(path.join(claudeDir, 'settings.json'))).toBeNull();
    expect(out.join('\n')).not.toContain('Capture is set up');
    // What `myco upgrade` and `myco update` run keeps the choice: no agent is set up on its own.
    expect(runProvision(['--refresh'], { mycoHome: home, cwd: root, stdout: (l) => out.push(l), stderr: (l) => err.push(l) })).toBe(true);
    expect(read(path.join(claudeDir, 'settings.json'))).toBeNull();
    expect(out.at(-1)).toBe('No agent is set up for Myco on this machine; `myco member provision` sets them up.');
    out = [];
    expect(runProvision([], { mycoHome: home, cwd: root, stdout: (l) => out.push(l), stderr: (l) => err.push(l) })).toBe(true);
    expect(read(path.join(claudeDir, 'settings.json')) ?? '').toContain('--credential registry');
    expect(out).toEqual(['Capture is set up for Claude Code.']);
    // Idempotent: a second run changes nothing and says the agent is already set up.
    const before = read(path.join(claudeDir, 'settings.json'));
    out = [];
    expect(runProvision([], { mycoHome: home, cwd: root, stdout: (l) => out.push(l), stderr: (l) => err.push(l) })).toBe(true);
    expect(read(path.join(claudeDir, 'settings.json'))).toBe(before);
    expect(out).toEqual(['Capture is set up for Claude Code.']);
  });

  for (const changed of [false, true]) it(`${changed ? 'defers again after capture changes' : 'provisions after complete receipt evidence'} on a migrated machine`, async () => {
    fs.mkdirSync(claudeDir, { recursive: true });
    const vault = path.join(home, 'groves', 'legacy', 'myco.db');
    fs.mkdirSync(path.dirname(vault), { recursive: true });
    const db = new Database(vault);
    db.run("CREATE TABLE sessions (body TEXT, project_id TEXT DEFAULT 'proj_legacy')");
    db.run("INSERT INTO sessions (body) VALUES ('retained')");
    db.close();
    const digest = readVaultContent(vault).digest;
    const stamp = legacyVaultStamp(vault);
    if (changed) {
      const write = new Database(vault);
      try { write.run("INSERT INTO sessions (body) VALUES ('new capture')"); } finally { write.close(); }
    }
    fs.mkdirSync(path.join(home, 'member'), { recursive: true });
    fs.writeFileSync(path.join(home, 'member', 'cutover.json'), JSON.stringify({ version: 2, backups: { [vault]: { digest } }, handover: { at: 1, legacyHomes: [home], agents: [] }, migrations: { [vault]: { ...stamp, digest, projects: {
      proj_legacy: { destination: { serverUrl: 'https://s', key: deploymentKeyFor('https://s') }, vault: { state: 'complete', at: 1 }, transcripts: { state: 'none', at: 1 } },
    } } } }), { mode: 0o600 });
    const rig = unjoinedRig();
    expect(await run([await invite(rig)], deps(rig, { agents: () => ['claude-code'] }))).toBe(true);
    expect(out.includes(LEGACY_AGENT_DEFERRAL)).toBe(changed);
    expect(read(path.join(claudeDir, 'settings.json')) !== null).toBe(!changed);
  });

  it.skipIf(process.platform === 'win32')('never executes a legacy binary during observation or deferred login', async () => {
    const vault = path.join(home, 'groves', 'legacy', 'myco.db');
    fs.mkdirSync(path.dirname(vault), { recursive: true });
    writeRetainedLegacyVault(vault);
    await withLegacyBinaryTraps(home, userHome, async (marker) => {
      expect(legacyMigrationState(home).state).toBe('unmoved');
      expect(fs.existsSync(marker)).toBe(false);
      const rig = unjoinedRig();
      expect(await run([await invite(rig)], deps(rig, { agents: () => { throw new Error('must defer legacy agents'); } }))).toBe(true);
      expect(out).toContain(LEGACY_AGENT_DEFERRAL);
      expect(fs.existsSync(marker)).toBe(false);
    });
  });
});
