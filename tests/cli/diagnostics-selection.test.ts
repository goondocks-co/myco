import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { runExport } from '@myco/cli/member.js';
import { CREDENTIAL_FLAG } from '@myco/member/constants.js';

const NOW = 1_800_000_000_000;
const SERVER = 'https://srv.example';

let sandbox: string;
let mycoHome: string;
let home: string;
const saved: Array<[string, string | undefined]> = [];

beforeEach(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-selection-')));
  home = path.join(sandbox, 'home');
  mycoHome = path.join(home, '.myco');
  fs.mkdirSync(mycoHome, { recursive: true });
  for (const key of ['HOME', 'MYCO_SANDBOX_ROOT', 'MYCO_HOME']) saved.push([key, process.env[key]]);
  process.env.HOME = home;
  process.env.MYCO_SANDBOX_ROOT = sandbox;
  delete process.env.MYCO_HOME;
});

afterEach(() => {
  for (const [key, value] of saved.splice(0)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

/** A registered project on disk: a Git repository this machine is a member of. */
function project(name: string, projectId: string, server = SERVER): string {
  const root = path.join(sandbox, name);
  fs.mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeRegistryEntry({
    version: REGISTRY_VERSION, projectId, serverUrl: `${server}/`, token: 'A'.repeat(43),
    root, machineId: 'm1', joinedAt: 1, updatedAt: 1,
  }, { mycoHome });
  return root;
}

const writeJson = (file: string, body: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body), 'utf-8');
};

/** Cursor takes no headers helper, so its member entry is the stdio bridge carrying the credential flag and the project it starts in. */
const cursorMember = (root: string) => ({ mcpServers: { myco: { type: 'stdio', command: '/opt/myco', args: ['mcp', CREDENTIAL_FLAG, 'registry'], cwd: root } } });

interface CheckFact { name: string; reason: string | null; symbiont: string | null; scope: string | null; root: string | null; status: string }

async function exportAll(): Promise<{ checks: CheckFact[]; selection: { root: string | null; scope: string } }> {
  const lines: string[] = [];
  await runExport(['--all'], { mycoHome, now: () => NOW, stdout: (l) => lines.push(l), stderr: () => {} });
  return JSON.parse(lines.join('\n')) as { checks: CheckFact[]; selection: { root: string | null; scope: string } };
}

const mcpChecks = (checks: CheckFact[]) => checks.filter((c) => c.name === 'Member MCP resolution');

describe('member export --all across two projects', () => {

  it('keeps the affected root on a global entry that names another Deployment', async () => {
    const alpha = project('alpha', 'proj_alpha');
    const beta = project('beta', 'proj_beta', 'https://other.example');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'),
      `[mcp_servers.myco]\nurl = "${SERVER}/mcp"\nhttp_headers_helper = "/opt/myco member mcp-headers ${CREDENTIAL_FLAG} registry --server ${SERVER}"\n`);

    const found = mcpChecks((await exportAll()).checks).filter((c) => c.symbiont === 'codex');
    expect(found.filter((c) => c.reason === 'mcp_entry_http')).toEqual([
      expect.objectContaining({ root: alpha, scope: 'global', status: 'ok' }),
    ]);
    expect(found.filter((c) => c.reason === 'mcp_server_stale')).toEqual([
      expect.objectContaining({ root: beta, scope: 'global', status: 'warn' }),
    ]);
  });

  it('reports the active global entry per project and preserves repository overrides', async () => {
    const alpha = project('alpha', 'proj_alpha');
    const beta = project('beta', 'proj_beta');
    // One global entry, reached from either project.
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'),
      `[mcp_servers.myco]\nurl = "${SERVER}/mcp"\nhttp_headers_helper = "/opt/myco member mcp-headers ${CREDENTIAL_FLAG} registry --server ${SERVER}"\n`, 'utf-8');
    // A project override apiece, each in its own checkout.
    writeJson(path.join(alpha, '.cursor', 'mcp.json'), cursorMember(alpha));
    writeJson(path.join(beta, '.cursor', 'mcp.json'), cursorMember(beta));

    const report = await exportAll();
    expect(report.selection).toMatchObject({ root: null, scope: 'all', membershipPresent: true });

    const overrides = mcpChecks(report.checks).filter((c) => c.scope === 'project' && c.symbiont === 'cursor');
    expect(overrides).toHaveLength(2);
    for (const root of [alpha, beta]) expect(overrides).toContainEqual(expect.objectContaining({
      root, reason: 'mcp_project_override', status: 'warn', toolsDeployment: SERVER,
    }));
    expect(JSON.parse(fs.readFileSync(path.join(alpha, '.cursor', 'mcp.json'), 'utf8'))).toEqual(cursorMember(alpha));
    expect(JSON.parse(fs.readFileSync(path.join(beta, '.cursor', 'mcp.json'), 'utf8'))).toEqual(cursorMember(beta));

    // Each project carries its own tools destination and context.
    const global = mcpChecks(report.checks).filter((c) => c.scope === 'global' && c.symbiont === 'codex');
    expect(global).toHaveLength(2);
    for (const root of [alpha, beta]) expect(global).toContainEqual(expect.objectContaining({ reason: 'mcp_entry_http', root, status: 'ok', toolsDeployment: SERVER }));
  });
});
