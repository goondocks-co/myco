import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkMemberMcpResolution } from '@myco/cli/doctor-member.js';
import { REGISTRY_VERSION, writeRegistryEntry, projectsDir, registryKeyFor } from '@myco/member/registry.js';
describe('checkMemberMcpResolution', () => {
  let savedHome: string | undefined;
  let savedMycoHome: string | undefined;
  let homeDir: string;
  beforeEach(() => {
    savedHome = process.env.HOME;
    savedMycoHome = process.env.MYCO_HOME;
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-doctor-mcp-home-'));
    process.env.HOME = homeDir;
    delete process.env.MYCO_HOME;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedMycoHome === undefined) delete process.env.MYCO_HOME; else process.env.MYCO_HOME = savedMycoHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  const member = (root: string, mycoHome: string, projectId: string, serverUrl = 'https://srv.example') => writeRegistryEntry({
    version: REGISTRY_VERSION, projectId, serverUrl, token: 'A'.repeat(43), root, machineId: 'm1', joinedAt: 1, updatedAt: 1,
  }, { mycoHome });

  const reasons = (checks: Awaited<ReturnType<typeof checkMemberMcpResolution>>) =>
    checks.filter((c) => c.name === 'Member MCP resolution')
      .map((c) => ({ reason: c.reason ?? null, symbiont: c.symbiont ?? null, scope: c.scope ?? null, status: c.status }));

  /** Claude Code's remote entry: the URL a host dials, and the helper that mints its headers. */
  const remote = (url: string, helperServer: string) => JSON.stringify({
    mcpServers: { myco: { type: 'http', url: `${url}/mcp`, headersHelper: `/opt/myco member mcp-headers --credential registry --server ${helperServer}` } },
  });
  /** Writes that entry in Claude Code's user-level MCP file. */
  const writeRemote = (url: string, helperServer: string) =>
    fs.writeFileSync(path.join(homeDir, '.claude.json'), remote(url, helperServer));

  it('warns when the headers a helper mints are sent to another Deployment', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-doctor-mcp-proj-'));
    fs.mkdirSync(path.join(root, '.myco'));
    member(root, path.join(homeDir, '.myco'), 'proj_1');
    // The URL names A; the helper mints for B.
    writeRemote('https://srv.example', 'https://other.example');

    const found = await checkMemberMcpResolution(path.join(root, '.myco'), process.env);
    expect(reasons(found)).toContainEqual({ reason: 'mcp_server_mismatch', symbiont: 'claude-code', scope: 'global', status: 'warn' });
    // The entry is wrong wherever it is read from, so it names no root.
    expect(found.find((c) => c.reason === 'mcp_server_mismatch')?.root).toBeUndefined();
  });

  it('warns when an entry agrees with itself but names a Deployment this project is not a member of', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-doctor-mcp-proj-'));
    fs.mkdirSync(path.join(root, '.myco'));
    // The membership is on A; the entry pairs B with B.
    member(root, path.join(homeDir, '.myco'), 'proj_1');
    writeRemote('https://other.example', 'https://other.example');

    const found = await checkMemberMcpResolution(path.join(root, '.myco'), process.env);
    expect(reasons(found)).toContainEqual({ reason: 'mcp_server_stale', symbiont: 'claude-code', scope: 'global', status: 'warn' });
    // True of this project alone, so it carries the root it was asked about.
    expect(found.find((c) => c.reason === 'mcp_server_stale')?.root).toBe(root);
  });

});

describe('checkMemberMcpResolution reading the registry for a report', () => {
  let savedHome: string | undefined;
  let homeDir: string;
  beforeEach(() => {
    savedHome = process.env.HOME;
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-strict-home-'));
    process.env.HOME = homeDir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  /** A project whose membership is a v1 entry, written where the registry keeps it. */
  function legacyMember(): { root: string; mycoHome: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-strict-proj-'));
    fs.mkdirSync(path.join(root, '.myco'));
    const mycoHome = path.join(homeDir, '.myco');
    const projects = projectsDir(mycoHome);
    fs.mkdirSync(projects, { recursive: true });
    fs.writeFileSync(path.join(projects, `${registryKeyFor(root)}.json`), JSON.stringify({
      version: 1, projectId: 'proj_1', serverUrl: 'https://srv.example/', token: 'A'.repeat(43),
      root, machineId: 'm1', joinedAt: 1, updatedAt: 1,
    }), { mode: 0o600 });
    fs.mkdirSync(path.join(homeDir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: { myco: { type: 'stdio', command: '/opt/myco', args: ['mcp', '--credential', 'registry'] } },
    }));
    return { root, mycoHome };
  }

  const version = (mycoHome: string, root: string) =>
    (JSON.parse(fs.readFileSync(path.join(projectsDir(mycoHome), `${registryKeyFor(root)}.json`), 'utf-8')) as { version: number }).version;

  it('reads a v1 membership where it stands, leaving the entry at the version it was written at', async () => {
    const { root, mycoHome } = legacyMember();
    const env = { ...process.env, MYCO_HOME: mycoHome };

    const checks = await checkMemberMcpResolution(path.join(root, '.myco'), env, { registryRead: 'strict' });
    expect(checks.some((c) => c.reason === 'mcp_entry_stdio' && c.symbiont === 'cursor')).toBe(true);
    expect(version(mycoHome, root)).toBe(1);
  });
});
