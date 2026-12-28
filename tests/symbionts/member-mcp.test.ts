/**
 * The member's MCP server, written beside the member hooks on join and removed
 * on leave: the Deployment's remote `/mcp` with a headers helper for a host
 * that takes one (Codex, Claude Code), else the symbiont's own stdio launcher carrying the
 * credential flag. The template shape is untouched — the launcher stays a
 * stdio command — so `mcp-template-shape.test.ts` keeps holding it.
 */
import { beforeEach, afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { CREDENTIAL_FLAG } from '@myco/member/constants.js';
import { REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { resolveMycoHome } from '@myco/paths/home.js';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { MemberMcpConflictError, SymbiontInstaller, resolveManagedBinaryPath } from '@myco/symbionts/installer.js';
import { MEMBER_MCP_LEVERS } from '@myco/symbionts/member-hooks.js';

const SERVER_URL = 'https://myco.example';
const helperFor = (source: string): string => `${resolveManagedBinaryPath()} member mcp-headers ${CREDENTIAL_FLAG} ${source} --server ${SERVER_URL}`;
/** Claude Code's remote entry: the JSON host keeps `type` and the levers. */
const claudeRemote = () => ({ type: 'http', url: `${SERVER_URL}/mcp`, headersHelper: helperFor('registry'), ...MEMBER_MCP_LEVERS });

/** Record `root` as a member of a Deployment in the home the installer resolves for it. */
function joinRoot(root: string): void {
  writeRegistryEntry({
    version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: `${SERVER_URL}/`, token: 'A'.repeat(43), root, machineId: 'm1', joinedAt: 1, updatedAt: 1,
  }, { mycoHome: resolveMycoHome({ cwd: root }) });
}

const roots: string[] = [];
let previousHome: string | undefined;
beforeEach(() => { previousHome = process.env.HOME; });
afterEach(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
afterEach(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); roots.length = 0; });

function memberInstaller(name: string): { installer: SymbiontInstaller; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-mcp-'));
  roots.push(root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  process.env.HOME = home;
  const manifest = loadManifests().find((m) => m.name === name);
  if (!manifest) throw new Error(`no manifest ${name}`);
  return { installer: new SymbiontInstaller(manifest, root, resolvePackageRoot(), false), root };
}

describe('the member MCP server', () => {
  it('refuses foreign and unreadable global Codex entries before any write', () => {
    const { installer, root } = memberInstaller('codex');
    joinRoot(root);
    const globalConfig = path.join(process.env.HOME!, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(globalConfig), { recursive: true });
    const stdio = '[mcp_servers.myco]\ncommand = "/opt/myco"\nargs = ["mcp"]\n';
    try {
      fs.writeFileSync(globalConfig, stdio);
      expect(() => installer.install()).toThrow(MemberMcpConflictError);
      expect(() => installer.install()).toThrow(/another installation/);
      expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);
      expect(fs.readFileSync(globalConfig, 'utf8')).toBe(stdio);

      // A different Deployment owns this global entry.
      fs.writeFileSync(globalConfig, '[mcp_servers.myco]\nurl = "https://elsewhere.example/mcp"\nbearer_token_env_var = "OTHER_TOKEN"\n');
      expect(() => installer.install()).toThrow(/another installation/);
      expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);

      // A global file that cannot be parsed is not "no global config".
      fs.writeFileSync(globalConfig, '[mcp_servers.myco\ncommand = "old"\n');
      expect(() => installer.install()).toThrow(/could not read/);
      expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);

      // A matching Deployment and helper admit refresh while preserving user options.
      fs.writeFileSync(globalConfig, `[mcp_servers.myco]\nurl = "${SERVER_URL}/mcp"\nhttp_headers_helper = "${helperFor('registry')}"\nstartup_timeout_sec = 45\ntool_timeout_sec = 90\n\n[mcp_servers.other]\ncommand = "x"\n`);
      expect(installer.install().mcp).toBe(true);
    } finally {
      fs.rmSync(path.dirname(globalConfig), { recursive: true, force: true });
    }
  });

  it('writes the remote server into Codex\'s TOML server list beside the keys the agent owns, preserving user keys, and removes only its own section', () => {
    const { installer, root } = memberInstaller('codex');
    joinRoot(root);
    const target = path.join(process.env.HOME!, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `model = "gpt-5"\n\n[mcp_servers.myco]\ncommand = "/opt/myco"\nargs = ["mcp", "${CREDENTIAL_FLAG}", "registry"]\nurl = "${SERVER_URL}/mcp"\nhttp_headers_helper = "${helperFor('registry')}"\ncwd = "${root}"\n\n[mcp_servers.other]\ncommand = "x"\n`);
    expect(installer.installMemberMcp()).toBe(true);
    const written = parseToml(fs.readFileSync(target, 'utf8')) as { model: string; mcp_servers: Record<string, Record<string, unknown>> };
    expect(written.model).toBe('gpt-5');
    expect(written.mcp_servers.other).toEqual({ command: 'x' });
    // Codex refuses its whole config when a streamable HTTP server declares a
    // cwd, and reads no launcher from a URL entry: the entry is url + helper alone.
    expect(written.mcp_servers.myco).toEqual({
      url: `${SERVER_URL}/mcp`, http_headers_helper: helperFor('registry'),
    });
    expect(installer.installMemberMcp()).toBe(false);
    expect(installer.uninstallMemberMcp()).toBe(true);
    const after = parseToml(fs.readFileSync(target, 'utf8')) as { mcp_servers: Record<string, unknown> };
    expect(Object.keys(after.mcp_servers)).toEqual(['other']);
    expect(installer.uninstallMemberMcp()).toBe(false);
  });

  it('writes the server into the symbiont\'s server list on install beside the hooks, keeps a foreign server, and removes only its own on uninstall', () => {
    const { installer, root } = memberInstaller('claude-code');
    joinRoot(root);
    const target = path.join(process.env.HOME!, '.claude.json');
    fs.writeFileSync(target, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    const result = installer.install();
    expect({ hooks: result.hooks, mcp: result.mcp }).toEqual({ hooks: true, mcp: true });
    const written = JSON.parse(fs.readFileSync(target, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(written.mcpServers).sort()).toEqual(['myco', 'other']);
    expect(written.mcpServers.myco).toEqual(claudeRemote());
    expect(installer.uninstallMemberMcp()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ mcpServers: { other: { command: 'x' } } });
    expect(installer.uninstallMemberMcp()).toBe(false);
  });
});
