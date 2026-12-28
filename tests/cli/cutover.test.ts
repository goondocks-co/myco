import { CutoverBackup,cutoverBackupDir } from '@myco/member/cutover-backup.js';
import { legacyWindowsUnit } from '../helpers/legacy-windows-unit.ts';
/**
 * `myco cutover`, against the real worker and a machine laid out the way a 1.4
 * install leaves it: a 1.4 home with a vault, its claim on the agents' settings,
 * its hooks and MCP entry in the agents' global config beside a hook of the
 * person's own, and its daemon's launchd unit beside other homes' units.
 *
 * What it is judged by:
 *   - capture moves to 2.0 in place: every Myco hook and the MCP entry are the
 *     member's, and the person's own hook is kept;
 *   - 1.4 is taken out of every place it registered, including agents 2.0
 *     does not capture, and cannot come back: its unit, found by reading the
 *     unit files, is booted out and removed, and the claim names the 2.0 home;
 *   - every settings file is backed up, with its mode, before its first change;
 *   - nothing 1.4 wrote as data is changed; a verified copy is what the import
 *     reads, and running it again changes nothing;
 *   - a dry run changes nothing and plans exactly what the real run does;
 *   - it stops before its first change, dry run or not, where another
 *     installation holds anything it would need to take.
 */
import { run as importHistory } from '@myco/cli/import.js';
import { readCutoverState } from '@myco/member/legacy-migration.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { Database } from 'bun:sqlite';
import { afterEach,beforeEach,describe,expect,it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { CREDENTIAL_FLAG } from '@myco/member/constants.js';
import { listRegistryEntries, writeDeploymentMembership } from '@myco/member/registry.js';
import { resolveMachineIdPath } from '@myco/paths/home.js';
import { hookCommands } from '@myco/symbionts/member-hooks.js';
import { rootSlug } from '@myco/symbionts/transcript-attribution.js';
import { tempMycoHome, TEST_MACHINE_ID } from '../member/helpers/server.js';
import { enterProjects } from '../myco-server/helpers/projects.js';

import { DAEMON_LABEL, machine, NOW_S, OTHER_DAEMON_LABEL, PROJECT, readJson, SERVER, sha, WORKER_LABEL, writeJson, type Machine, type RunOpts } from './cutover-machine.js';

async function successfulCutover(fixture: Machine, ...args: Parameters<Machine['run']>) {
  const result = await fixture.run(...args);
  expect(result.err).toEqual([]);
  expect(result.ok).toBe(true);
  return result;
}

describe('myco cutover', () => {
  let m: Machine;
  let legacyBin: string;
  let heldHome: string | undefined;
  beforeEach(async () => {
    m = await machine();
    legacyBin = path.join(m.legacyHome, 'bin', 'myco');
    heldHome = process.env.HOME;
    process.env.HOME = m.home;
  });
  afterEach(() => {
    if (heldHome === undefined) delete process.env.HOME; else process.env.HOME = heldHome;
  });

  it.each([false, true])('restores the exact 1.x executable after replacement (retained slot %s)', async (retained) => {
    const { sandboxChildEnv } = await import('../../scripts/test-environment.ts');
    const stable = path.join(m.legacyHome, 'bin', 'myco');
    const slot = path.join(m.legacyHome, 'bin', 'versions', '1.4.8', 'myco');
    const old = '#!/bin/sh\necho 1.4.8\n';
    fs.mkdirSync(path.dirname(stable), { recursive: true }); fs.writeFileSync(stable, old, { mode: 0o755 });
    if (retained) { fs.mkdirSync(path.dirname(slot), { recursive: true }); fs.copyFileSync(stable, slot); }
    writeJson(path.join(m.legacyHome, 'install.json'), { channel: 'stable', version: '1.4.8', bin: stable, binary_sha256: sha(stable) });
    const source = path.join(m.home, 'offline-source'); fs.mkdirSync(source);
    const asset = 'myco-' + process.platform + '-' + process.arch;
    fs.writeFileSync(path.join(source, 'fake.c'), '#include <stdio.h>\nint main(void){puts("2.0.0");return 0;}');
    const compiled = spawnSync('cc', ['-o', path.join(source, asset), path.join(source, 'fake.c')], { cwd: m.home, env: sandboxChildEnv(m.home), encoding: 'utf8' });
    expect({ status: compiled.status, stderr: compiled.stderr }).toEqual({ status: 0, stderr: '' });
    fs.writeFileSync(path.join(source, 'SHA256SUMS'), sha(path.join(source, asset)) + '  ' + asset + '\n');
    const childEnv = sandboxChildEnv(m.home, { MYCO_HOME: m.legacyHome, MYCO_INSTALL_FROM: source, MYCO_INSTALL_VERSION: '2.0.0' });
    const installed = spawnSync('sh', [path.resolve('docs/install.sh'), '--replace-1.4'], { cwd: m.home, env: childEnv, encoding: 'utf8' });
    expect(installed.status).toBe(0);
    expect(fs.readFileSync(stable, 'utf8')).not.toBe(old);
    if (retained) fs.unlinkSync(path.join(m.legacyHome, 'legacy-executable.json'));
    else {
      const decoy = path.join(m.legacyHome, 'bin', 'versions', '1.4.9', 'myco');
      fs.mkdirSync(path.dirname(decoy), { recursive: true }); fs.writeFileSync(decoy, 'another 1.x executable');
    }
    let backupHome = m.mycoHome;
    if (process.env.MYCO_CUTOVER_TEST_BINARY) {
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => m.rig.fetch(request) });
      const serverUrl = `http://127.0.0.1:${server.port}`;
      backupHome = path.join(m.home, 'compiled-member');
      writeDeploymentMembership({ serverUrl, token: m.rig.token, tokenId: m.rig.tokenId, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome: backupHome });
      fs.writeFileSync(resolveMachineIdPath(backupHome), TEST_MACHINE_ID);
      const tools = path.join(m.home, 'tools'); fs.mkdirSync(tools);
      fs.writeFileSync(path.join(tools, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      try {
        const child = Bun.spawn([process.env.MYCO_CUTOVER_TEST_BINARY, 'cutover', '--server', serverUrl, '--legacy-home', m.legacyHome], {
          cwd: m.home, stdout: 'pipe', stderr: 'pipe',
          env: sandboxChildEnv(m.home, { MYCO_HOME: backupHome, MYCO_LAUNCH_AGENTS_DIR: m.agentsDir, PATH: tools + path.delimiter + process.env.PATH }),
        });
        const timeout = setTimeout(() => child.kill(), 20_000);
        try {
          const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()]);
          expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
        } finally { clearTimeout(timeout); if (child.exitCode === null) { child.kill(); await child.exited; } }
      } finally { await server.stop(true); }
    } else {
      const result = await m.run(); expect(result.ok).toBe(true);
    }
    const [folder] = fs.readdirSync(path.join(backupHome, 'backups'));
    const recipe = fs.readFileSync(path.join(backupHome, 'backups', folder, 'restore.md'), 'utf8');
    expect(recipe).toContain('replaces Myco 2.0 at ' + stable);
    const commands = [...recipe.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1]).join('\n');
    const undo = spawnSync('sh', ['-c', commands], { cwd: m.home, env: childEnv, encoding: 'utf8' });
    expect({ status: undo.status, stderr: undo.stderr }).toEqual({ status: 0, stderr: '' });
    expect(fs.readFileSync(path.join(m.agentsDir, DAEMON_LABEL + '.plist'), 'utf8')).toContain(stable);
    expect(fs.readFileSync(stable, 'utf8')).toBe(old);
    expect(fs.statSync(stable).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(path.join(source, asset))).toEqual(fs.readFileSync(path.join(m.legacyHome, 'bin', 'versions', '2.0.0', 'myco')));
  });

  const settingsFile = () => path.join(m.home, '.claude', 'settings.json');
  const claimOwner = (claimsHome: string) => (readJson(path.join(claimsHome, 'claims', 'symbiont-config.json')) as { owner: string }).owner;
  const bootouts = () => m.launchctl.calls.filter((c) => c[0] === 'bootout').map((c) => c[c.length - 1].split('/').pop());
  /** Every copy the cutovers so far hold of `file`, from their manifests. */
  const backupsOf = (file: string): string[] => {
    const root = path.join(m.mycoHome, 'backups');
    const folders = fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n.startsWith('cutover-')) : [];
    return folders.flatMap((folder) => (readJson(path.join(root, folder, 'manifest.json')).entries as Array<{ original: string; backup: string }>)
      .filter((e) => e.original === file).map((e) => e.backup));
  };

  it('moves capture to 2.0 in place, takes 1.4 out for good, keeps the vault as it was, and brings its history; again changes nothing', async () => {
    fs.writeFileSync(path.join(m.legacyHome, 'config.yaml'), 'capture:\n  plan_dirs: [custom-plans]\n');
    const transcript = path.join(m.home, '.claude', 'projects', `-${rootSlug(m.root)}`, '00000000-0000-4000-8000-000000000001.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', cwd: m.root, sessionId: '00000000-0000-4000-8000-000000000001', message: { content: 'old raw content'.repeat(400) }, timestamp: '2026-08-01T10:00:00Z' })}\n`);
    const settled = new Date(Date.now() - 3 * 60 * 60_000); fs.utimesSync(transcript, settled, settled);
    const vaultBytes = sha(m.vault);
    const settingsBytes = fs.readFileSync(settingsFile(), 'utf8');
    fs.chmodSync(settingsFile(), 0o600);
    const first = await successfulCutover(m);
    expect(first.out.join('\n')).toContain('Settings › People and machines: open this machine and choose Change folders');
    expect(first.out.join('\n')).toContain(`${SERVER}/settings/people`);

    // The folder is connected; the claim names the 2.0 home, so a 1.4 daemon that comes back defers.
    expect(listRegistryEntries(m.mycoHome).map((e) => [e.root, e.projectId])).toEqual([[m.root, PROJECT]]);
    expect(claimOwner(m.legacyHome)).toBe(m.mycoHome);

    // The 1.4 daemon's unit, found by reading the unit files, is booted out and removed; no other unit is touched.
    expect(bootouts()).toEqual([DAEMON_LABEL]);
    expect(fs.readdirSync(m.agentsDir).sort()).toEqual([`${OTHER_DAEMON_LABEL}.plist`, `${WORKER_LABEL}.plist`].sort());

    // Every Myco hook is the member's; the person's own is kept; the MCP entry is the member's.
    const commands = hookCommands(readJson(settingsFile()).hooks);
    expect(commands).toContain('echo mine');
    expect(commands.filter((c) => c.includes('hook ')).every((c) => c.includes(CREDENTIAL_FLAG))).toBe(true);
    expect(commands.some((c) => c.includes(path.join(m.legacyHome, 'bin')))).toBe(false);
    const mcp = (readJson(path.join(m.home, '.claude.json')).mcpServers as Record<string, Record<string, unknown>>).myco;
    expect(mcp.url).toBe(`${SERVER}/mcp`);

    // Each settings file was backed up, with its mode, before its first change; the file keeps its mode.
    const [backup] = backupsOf(settingsFile());
    expect(backup.startsWith(path.join(m.mycoHome, 'backups', 'cutover-'))).toBe(true);
    expect(backup.endsWith(settingsFile())).toBe(true);
    expect(fs.readFileSync(backup, 'utf8')).toBe(settingsBytes);
    expect(fs.statSync(backup).mode & 0o777).toBe(0o600);
    expect(fs.statSync(settingsFile()).mode & 0o777).toBe(0o600);
    expect(backupsOf(path.join(m.home, '.claude.json'))).toHaveLength(1);
    expect(first.out.join('\n')).toContain(`to ${path.join(m.mycoHome, 'backups', 'cutover-')}`);
    expect(first.out.join('\n')).toContain(`     ${settingsFile()}`);
    expect(fs.readdirSync(path.join(m.home, '.claude')).some((n) => n.includes('bak'))).toBe(false);

    // The vault is untouched; a verified copy sits beside it; the history arrived, with its title.
    expect(sha(m.vault)).toBe(vaultBytes);
    const copies = fs.readdirSync(path.join(m.legacyHome, 'backups'));
    expect(copies.length).toBe(1);
    expect(fs.existsSync(path.join(m.legacyHome, 'backups', copies[0], 'grove_a', 'myco.db'))).toBe(true);
    const sqlite = m.rig.env.sqlite;
    expect(sqlite.query(`SELECT title FROM sessions WHERE project_id = ?`).all(PROJECT)).toEqual([{ title: 'A 1.4 session' }]);
    expect(sqlite.query(`SELECT id FROM spores WHERE project_id = ?`).all(PROJECT)).toEqual([{ id: 'gotcha-1' }]);
    expect(sqlite.query('SELECT session_id FROM transcripts').all()).toEqual([]);

    const tables = ['sessions', 'session_prompts', 'spores', 'events', 'transcripts'];
    const snapshot = () => Object.fromEntries(tables.map((t) => [t, m.rig.rows(t)]));
    const before = snapshot();
    const settingsAfter = fs.readFileSync(settingsFile(), 'utf8');
    const again = await m.run();
    expect(again.ok).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(fs.readFileSync(settingsFile(), 'utf8')).toBe(settingsAfter);
    expect(fs.readdirSync(path.join(m.legacyHome, 'backups')).length).toBe(1);
    expect(bootouts()).toEqual([DAEMON_LABEL]);
    // A file the run left as it was keeps no second copy.
    expect(backupsOf(settingsFile())).toHaveLength(1);
    expect(again.out.join('\n')).not.toContain('backed up');
  });

  it('keeps a 2.0 member plugin, and refuses another home\'s plugin', async () => {
    const clinePlugin = path.join(m.home, '.cline', 'plugins', 'myco.ts');
    fs.mkdirSync(path.dirname(clinePlugin), { recursive: true });
    const memberPlugin = `// myco:plugin-marker — Myco owns this file\nconst args = ["hook", verb, "--symbiont", "cline", "${CREDENTIAL_FLAG}", "registry"];\n`;
    fs.writeFileSync(clinePlugin, memberPlugin);
    const kept = await m.run();
    expect(kept.err).toEqual([]);
    expect(fs.readFileSync(clinePlugin, 'utf8')).toBe(memberPlugin);

    const other = await machine();
    try {
      process.env.HOME = other.home;
      const foreignPlugin = path.join(other.home, '.cline', 'plugins', 'myco.ts');
      fs.mkdirSync(path.dirname(foreignPlugin), { recursive: true });
      const foreignHome = path.join(other.home, 'other-install');
      fs.mkdirSync(foreignHome);
      fs.writeFileSync(foreignPlugin, `// myco:plugin-marker\nconst bin = "${foreignHome}/bin/myco";\n`);
      const refused = await other.run();
      expect(refused.ok).toBe(false);
      expect(refused.err.join('\n')).toContain(`${foreignPlugin} holds a Myco plugin of another installation`);
      expect(fs.existsSync(foreignPlugin)).toBe(true);
    } finally {
      process.env.HOME = m.home;
    }
  });

  it('takes 1.4 out of each connected folder, Claude Code\'s per-folder entries and the skill links', async () => {
    const projectSettings = path.join(m.root, '.claude', 'settings.json');
    const projectMcp = path.join(m.root, '.mcp.json');
    writeJson(projectSettings, { hooks: { Stop: [{ hooks: [{ type: 'command', command: `${legacyBin} hook stop --symbiont claude-code --myco-managed` }, { type: 'command', command: 'echo mine' }] }] } });
    writeJson(projectMcp, { mcpServers: { myco: { type: 'stdio', command: legacyBin, args: ['mcp'] }, mine: { command: 'mine' } } });
    const claudeJson = path.join(m.home, '.claude.json');
    writeJson(claudeJson, { ...readJson(claudeJson), projects: { [m.root]: { mcpServers: { myco: { command: legacyBin, args: ['mcp'] } }, allowedTools: ['x'] } } });
    // A 1.4 skill link, where 2.0 has the same skill, and one where it has none.
    for (const name of ['myco', 'myco-old']) fs.mkdirSync(path.join(m.legacyHome, 'skills', name), { recursive: true });
    fs.mkdirSync(path.join(m.mycoHome, 'skills', 'myco'), { recursive: true });
    const skills = path.join(m.home, '.claude', 'skills');
    fs.mkdirSync(skills, { recursive: true });
    for (const name of ['myco', 'myco-old']) fs.symlinkSync(path.join(m.legacyHome, 'skills', name), path.join(skills, name));

    const dry = (await m.run(['--dry-run'])).out.join('\n');
    expect(dry).toContain(`would point the skill link ${path.join(skills, 'myco')} (now to ${path.join(m.legacyHome, 'skills', 'myco')}) at ${path.join(m.mycoHome, 'skills', 'myco')}`);
    expect(dry).toContain(`would remove the skill link ${path.join(skills, 'myco-old')} (to ${path.join(m.legacyHome, 'skills', 'myco-old')}); ${m.mycoHome} has no such skill`);
    const result = await successfulCutover(m);
    expect(hookCommands(readJson(projectSettings).hooks)).toEqual(['echo mine']);
    expect(readJson(projectMcp).mcpServers).toEqual({ mine: { command: 'mine' } });
    const projects = readJson(claudeJson).projects as Record<string, Record<string, unknown>>;
    expect(projects[m.root]).toEqual({ mcpServers: {}, allowedTools: ['x'] });
    expect(fs.readlinkSync(path.join(skills, 'myco'))).toBe(path.join(m.mycoHome, 'skills', 'myco'));
    expect(fs.existsSync(path.join(skills, 'myco-old'))).toBe(false);
    // Every one of them, and the unit, the claim, the pin and the folder's registry entry, is in the manifest; restore.md undoes them.
    const [folder] = fs.readdirSync(path.join(m.mycoHome, 'backups'));
    const dir = path.join(m.mycoHome, 'backups', folder);
    const entries = (readJson(path.join(dir, 'manifest.json')).entries as Array<Record<string, string>>);
    const originals = entries.map((e) => e.original);
    expect(originals).toEqual(expect.arrayContaining([projectSettings, projectMcp, claudeJson, path.join(skills, 'myco'), path.join(skills, 'myco-old'),
      path.join(m.agentsDir, `${DAEMON_LABEL}.plist`), path.join(m.legacyHome, 'claims', 'symbiont-config.json'), path.join(m.legacyHome, 'runtime.home')]));
    expect(entries.find((e) => e.original === path.join(skills, 'myco-old'))?.link).toBe(path.join(m.legacyHome, 'skills', 'myco-old'));
    expect(fs.existsSync(entries.find((e) => e.original === path.join(m.agentsDir, `${DAEMON_LABEL}.plist`))!.backup)).toBe(true);
    const restore = fs.readFileSync(path.join(dir, 'restore.md'), 'utf8');
    expect(restore).toContain(`ln -sfn '${path.join(m.legacyHome, 'skills', 'myco-old')}' '${path.join(skills, 'myco-old')}'`);
    expect(restore).toContain(`rm -f '${path.join(m.legacyHome, 'runtime.home')}'`);
    expect(restore).toContain(`'${path.join(m.agentsDir, `${DAEMON_LABEL}.plist`)}'`);
    expect(result.out.join('\n')).toContain(`run the commands in ${path.join(dir, 'restore.md')}`);
  });

  it('refuses an unavailable pin approval destination before changing a legacy program pin', async () => {
    const pin = path.join(m.root, '.myco/runtime.command');
    const value = `${path.join(m.legacyHome, 'bin', 'myco')}\n`;
    fs.mkdirSync(path.dirname(pin), { recursive: true });
    fs.writeFileSync(pin, value, { mode: 0o600 });
    const approvals = path.join(m.home, '.myco/project-pin-trust');
    fs.mkdirSync(path.dirname(approvals), { recursive: true });
    fs.writeFileSync(approvals, 'blocked');
    const result = await m.run();
    expect(result.ok).toBe(false);
    expect(result.err.join('\n')).toContain('approval path is not a directory');
    expect(fs.readFileSync(pin, 'utf8')).toBe(value);
    expect(backupsOf(pin)).toHaveLength(0);
  });

  it('restores the enabled task definition after two failed Windows cutovers', async () => {
    const dir = path.join(m.home, 'windows-units');
    const task = legacyWindowsUnit(dir, m.legacyHome);
    new CutoverBackup(cutoverBackupDir(m.mycoHome, '2000-01-01'), 'cutover', 'win32')
      .scheduledTask(task.label, task.xml.replace('<Task>', '<Task><Description>obsolete task</Description>'));
    const options: RunOpts = {
      platform: 'win32', schtasks: task.runner, unitDirs: [{ dir, scope: 'user' }],
      stopDaemon: async () => 'not-this-home',
    };
    const first = await m.run([], options);
    expect(first.ok).toBe(false);
    const firstRecipe = first.err.find(line => line.includes('Recovery instructions: '))!.trim().slice('Recovery instructions: '.length);
    const firstEntries = readJson(path.join(path.dirname(firstRecipe), 'manifest.json')).entries as Array<{ task?: string; backup: string }>;
    const original = firstEntries.find(entry => entry.task === task.label)!;
    expect(fs.readFileSync(original.backup, 'utf8')).toContain('<Enabled>true</Enabled>');
    expect(await task.runner.queryState(task.label)).toBe('disabled');

    const second = await m.run([], options);
    expect(second.ok).toBe(false);
    const secondRecipe = second.err.find(line => line.includes('Recovery instructions: '))!.trim().slice('Recovery instructions: '.length);
    expect(secondRecipe).not.toBe(firstRecipe);
    const entries = readJson(path.join(path.dirname(secondRecipe), 'manifest.json')).entries as Array<{ task?: string; backup: string }>;
    const snapshot = entries.find(entry => entry.task === task.label)!;
    expect(fs.readFileSync(snapshot.backup, 'utf8')).toBe(task.xml);
    expect(fs.readFileSync(secondRecipe, 'utf8')).toContain(original.backup);
    expect(fs.existsSync(task.file)).toBe(true);
    expect(task.calls.some(args => args[0] === '/delete')).toBe(false);
  });

  it('refuses a member MCP entry of another Deployment before its first change', async () => {
    const otherHome = path.join(m.home, 'other-member');
    fs.mkdirSync(otherHome);
    const other = path.join(otherHome, 'bin', 'myco');
    writeJson(path.join(m.home, '.claude.json'), { mcpServers: { myco: { type: 'http', url: 'https://other.invalid/mcp', headersHelper: `${other} member mcp-headers ${CREDENTIAL_FLAG} registry --server https://other.invalid` } } });
    const unchanged = untouched();
    for (const args of [['--dry-run'], []]) {
      const result = await m.run(args);
      expect(result.ok).toBe(false);
      expect(result.err.join('\n')).toContain("Claude Code's Myco tools point at https://other.invalid; this machine is no longer connected there. Run `myco login https://other.invalid`, or remove `mcpServers.myco` in `~/.claude.json` and run `myco member provision --refresh`.");
      expect(result.err.join('\n')).not.toContain('myco doctor');
      expect(result.err.join('\n')).toContain('Nothing was changed.');
      unchanged();
    }
  });

  it('refuses when every vault session was captured on another machine, and warns when some were', async () => {
    const db = new Database(m.vault);
    db.run(`UPDATE sessions SET machine_id = 'old_machine_1234'`);
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    const unchanged = untouched();
    const refused = await m.run(['--dry-run']);
    expect(refused.ok).toBe(false);
    expect(refused.err.join('\n')).toContain(`every session in the 1.4 vaults was captured under another machine id (old_machine_1234: 1), not this machine's (${TEST_MACHINE_ID})`);
    unchanged();

    const again = new Database(m.vault);
    again.run('PRAGMA foreign_keys = OFF');
    again.run(`INSERT INTO sessions (id, agent, project_root, project_id, started_at, ended_at, status, machine_id, created_at) VALUES (?, 'claude-code', ?, ?, ?, ?, 'completed', ?, ?)`,
      ['00000000-0000-4000-8000-000000000009', m.root, PROJECT, NOW_S - 86_400 * 30, NOW_S - 86_400 * 30 + 60, TEST_MACHINE_ID, NOW_S - 86_400 * 30]);
    again.run('PRAGMA wal_checkpoint(TRUNCATE)');
    again.close();
    const warned = await m.run(['--dry-run']);
    expect(warned.ok).toBe(true);
    expect(warned.out.join('\n')).toContain(`warning: the 1.4 vaults record 1 session under old_machine_1234, not this machine's id (${TEST_MACHINE_ID})`);
  });

  it('imports nothing when a vault could not be copied', async () => {
    fs.writeFileSync(path.join(m.legacyHome, 'backups'), 'not a directory');
    const result = await m.run();
    expect(result.ok).toBe(false);
    expect(result.err.join('\n')).toContain('not every vault has a verified copy; nothing was imported');
    expect(m.rig.rows('spores')).toBe(0);
    expect(m.rig.rows('sessions')).toBe(0);
    expect(result.out.join('\n')).not.toContain('Cutover complete.');
  });

  it('takes a new copy of a vault that changed since the last run, and imports from it', async () => {
    expect((await m.run()).ok).toBe(true);
    const db = new Database(m.vault);
    db.run(`UPDATE spores SET content = 'changed in 1.4' WHERE id = 'gotcha-1'`);
    db.run('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    const again = await m.run();
    expect(again.ok).toBe(true);
    expect(again.out.join('\n')).toContain('the vault changed since the earlier copy');
    const copies = fs.readdirSync(path.join(m.legacyHome, 'backups')).sort();
    expect(copies.length).toBe(2);
    const latest = new Database(path.join(m.legacyHome, 'backups', copies[1], 'grove_a', 'myco.db'));
    expect(latest.query(`SELECT content FROM spores`).all()).toEqual([{ content: 'changed in 1.4' }]);
    latest.close();
  });

  it('completes member cutover with spores left in the vault, then imports them when an admin allows it', async () => {
    await settingsWriter(m.rig.env.db).setLeaf('import.spores_enabled', false, 'mem_machine_1', Date.now());
    m.rig.env.sqlite.run("UPDATE members SET role = 'member' WHERE id = 'mem_machine_1'");
    await enterProjects(m.rig.env.db, 'mem_machine_1', PROJECT);
    const vault = new Database(m.vault);
    try {
      vault.run("UPDATE spores SET status = 'obsolete' WHERE id = 'gotcha-1'");
      vault.run("INSERT INTO resolution_events (id, project_id, agent_id, spore_id, action, reason, created_at) VALUES ('retained-event', ?, 'user', 'gotcha-1', 'obsolete', 'Retained decision', ?)", [PROJECT, NOW_S]);
      vault.run('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { vault.close(); }
    const original = fs.readFileSync(m.vault);
    const result = await m.run();
    expect(result.ok).toBe(true);
    expect(readCutoverState(m.mycoHome).migrations?.[m.vault]?.projects[PROJECT]?.vault?.state).toBe('complete');
    expect(result.out.join('\n')).toContain('1 spore and 1 spore history event stayed in the 1.4 vault');

    m.rig.env.sqlite.run("UPDATE members SET role = 'admin' WHERE id = 'mem_machine_1'");
    await settingsWriter(m.rig.env.db).setLeaf('import.spores_enabled', true, 'mem_machine_1', Date.now());
    const out: string[] = [];
    expect(await importHistory(['--legacy', m.vault, '--server', SERVER], { mycoHome: m.mycoHome, machineId: TEST_MACHINE_ID, fetch: m.rig.fetch, sleep: async () => {}, stdout: line => out.push(line), stderr: () => {} })).toBe(true);
    expect(m.rig.env.sqlite.query('SELECT id FROM spores WHERE project_id = ?').all(PROJECT)).toEqual([{ id: 'gotcha-1' }]);
    expect(out.join('\n')).toContain('spores: 1 saved');
    expect(out.join('\n')).toContain('history: 1 recorded');
    expect(fs.readFileSync(m.vault)).toEqual(original);
  });

  it('leaves the 1.4 service and its claim alone, and imports nothing, when an agent could not be pointed at 2.0', async () => {
    const result = await m.run([], { provision: () => ({ kind: 'refused', detail: 'the agent\'s settings could not be written' }) });
    expect(result.ok).toBe(false);
    expect(result.err.join('\n')).toContain('The 1.4 service is left running');
    expect(bootouts()).toEqual([]);
    expect(fs.existsSync(path.join(m.agentsDir, `${DAEMON_LABEL}.plist`))).toBe(true);
    expect(claimOwner(m.legacyHome)).toBe(m.legacyHome);
    expect(fs.existsSync(path.join(m.legacyHome, 'backups'))).toBe(false);
    expect(m.rig.rows('spores')).toBe(0);
  });

  /** Everything the cutover would change, byte for byte, to show a refused run changed none of it. */
  const untouched = () => {
    const files = [settingsFile(), path.join(m.home, '.claude.json'), path.join(m.legacyHome, 'claims', 'symbiont-config.json')];
    const bytes = Object.fromEntries(files.map((f) => [f, fs.readFileSync(f, 'utf8')]));
    const units = fs.readdirSync(m.agentsDir).sort();
    const events = m.rig.rows('events');
    return () => {
      expect(Object.fromEntries(files.map((f) => [f, fs.readFileSync(f, 'utf8')]))).toEqual(bytes);
      expect(listRegistryEntries(m.mycoHome)).toEqual([]);
      expect(fs.existsSync(path.join(m.legacyHome, 'backups'))).toBe(false);
      expect(fs.existsSync(path.join(m.mycoHome, 'backups'))).toBe(false);
      expect(fs.readdirSync(m.agentsDir).sort()).toEqual(units);
      expect(m.launchctl.calls).toEqual([]);
      expect(m.rig.rows('events')).toBe(events);
    };
  };

  it('keeps a stale hook beside live member capture and the users hook', async () => {
    const file = path.join(m.home, '.claude', 'settings.json');
    const settings = readJson(file);
    const binary = path.join(m.home, 'deleted-install', 'bin', 'myco');
    const stale = { hooks: [{ command: `${binary} hook stop --myco-managed`, timeout: 3 }] };
    (settings.hooks as Record<string, unknown[]>).Stop.push(stale);
    writeJson(file, settings);
    const dry = await m.run(['--dry-run']);
    expect(dry.ok).toBe(true);
    expect(dry.out.join('\n')).toContain("would set up Claude Code's hooks, tools, skills");
    const real = await m.run();
    expect(real.ok).toBe(true);
    const commands = hookCommands(readJson(file).hooks);
    expect(commands.some(command => command.includes('--credential registry'))).toBe(true);
    expect(commands).toContain('echo mine');
    expect(commands).toContain(stale.hooks[0].command);
    expect(JSON.stringify((readJson(file).hooks as Record<string, unknown[]>).Stop.find(group => JSON.stringify(group) === JSON.stringify(stale)))).toBe(JSON.stringify(stale));
    expect(commands.some(command => command.startsWith(path.join(m.legacyHome, 'bin', 'myco')))).toBe(false);
  });

  it.skipIf(!process.env.MYCO_CUTOVER_TEST_BINARY)('preserves a stale entry through the compiled cutover command against a fake Deployment', async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => m.rig.fetch(request) });
    const serverUrl = `http://127.0.0.1:${server.port}`;
    const mycoHome = tempMycoHome();
    writeDeploymentMembership({ serverUrl, token: m.rig.token, tokenId: m.rig.tokenId, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const file = path.join(m.home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
    const binary = path.join(m.home, 'deleted-install', 'bin', 'myco');
    writeJson(file, { servers: { myco: { command: binary, args: ['mcp'] } } });
    const before = fs.readFileSync(file);
    const hooksFile = path.join(m.home, '.claude', 'settings.json');
    const settings = readJson(hooksFile);
    const staleHook = { hooks: [{ command: `${binary} hook stop --myco-managed` }] };
    (settings.hooks as Record<string, unknown[]>).Stop.push(staleHook);
    writeJson(hooksFile, settings);
    const unitDir = path.join(m.home, 'empty-units');
    const bin = path.join(m.home, 'bin');
    fs.mkdirSync(unitDir);
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(m.home, 'tmp'));
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    try {
      for (const args of [['--dry-run'], []]) {
        const child = Bun.spawn([process.env.MYCO_CUTOVER_TEST_BINARY!, 'cutover', '--server', serverUrl, '--legacy-home', m.legacyHome, ...args], {
          cwd: m.home, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HOME: m.home, CODEX_HOME: path.join(m.home, '.codex'),
            CLAUDE_CONFIG_DIR: path.join(m.home, '.claude'), XDG_CONFIG_HOME: path.join(m.home, '.config'), MYCO_HOME: mycoHome,
            TMPDIR: path.join(m.home, 'tmp'), MYCO_LAUNCH_AGENTS_DIR: unitDir, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        });
        const timeout = setTimeout(() => child.kill(), 20_000);
        try {
          const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
          expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
          expect(stdout).toContain(`stale Myco entry in ${file}: the top-level "myco" MCP server; binary ${binary} is missing.`);
          expect(fs.readFileSync(file)).toEqual(before);
          expect((readJson(hooksFile).hooks as Record<string, unknown[]>).Stop).toContainEqual(staleHook);
          if (args.length === 0) {
            expect(hookCommands(readJson(hooksFile).hooks).some(command => command.includes('--credential registry'))).toBe(true);
            expect(hookCommands(readJson(hooksFile).hooks)).toContain('echo mine');
          }
        } finally { clearTimeout(timeout); if (child.exitCode === null) { child.kill(); await child.exited; } }
      }
      expect(m.rig.rows('sessions')).toBeGreaterThan(0);
    } finally { await server.stop(true); }
  });

  it('stops before its first change when another installation holds the agents\' settings, and names the flag', async () => {
    fs.writeFileSync(path.join(m.legacyHome, 'claims', 'symbiont-config.json'), JSON.stringify({ subsystem: 'symbiont-config', owner: '/elsewhere/.myco-other', pid: 1, claimed_at: 1 }));
    const unchanged = untouched();
    for (const args of [['--dry-run'], []]) {
      const result = await m.run(args);
      expect(result.ok).toBe(false);
      expect(result.err.join('\n')).toContain('/elsewhere/.myco-other holds your agents\' settings');
      expect(result.err.join('\n')).toContain('add `--legacy-home /elsewhere/.myco-other`');
      expect(result.err.join('\n')).toContain('Nothing was changed.');
      unchanged();
    }
  });
});

describe('myco cutover on two 1.4 homes, one pinned as the 2.0 home (the owner\'s layout)', () => {
  it('stops the pinned home\'s daemon, points both homes\' claims at it, and takes 1.4 out of every agent', async () => {
    const m = await machine({ legacyHome: '.myco-dev' });
    const heldHome = process.env.HOME;
    process.env.HOME = m.home;
    try {
      // ~/.myco is a 1.4 home too: a vault of its own, its claim, and the pin to ~/.myco-dev.
      const prod = path.join(m.home, '.myco');
      const prodVault = path.join(prod, 'groves', 'grove_p', 'myco.db');
      fs.mkdirSync(path.dirname(prodVault), { recursive: true });
      const db = new Database(prodVault);
      db.exec(fs.readFileSync(new URL('../fixtures/legacy/vault-v76.sql', import.meta.url), 'utf8'));
      db.run('PRAGMA foreign_keys = OFF');
      db.run(`INSERT INTO spores (id, project_id, agent_id, observation_type, status, content, created_at) VALUES ('prod-1', ?, 'user', 'gotcha', 'active', 'from ~/.myco', ?)`, [PROJECT, NOW_S]);
      db.run('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
      fs.renameSync(path.join(m.legacyHome, 'claims'), path.join(prod, 'claims'));
      fs.writeFileSync(path.join(prod, 'claims', 'symbiont-config.json'), JSON.stringify({ subsystem: 'symbiont-config', owner: prod, pid: 1, claimed_at: 1 }));
      fs.writeFileSync(path.join(prod, 'runtime.home'), `${m.legacyHome}\n`);
      // The member lives in the pinned home.
      writeDeploymentMembership({ serverUrl: SERVER, token: m.rig.token, tokenId: m.rig.tokenId, machineId: TEST_MACHINE_ID, joinedAt: Date.now(), updatedAt: Date.now() }, { mycoHome: m.legacyHome });
      const devBin = path.join(m.legacyHome, 'bin', 'myco');
      const copilotMcp = path.join(m.home, '.copilot', 'mcp-config.json');
      writeJson(copilotMcp, { mcpServers: { myco: { type: 'stdio', command: devBin, args: ['mcp'] } } });
      writeJson(settingsFile(), { ...readJson(settingsFile()), mcpServers: { myco: { type: 'stdio', command: devBin, args: ['mcp'] } } });

      const env: NodeJS.ProcessEnv = { ...process.env, HOME: m.home, MYCO_LAUNCH_AGENTS_DIR: m.agentsDir };
      delete env.MYCO_HOME;
      const args = ['--legacy-home', prod, '--legacy-home', m.legacyHome, '--route', `${PROJECT}=${SERVER}`];
      await successfulCutover(m, [...args, '--dry-run'], { mycoHome: null, env });
      await successfulCutover(m, args, { mycoHome: null, env });
      expect(m.done).toEqual(m.planned[0]);

      expect(bootouts()).toEqual([DAEMON_LABEL]);
      expect(fs.existsSync(path.join(m.agentsDir, `${DAEMON_LABEL}.plist`))).toBe(false);
      expect(claimOwner(prod)).toBe(m.legacyHome);
      expect(claimOwner(m.legacyHome)).toBe(m.legacyHome);
      expect(readJson(copilotMcp).mcpServers).toEqual({});
      expect(readJson(settingsFile()).mcpServers).toEqual({});
      expect(hookCommands(readJson(settingsFile()).hooks).filter((c) => c.includes('hook ')).every((c) => c.includes(CREDENTIAL_FLAG))).toBe(true);
      expect(m.rig.env.sqlite.query(`SELECT id FROM spores ORDER BY id`).all()).toEqual([{ id: 'gotcha-1' }, { id: 'prod-1' }]);
    } finally {
      if (heldHome === undefined) delete process.env.HOME; else process.env.HOME = heldHome;
    }

    function settingsFile() { return path.join(m.home, '.claude', 'settings.json'); }
    function claimOwner(claimsHome: string) { return (readJson(path.join(claimsHome, 'claims', 'symbiont-config.json')) as { owner: string }).owner; }
    function bootouts() { return m.launchctl.calls.filter((c) => c[0] === 'bootout').map((c) => c[c.length - 1].split('/').pop()); }
  });
});
