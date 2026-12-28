/**
 * `myco member provision <agent> [--root <dir>]` writes an agent's member hooks
 * and MCP entry for a project this machine has already joined, from the
 * recorded membership — the same provisioning `join --provision` runs, reading
 * and writing no token.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { run as runMemberCli, provisionGlobally } from '@myco/cli/member.js';
import { CREDENTIAL_FLAG } from '@myco/member/constants.js';
import { readRegistryEntry, REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { setupChecks } from '@myco/cli/member-doctor.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { hookCommands } from '@myco/symbionts/member-hooks.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';
import { readProvisionRecord } from '@myco/symbionts/member-provision-record.js';

const TOKEN = 'A'.repeat(43);
const SERVER = 'https://myco.example';
let mycoHome: string;
let root: string;
let agentHome: string;
let restoreHome: () => void;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-provision-')));
  agentHome = path.join(root, 'agent-home');
  mycoHome = path.join(agentHome, '.myco');
  fs.mkdirSync(mycoHome, { recursive: true });
  fs.writeFileSync(path.join(mycoHome, 'machine_id'), 'm1');
  restoreHome = bindSandboxChildHome(root, { HOME: agentHome, MYCO_HOME: mycoHome });
  execFileSync('git', ['init', '-q', root]);
});
afterEach(() => {
  restoreHome();
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

const join = () => writeRegistryEntry({
  version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: SERVER, token: TOKEN, root, machineId: 'm1', joinedAt: 1, updatedAt: 1,
}, { mycoHome });

async function provision(args: string[]): Promise<{ out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  await runMemberCli(['provision', ...args], {
    mycoHome, cwd: root, env: {}, packageRoot: resolvePackageRoot(),
    stdin: () => { throw new Error('provision must not read a token'); },
    stdout: (l) => out.push(l), stderr: (l) => err.push(l),
  });
  return { out, err };
}

describe('myco member provision', () => {
  it('replaces a marked stale hook in an outdated member hook group while refreshing capture', () => {
    join();
    provisionGlobally('claude-code', root, mycoHome, { serverUrl: SERVER });
    const file = path.join(agentHome, '.claude', 'settings.json');
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    const stale = { type: 'command', command: `${root}/deleted-install/bin/myco hook stop --myco-managed`, timeout: 3 };
    const bytes = JSON.stringify(stale);
    const outdated = structuredClone(current);
    delete outdated.hooks.PostToolUse;
    delete outdated.hooks.PostToolUseFailure;
    outdated.hooks.Stop[0].hooks[0].timeout = 999;
    outdated.hooks.Stop[0].hooks.push(stale);
    fs.writeFileSync(file, JSON.stringify(outdated));
    provisionGlobally('claude-code', root, mycoHome, { serverUrl: SERVER });
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(after.hooks.PostToolUse).toEqual(current.hooks.PostToolUse);
    expect(after.hooks.PostToolUseFailure).toEqual(current.hooks.PostToolUseFailure);
    const remaining = after.hooks.Stop.flatMap((group: { hooks: unknown[] }) => group.hooks);
    expect(remaining.filter((hook: unknown) => JSON.stringify(hook) === bytes)).toHaveLength(0);
    expect(remaining.filter((hook: { command: string }) => hook.command !== stale.command)).toEqual(current.hooks.Stop.flatMap((group: { hooks: unknown[] }) => group.hooks));
    expect(new SymbiontInstaller(loadManifests().find(m => m.name === 'claude-code')!, root, resolvePackageRoot(), false, mycoHome).forDeployment(SERVER).memberRegistrationCurrent()).toBe(true);
  });

  it('writes the agent\'s hooks and remote MCP entry from the recorded membership, leaves the membership as it was, and reports an unchanged pass', async () => {
    join();
    const before = readRegistryEntry(root, mycoHome);
    const first = await provision(['codex']);
    expect(first.err).toEqual([]);
    expect(first.out).toEqual(['provisioned Codex globally (hooks, tools, skills, settings)']);
    const config = parseToml(fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8')) as { mcp_servers: { myco: { url: string; http_headers_helper: string } } };
    expect(config.mcp_servers.myco.url).toBe(`${SERVER}/mcp`);
    expect(config.mcp_servers.myco.http_headers_helper).toContain(`member mcp-headers ${CREDENTIAL_FLAG} registry --server ${SERVER}`);
    expect(fs.existsSync(path.join(agentHome, '.codex', 'hooks.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);
    expect(fs.readFileSync(path.join(agentHome, '.codex', 'config.toml'), 'utf8')).not.toContain(TOKEN);
    expect(readRegistryEntry(root, mycoHome)).toEqual(before);

    const second = await provision(['codex', '--root', root]);
    expect(second.out).toEqual(['no global registration changes for Codex']);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('refuses before any write when the global Codex config declares a stdio myco server or cannot be parsed, and accepts a remote one with its own options', async () => {
    join();
    const globalConfig = path.join(agentHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(globalConfig), { recursive: true });
    try {
      fs.writeFileSync(globalConfig, '[mcp_servers.myco]\ncommand = "/opt/myco"\nargs = ["mcp"]\n');
      const refused = await provision(['codex']);
      expect(refused.out).toEqual([]);
      expect(refused.err.join('\n')).toContain(globalConfig);
      expect(refused.err.join('\n')).toContain('myco cutover --dry-run');
      expect(process.exitCode).toBe(2);
      expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);

      process.exitCode = 0;
      fs.writeFileSync(globalConfig, '[mcp_servers.myco\ncommand = "old"\n');
      const unreadable = await provision(['codex']);
      expect(unreadable.out).toEqual([]);
      expect(unreadable.err.join('\n')).toContain(`could not read ${globalConfig}`);
      expect(process.exitCode).toBe(2);
      expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);

      process.exitCode = 0;
      fs.writeFileSync(globalConfig, '[mcp_servers.other]\ncommand = "other"\n');
      expect((await provision(['codex'])).out).toEqual(['provisioned Codex globally (hooks, tools, skills, settings)']);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      fs.rmSync(path.dirname(globalConfig), { recursive: true, force: true });
    }
  });
});

/** A Claude Code folder as Claude Code leaves it once it has run there. */
function claudeFolder(folder: string): string {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '.claude.json'), '{}\n');
  return folder;
}

/** The hook commands a folder's settings register; none when the file is absent. */
const hooksIn = (folder: string): string[] => {
  const file = path.join(folder, 'settings.json');
  return fs.existsSync(file) ? hookCommands((JSON.parse(fs.readFileSync(file, 'utf8')) as { hooks?: unknown }).hooks) : [];
};
const joined = (lines: { out: string[]; err: string[] }) => ({ out: lines.out.join('\n'), err: lines.err.join('\n') });
const doctorWords = () => setupChecks(mycoHome).map((check) => `${check.status} ${check.detail}`).join('\n');
const codexHooksSetting = (folder: string) => (parseToml(fs.readFileSync(path.join(folder, 'config.toml'), 'utf8')).features as { hooks?: unknown } | undefined)?.hooks;

/**
 * A person with several accounts for one agent keeps a settings folder per account. Myco sets up the folders the
 * agent's variable names, the person names, Myco set up before, or it finds in the home folder by the agent's markers,
 * each by its real path; it leaves a folder the person retired alone, keeps each folder's own state, removes its
 * entries from every one, never touches a file a folder's link leads outside to, and says in doctor what it knows.
 */
describe('settings folders', () => {
  let variable: string | undefined;
  beforeEach(() => { variable = process.env.CLAUDE_CONFIG_DIR; delete process.env.CLAUDE_CONFIG_DIR; join(); });
  afterEach(() => { if (variable === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = variable; });

  it('sets up a named folder like the default one, keeps it through refusals, says what is configured, and removes it on retirement or removal', async () => {
    const work = claudeFolder(path.join(root, 'accounts', 'claude-work'));
    const { out } = joined(await provision(['claude-code', '--settings-folder', work]));
    expect(out).toContain(`provisioned Claude Code in ${work}`);
    expect(hooksIn(work)).toEqual(hooksIn(path.join(agentHome, '.claude')));
    expect(hooksIn(work).length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(path.join(work, '.claude.json'), 'utf8')).mcpServers).toHaveProperty('myco');
    expect(fs.readdirSync(path.join(work, 'skills')).sort()).toEqual(fs.readdirSync(path.join(agentHome, '.claude', 'skills')).sort());
    expect(readProvisionRecord(mycoHome)?.settingsFolders).toEqual({ 'claude-code': [work] });
    expect(doctorWords()).toContain(`Myco's configuration is in place for Claude Code in ~/.claude (default folder), ${work} (named or set up before); capture from each folder is not checked here.`);

    fs.writeFileSync(path.join(work, '.claude.json'), JSON.stringify({ mcpServers: { myco: { type: 'http', url: 'https://other.example/mcp' } } }));
    expect(provisionGlobally('claude-code', null, mycoHome, { serverUrl: SERVER })).toMatchObject({ detail: expect.stringContaining(`Claude Code in ${work} was not set up`) });
    expect(readProvisionRecord(mycoHome)?.settingsFolders).toEqual({ 'claude-code': [work] });

    const gone = claudeFolder(path.join(root, 'accounts', 'claude-old'));
    await provision(['claude-code', '--settings-folder', gone]);
    fs.rmSync(gone, { recursive: true });
    expect(doctorWords()).toContain(`Claude Code's settings folder ${gone}, set up before, no longer exists.`);
    expect(joined(await provision(['claude-code', '--forget-settings-folder', gone])).out).toContain(`Myco no longer sets up Claude Code in ${gone}.`);
    expect(readProvisionRecord(mycoHome)?.settingsFolders).toEqual({ 'claude-code': [work] });

    fs.writeFileSync(path.join(work, '.claude.json'), '{}\n');
    await provision(['claude-code', '--settings-folder', work]);
    await provision(['claude-code', '--forget-settings-folder', work]);
    expect(hooksIn(work)).toEqual([]);
    expect(readProvisionRecord(mycoHome)?.settingsFolders).toBeUndefined();
    await provision(['claude-code', '--settings-folder', work]);
    expect(joined(await provision(['--remove', 'claude-code'])).out).toContain('Removed');
    for (const folder of [path.join(agentHome, '.claude'), work]) expect(hooksIn(folder)).toEqual([]);
    expect(readProvisionRecord(mycoHome)?.settingsFolders).toBeUndefined();
  });

  it("keeps each folder's own prior settings across provision and removal, and refuses a folder whose files lead outside it", async () => {
    const work = path.join(root, 'codex-work');
    fs.mkdirSync(path.join(agentHome, '.codex'), { recursive: true });
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(agentHome, '.codex', 'config.toml'), '[features]\nhooks = true\n');
    fs.writeFileSync(path.join(work, 'config.toml'), '[features]\nhooks = false\n');
    expect(provisionGlobally('codex', null, mycoHome, { serverUrl: SERVER, namedFolders: [work] })).toMatchObject({ kind: 'provisioned' });
    await provision(['--remove', 'codex']);
    expect([codexHooksSetting(path.join(agentHome, '.codex')), codexHooksSetting(work)]).toEqual([true, false]);

    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, '{}\n');
    const leaking = path.join(root, 'claude-leaking');
    fs.mkdirSync(leaking);
    fs.symlinkSync(outside, path.join(leaking, '.claude.json'));
    expect(joined(await provision(['claude-code', '--settings-folder', leaking])).out).toContain(`leads outside ${leaking}, so nothing in that folder was changed`);
    expect(fs.readFileSync(outside, 'utf8')).toBe('{}\n');
    expect(hooksIn(leaking)).toEqual([]);
  });
});
