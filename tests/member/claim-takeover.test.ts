/** Home takeover uses the same provisioned hooks and MCP slots as ordinary member setup. */
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import { Database } from 'bun:sqlite';
import os from 'node:os';
import path from 'node:path';
import { runProvision, provisionAgents, recordNoAgents } from '@myco/cli/member.js';
import { run as update } from '@myco/cli/update.js';
import { readProvisionRecord } from '@myco/member/provision-record.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { claimSubsystem, SYMBIONT_CONFIG_SUBSYSTEM } from '@myco/member/subsystem-claim.js';
import { loadManifests } from '@myco/symbionts/detect.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

const AGENTS = ['claude-code', 'codex', 'cursor', 'cline', 'opencode'];
const SERVER = 'https://myco.example';
let root: string;
let home: string;
let oldHome: string;
let newHome: string;
let restore: () => void;
let configs: string[];
let originals: Map<string, string>;
let savedPath: string | undefined;
const binary = (mycoHome: string) => path.join(mycoHome, 'bin', 'myco');
const put = (file: string, raw: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, raw); };
const membership = (mycoHome: string) => {
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome });
  recordDefaultDeployment(SERVER, { mycoHome });
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-claim-takeover-')));
  home = path.join(root, 'home');
  oldHome = path.join(home, 'old-home');
  newHome = path.join(home, 'new-home');
  fs.mkdirSync(newHome, { recursive: true });
  restore = bindSandboxChildHome(root, { HOME: home, MYCO_HOME: oldHome });
  savedPath = process.env.PATH;
  const tools = path.join(root, 'tools');
  for (const agent of AGENTS) {
    const manifest = loadManifests().find(manifest => manifest.name === agent)!;
    const file = path.join(tools, manifest.binary);
    put(file, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(file, 0o755);
  }
  process.env.PATH = tools + path.delimiter + savedPath;
  membership(oldHome);
  for (const mycoHome of [oldHome, newHome]) {
    put(binary(mycoHome), '#!/bin/sh\necho 2.0.0-alpha.0\n');
    fs.chmodSync(binary(mycoHome), 0o755);
  }
  const activity = path.join(home, '.local/share/opencode/opencode.db');
  fs.mkdirSync(path.dirname(activity), { recursive: true });
  const db = new Database(activity);
  db.run('CREATE TABLE session (id TEXT, time_updated INTEGER, parent_id TEXT)');
  db.close();
  const found = provisionAgents(AGENTS, oldHome, SERVER, null);
  expect(found.skipped).toEqual([]);
  configs = [...new Set(AGENTS.flatMap(agent => {
    const reg = loadManifests().find(manifest => manifest.name === agent)!.registration!;
    return [reg.globalHooksTarget!, ...reg.globalMcpTarget!.slice(0, 1).map(target => target.path)].map(file => path.join(home, file.replace(/^~\//, '')));
  }))];
  for (const file of configs.filter(file => file.endsWith('.ts'))) fs.appendFileSync(file, `\nconst retainedMycoBinary = "${binary(oldHome)}";\n`);
  originals = new Map(configs.map(file => [file, fs.readFileSync(file, 'utf8')]));
  process.env.MYCO_HOME = newHome;
  membership(newHome);
  recordNoAgents(newHome, SERVER);
});

afterEach(() => {
  restore();
  if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});

async function claim() {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')); });
  try {
    await update(['--claim', '--skip-binary'], {
      home: newHome, runnerRecords: () => [],
      refreshMember: async () => {
        if (!runProvision(['--refresh'], { mycoHome: newHome, cwd: root, stdout: line => lines.push(line), stderr: line => lines.push(line) })) throw new Error('refresh failed');
      },
    });
  } finally { log.mockRestore(); }
  expect(process.exitCode ?? 0).toBe(0);
  return lines.join('\n');
}

it('preserves and reports missing-binary entries while the old home still exists without a claim', () => {
  fs.unlinkSync(binary(oldHome));
  const found = provisionAgents(AGENTS, newHome, SERVER, null);
  expect(found.skipped).toHaveLength(AGENTS.length);
  expect(found.skipped.map(agent => agent.reason).join('\n')).toContain('another installation');
  for (const [file, raw] of originals) expect(fs.readFileSync(file, 'utf8')).toBe(raw);
});

it('removes an owned same-home alternate MCP key while preserving an unowned alternate', async () => {
  await claim();
  const file = path.join(home, '.claude.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.servers = { myco: structuredClone(data.mcpServers.myco) };
  data.mcp = { myco: { command: 'unrelated-tool' } };
  put(file, JSON.stringify(data));
  const found = provisionAgents(['claude-code'], newHome, SERVER, null);
  expect(found.skipped).toEqual([]);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(after.servers).toBeUndefined();
  expect(after.mcp.myco).toEqual({ command: 'unrelated-tool' });
  expect(after.mcpServers.myco.headersHelper).toContain(binary(newHome));
});

it('refuses an explicit claim with unreadable agent config before recording inherited agents', async () => {
  claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, oldHome);
  put(path.join(home, '.claude/settings.json'), '{"hooks": --myco-managed');
  const before = readProvisionRecord(newHome);
  let refreshed = false;
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(update(['--claim', '--skip-binary'], { home: newHome, runnerRecords: () => [], refreshMember: async () => { refreshed = true; } })).rejects.toThrow('Could not inspect agent setup');
  } finally { log.mockRestore(); }
  expect(refreshed).toBe(false);
  expect(readProvisionRecord(newHome)).toEqual(before);
});
