import { globalFetchDouble } from '../helpers/global-fetch.js';
import crypto from 'node:crypto';
import { logoutDeployment } from '@myco/symbionts/logout-runtime.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { provisionGlobally, runProvision, provisionBackup } from '@myco/cli/member.js';
import { runHelperVerb } from '@myco/cli/member-helper.js';
import { keepCurrent, reportHarnesses } from '@myco/cli/member-keep-current.js';
import { readProvisionRecord, recordProvision, holdHookTrust } from '@myco/symbionts/member-provision-record.js';
import { writeDeploymentMembership, writeRegistryEntry, deploymentPath, deploymentFeaturesPath, REGISTRY_VERSION } from '@myco/member/registry.js';
import { readDeploymentFeatures, updateProjectContext } from '@myco/member/context-cache.js';
import { MemberSpool } from '@myco/member/spool.js';
import { PROTOCOL_HEADER, MEMBER_PROTOCOL } from '@goondocks/myco-shared/member-protocol';
import { HARNESS_HEALTH_FEATURE } from '@goondocks/myco-shared/harness-health';
import { run as update } from '@myco/cli/update.js';
import { setupChecks } from '@myco/cli/member-doctor.js';
import { run as setup } from '@myco/cli/setup.js';
import { getPluginVersion } from '@myco/version.js';
import { parseProvisionedHarnessReport } from '@myco-server-worker/core/harness-health.js';

const SERVER = 'https://myco.example';
let home: string;
let agentHome: string;
const saved = { HOME: process.env.HOME, MYCO_HOME: process.env.MYCO_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH };
const hooks = () => path.join(agentHome, '.codex', 'hooks.json');
const config = () => path.join(agentHome, '.codex', 'config.toml');
/** A Codex session written after every hook repair these tests hold: the native use a pending trust waits for. */
const useCodexAfterRepair = (file = path.join(agentHome, '.codex/sessions/2026/11/23/rollout-2026-11-23-33333333-3333-3333-3333-333333333333.jsonl')) => {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'private content'); fs.utimesSync(file, Date.now() / 1000 + 60, Date.now() / 1000 + 60);
};
beforeEach(() => {
  agentHome = fs.mkdtempSync(path.join(process.env.ROUTR_TEST_HOME_BASE ?? os.tmpdir(), 'myco-keep-current-'));
  home = path.join(agentHome, 'myco');
  process.env.HOME = agentHome;
  process.env.MYCO_HOME = home;
  process.env.CODEX_HOME = path.join(agentHome, '.codex');
  process.env.CLAUDE_CONFIG_DIR = path.join(agentHome, '.claude');
  const bin = path.join(agentHome, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const binary of ['codex', 'claude']) fs.writeFileSync(path.join(bin, binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
});
afterEach(() => {
  try {
    for (const check of setupChecks(home)) {
      expect(check.detail.toLowerCase()).not.toMatch(/run `?myco doctor/);
      expect(check.detail).not.toContain('..');
      if (check.detail.includes('could not read')) expect(check.detail).toMatch(/Fix the file, then run `myco member provision (?:claude-code|codex)`/);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(agentHome, { recursive: true, force: true });
    process.exitCode = 0;
  }
});

it('the next CLI helper pass restores deleted hooks and MCP byte for byte and preserves unrelated config', async () => {
  fs.mkdirSync(path.dirname(config()), { recursive: true });
  fs.writeFileSync(config(), 'model = "personal-model"\n\n[features]\nhooks = true\n\n[mcp_servers.other]\ncommand = "other"\n');
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  const originalHooks = fs.readFileSync(hooks(), 'utf8');
  const originalConfig = fs.readFileSync(config(), 'utf8');
  fs.unlinkSync(hooks());
  fs.writeFileSync(config(), originalConfig.slice(0, originalConfig.indexOf('[mcp_servers.myco]')));
  await runHelperVerb(['--project', 'proj_test', '--server', SERVER, '--home', home, '--stderr'], { pass: async () => {}, lingerMs: 0 });
  expect(fs.readFileSync(hooks(), 'utf8')).toBe(originalHooks);
  expect(fs.readFileSync(config(), 'utf8')).toBe(originalConfig);
  expect(parseToml(originalConfig)).toMatchObject({ model: 'personal-model', mcp_servers: { other: { command: 'other' } } });
});

it('never overwrites unreadable user config and retries a failed repair without forgetting the harness', () => {
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  fs.writeFileSync(config(), 'invalid TOML [');
  const result = keepCurrent(home);
  expect(result?.harnesses[0]).toMatchObject({ state: 'repair_failed', action: 'Fix the file, then run `myco member provision codex`.' });
  expect(result?.localActions?.codex).toContain('Fix the file, then run `myco member provision codex`.');
  expect(setupChecks(home).map(check => check.detail).join('\n')).toContain('Fix the file, then run `myco member provision codex`.');
  expect(fs.readFileSync(config(), 'utf8')).toBe('invalid TOML [');
  expect(readProvisionRecord(home)?.agents).toEqual(['codex']);
});

it('retains a trust action through offline reporting and unused Codex, then clears the local hold on accepted delivery of later use', async () => {
  const entry = { version: REGISTRY_VERSION, projectId: 'proj_1', root: agentHome, serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 };
  writeRegistryEntry(entry, { mycoHome: home });
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  fs.unlinkSync(hooks());
  const repaired = keepCurrent(home, { binaryFound: () => true });
  expect(repaired?.harnesses[0].state).toBe('trust_required');
  updateProjectContext(new MemberSpool(entry, { mycoHome: home }).dir, home, (cache) => { cache.features = [HARNESS_HEALTH_FEATURE]; });
  await reportHarnesses(repaired, home, Date.now() + 10_000, { entry, fetch: async () => { throw new Error('offline'); } });
  expect(keepCurrent(home, { binaryFound: () => true })?.harnesses[0].state).toBe('trust_required');
  updateProjectContext(new MemberSpool(entry, { mycoHome: home }).dir, home, (cache) => { cache.features = [HARNESS_HEALTH_FEATURE]; });
  const accept = async () => Response.json({ persisted: true }, { headers: { [PROTOCOL_HEADER]: String(MEMBER_PROTOCOL) } });
  await reportHarnesses(repaired, home, Date.now() + 10_000, { entry, fetch: accept });
  expect(keepCurrent(home, { binaryFound: () => true })?.harnesses[0].state).toBe('trust_required');
  useCodexAfterRepair();
  await reportHarnesses(repaired, home, Date.now() + 10_000, { entry, fetch: accept });
  expect(keepCurrent(home, { binaryFound: () => true })?.harnesses[0].state).toBe('ready');
});

function harnessFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (file === home || item.isSymbolicLink()) continue;
      if (item.isDirectory()) walk(file); else if (item.isFile()) files.push(file);
    }
  };
  walk(agentHome);
  return files;
}

it('a healthy pass cannot overwrite a concurrent harness trust approval', () => {
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  const originalRename = fs.renameSync;
  const write = spyOn(fs, 'renameSync');
  write.mockImplementation((oldPath, newPath) => {
    if (String(newPath) === config()) fs.appendFileSync(config(), '\n[projects.personal]\ntrust_level = "trusted"\n');
    return originalRename(oldPath, newPath);
  });
  try {
    fs.appendFileSync(config(), '\n[projects.personal]\ntrust_level = "trusted"\n');
    const before = fs.readFileSync(config());
    keepCurrent(home, { binaryFound: () => true });
    expect(fs.readFileSync(config())).toEqual(before);
    expect(write.mock.calls.some(([, file]) => String(file) === config())).toBe(false);
  } finally { write.mockRestore(); }
});

it('remove opts out through the installer and keeps unrelated settings across helper and update', async () => {
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  fs.appendFileSync(config(), '\n[projects.personal]\ntrust_level = "trusted"\n');
  expect(runProvision(['--remove', 'codex'], { mycoHome: home, cwd: agentHome, stdout: () => {} })).toBe(true);
  expect(readProvisionRecord(home)?.agents).toEqual([]);
  keepCurrent(home, { binaryFound: () => true });
  await update([], { resolveRefs: async () => null, refreshMember: async () => { if (!runProvision(['--refresh'], { mycoHome: home, cwd: agentHome })) throw new Error('refresh failed'); } });
  expect(fs.existsSync(hooks())).toBe(false);
  expect(parseToml(fs.readFileSync(config(), 'utf8')).mcp_servers).toBeUndefined();
  expect(parseToml(fs.readFileSync(config(), 'utf8')).projects).toMatchObject({ personal: { trust_level: 'trusted' } });
});

it('automatic repair keeps bounded backups of changed original config', () => {
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  const stale = fs.readFileSync(config(), 'utf8').replace('hooks = true', 'hooks = false');
  fs.writeFileSync(config(), stale);
  keepCurrent(home, { binaryFound: () => true });
  const root = path.join(home, 'backups');
  const folders = fs.readdirSync(root).filter((name) => name.startsWith('member-provision-'));
  expect(folders).toHaveLength(1);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, folders[0]!, 'manifest.json'), 'utf8'));
  const copy = manifest.entries.find((entry: { original: string }) => entry.original === config());
  expect(fs.readFileSync(copy.backup, 'utf8')).toBe(stale);
  for (let i = 0; i < 12; i++) {
    const dir = path.join(root, `member-provision-2000-${i}`);
    fs.mkdirSync(dir, { recursive: true });
  }
  provisionBackup(home);
  expect(fs.readdirSync(root).filter((name) => name.startsWith('member-provision-')).length).toBeLessThanOrEqual(9);
});

it('shared matcher groups preserve foreign commands on healthy passes and drift repair', () => {
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  const data = JSON.parse(fs.readFileSync(hooks(), 'utf8'));
  const event = Object.keys(data.hooks)[0]!;
  data.hooks[event][0].hooks.push({ type: 'command', command: 'other-tool' });
  fs.writeFileSync(hooks(), JSON.stringify(data));
  const before = fs.readFileSync(hooks());
  keepCurrent(home, { binaryFound: () => true });
  expect(fs.readFileSync(hooks())).toEqual(before);
  data.hooks[event][0].hooks[0].command += ' --stale';
  fs.writeFileSync(hooks(), JSON.stringify(data));
  keepCurrent(home, { binaryFound: () => true });
  const repaired = JSON.parse(fs.readFileSync(hooks(), 'utf8'));
  expect(repaired.hooks[event][0].hooks).toContainEqual({ type: 'command', command: 'other-tool' });
});

const OTHER_SERVER = 'https://other.myco.example';

function toolsHeldElsewhere(agent = 'claude-code'): string {
  writeDeploymentMembership({ serverUrl: OTHER_SERVER, token: 'B'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  provisionGlobally(agent, null, home, { serverUrl: OTHER_SERVER });
  recordProvision(home, { version: 'old', serverUrl: SERVER, agents: [agent] }, { replace: true });
  return agent === 'claude-code' ? path.join(agentHome, '.claude.json') : config();
}

for (const agent of ['claude-code', 'codex']) it(`keeps ${agent}'s tools held by another member Deployment settled while refreshing an older setup version`, async () => {
  const target = toolsHeldElsewhere(agent);
  const priorChecks = setupChecks(home);
  expect(priorChecks.some(check => check.detail.includes('use other.myco.example'))).toBe(true);
  expect(priorChecks.some(check => check.status === 'warn' && check.detail.includes('this is'))).toBe(true);
  expect(priorChecks.map(check => check.detail).join(' ')).toContain('myco member provision --refresh');
  const initialStatus: string[] = [];
  await setup(['--status'], { mycoHome: home, cwd: agentHome, agents: () => [agent], stdout: line => initialStatus.push(line), stderr: line => { throw new Error(line); } });
  expect(initialStatus.join('\n')).toContain('use other.myco.example');
  expect(initialStatus.join('\n')).toContain('myco member provision --refresh');
  expect(readProvisionRecord(home)?.version).toBe('old');
  const before = harnessFiles().map(file => [file, fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]);
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const first = keepCurrent(home, { binaryFound: () => true });
    expect(first?.harnesses).toEqual([{ id: agent, provisioned: true, activityScope: 'deployment', state: 'held_elsewhere', toolsDeployment: OTHER_SERVER }]);
    expect(first?.harnesses[0].action).toBeUndefined();
    expect(readProvisionRecord(home)?.version).toBe(getPluginVersion());
    expect(readProvisionRecord(home)?.agents).toEqual([agent]);
    const stateFile = path.join(home, 'member', `harness-report-${crypto.createHash('sha256').update(SERVER).digest('hex')}.sha256.states`);
    const stateTime = fs.statSync(stateFile).mtimeMs;
    expect(keepCurrent(home, { binaryFound: () => true })).toEqual(first);
    expect(fs.statSync(stateFile).mtimeMs).toBe(stateTime);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0]?.[0])).toContain('use other.myco.example');
    expect(String(stderr.mock.calls[0]?.[0])).not.toContain('member provision');
    expect(harnessFiles().map(file => [file, fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs])).toEqual(before);
    const checks = setupChecks(home);
    expect(checks.every(check => check.status === 'ok')).toBe(true);
    expect(checks[0].detail).toContain('use other.myco.example');
    expect(checks.map(check => check.detail).join(' ')).not.toContain('member provision');
    const lines: string[] = [];
    await setup(['--status'], { mycoHome: home, cwd: agentHome, agents: () => [agent], stdout: line => lines.push(line), stderr: line => { throw new Error(line); }, fetch: globalFetchDouble(async () => { throw new Error('no network in status'); }) });
    expect(lines.join('\n')).toContain(checks[0].detail);
    expect(lines.filter(line => line.includes('Agent hooks:')).join('\n')).not.toContain('member provision');
    expect(fs.readFileSync(target, 'utf8')).toContain(OTHER_SERVER);
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replaceAll(OTHER_SERVER, SERVER));
    expect(keepCurrent(home, { binaryFound: () => true })?.harnesses[0].state).toBe('ready');
  } finally { stderr.mockRestore(); }
});

it('refuses to settle tools pointing at a Deployment this home no longer has a membership for', async () => {
  const target = toolsHeldElsewhere();
  const before = fs.readFileSync(target, 'utf8');
  fs.unlinkSync(deploymentPath(OTHER_SERVER, home));
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
  let result;
  let logged: unknown[][] = [];
  try {
    result = keepCurrent(home, { binaryFound: () => true });
    logged = stderr.mock.calls.map(args => [...args]);
  } finally { stderr.mockRestore(); }
  const fact = result?.harnesses[0];
  expect(fact?.state).toBe('repair_failed');
  expect(fact?.toolsDeployment).toBeUndefined();
  const copy = "Claude Code's Myco tools point at https://other.myco.example; this machine is no longer connected there. Run `myco login https://other.myco.example`, or remove `mcpServers.myco` in `~/.claude.json` and run `myco member provision --refresh`.";
  expect(result?.localActions?.['claude-code']).toBe(copy);
  expect(logged).toEqual([[`[myco] keep-current: ${copy}\n`]]);
  expect(fact?.action).toBe("Claude Code's Myco tools point at a Myco this machine is no longer connected to. Open myco doctor on that machine for its address and reconnection steps.");
  const lines: string[] = [];
  runProvision(['--refresh'], { mycoHome: home, cwd: agentHome, stdout: line => lines.push(line) });
  expect(lines).toEqual([copy]);
  const entry = { version: REGISTRY_VERSION, projectId: 'proj_1', root: agentHome, serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'm1', joinedAt: 1, updatedAt: 1 };
  const dir = new MemberSpool(entry, { mycoHome: home }).dir;
  updateProjectContext(dir, home, cache => { cache.features = [HARNESS_HEALTH_FEATURE]; });
  let report = '';
  await reportHarnesses(result ?? null, home, Date.now() + 10_000, { entry, fetch: async (_input, init) => {
    report = String(init?.body);
    return Response.json({ persisted: true }, { headers: { [PROTOCOL_HEADER]: String(MEMBER_PROTOCOL) } });
  } });
  expect(report).toContain('repair_failed');
  expect(report).not.toContain(OTHER_SERVER);
  expect(report).not.toContain('localActions');
  const checks = setupChecks(home);
  expect(checks).toContainEqual(expect.objectContaining({ status: 'warn', detail: copy }));
  for (const check of checks) {
    expect(check.detail.toLowerCase()).not.toContain('run myco doctor');
    expect(check.detail).not.toContain('..');
    expect(check.detail).not.toContain('member provision claude-code');
    expect(check.detail).not.toContain("stay on");
  }
  expect(parseProvisionedHarnessReport({ harnesses: [fact] })).not.toBeNull();
  expect(readProvisionRecord(home)?.version).toBe('old');
  expect(fs.readFileSync(target, 'utf8')).toBe(before);
  const file = JSON.parse(before);
  delete file.mcpServers.myco;
  fs.writeFileSync(target, JSON.stringify(file));
  expect(runProvision(['--refresh'], { mycoHome: home, cwd: agentHome, stdout: () => {} })).toBe(true);
  expect(JSON.parse(fs.readFileSync(target, 'utf8')).mcpServers.myco.url).toBe(SERVER + '/mcp');
});

it('trust generations survive settlement, partial publication and clock rollback; incapable memberships do not block retirement', async () => {
  const entries = [SERVER, OTHER_SERVER].map((serverUrl, i) => ({ version: REGISTRY_VERSION, root: path.join(agentHome, `project-${i}`), projectId: `proj_${i}`, serverUrl, token: 'A'.repeat(43), machineId: 'machine', joinedAt: 1, updatedAt: 1 }));
  for (const entry of entries) {
    fs.mkdirSync(entry.root, { recursive: true });
    writeRegistryEntry(entry, { mycoHome: home });
    updateProjectContext(new MemberSpool(entry, { mycoHome: home }).dir, home, cache => { cache.features = [HARNESS_HEALTH_FEATURE]; });
  }
  provisionGlobally('codex', null, home, { serverUrl: SERVER });
  useCodexAfterRepair();
  const clock = spyOn(Date, 'now').mockReturnValue(1);
  let calls = 0;
  let previous = 0;
  try {
    for (let generation = 0; generation < 2; generation++) {
      holdHookTrust(home, 'codex', 'Approve capture');
      const held = readProvisionRecord(home)!.pendingTrust!.codex.at;
      expect(held).toBeGreaterThan(previous); previous = held;
      const result = keepCurrent(home, { binaryFound: () => true })!;
      await reportHarnesses(result, home, 10000, { now: () => 1, fetch: async () => { calls++; return Response.json({ persisted: true }); } });
      expect(readProvisionRecord(home)!.pendingTrust?.codex).toBeUndefined();
    }
    expect(calls).toBe(4);
    const recordFile = path.join(home, 'member/provisioned.json');
    const lagging = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    lagging.hookRepairGeneration = previous - 1;
    fs.writeFileSync(recordFile, JSON.stringify(lagging));
    fs.rmSync(path.join(new MemberSpool(entries[1], { mycoHome: home }).dir, 'context'), { recursive: true });
    holdHookTrust(home, 'codex', 'Approve capture');
    expect(readProvisionRecord(home)!.pendingTrust!.codex.at).toBeGreaterThan(previous);
    const pending = keepCurrent(home, { binaryFound: () => true });
    await reportHarnesses(pending, home, 10000, { now: () => 1, fetch: async () => { calls++; return Response.json({ persisted: true }); } });
    expect(readProvisionRecord(home)!.pendingTrust?.codex).toBeDefined();
    updateProjectContext(new MemberSpool(entries[1], { mycoHome: home }).dir, home, cache => { cache.features = []; cache.featuresAt = 1; });
    await reportHarnesses(pending, home, 10000, { now: () => 1, fetch: async () => { calls++; return Response.json({ persisted: true }); } });
    expect(calls).toBe(5);
    expect(readProvisionRecord(home)!.pendingTrust?.codex).toBeUndefined();
  } finally { clock.mockRestore(); }
});

it('last logout and same-URL rejoin after clock rollback cannot reuse acknowledged trust receipts', async () => {
  const entry = { version: REGISTRY_VERSION, root: agentHome, projectId: 'proj_a', serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'machine', joinedAt: 1, updatedAt: 1 };
  const join = () => {
    writeRegistryEntry(entry, { mycoHome: home });
    updateProjectContext(new MemberSpool(entry, { mycoHome: home }).dir, home, cache => { cache.features = [HARNESS_HEALTH_FEATURE]; });
    provisionGlobally('codex', null, home, { serverUrl: SERVER });
  };
  const clock = spyOn(Date, 'now').mockReturnValue(1);
  let calls = 0;
  const ack = async () => { calls++; return Response.json({ persisted: true }); };
  try {
    join(); holdHookTrust(home, 'codex', 'Approve capture');
    const old = readProvisionRecord(home)!.pendingTrust!.codex.at;
    await reportHarnesses(keepCurrent(home, { binaryFound: () => true }), home, 10000, { now: () => 1, fetch: ack });
    expect(calls).toBe(1);
    await logoutDeployment(SERVER, { mode: 'local-only' }, { mycoHome: home, home: agentHome, worker: recordingPlatform(), fetch: async () => { throw new Error('local logout must not dial'); } });
    expect(readProvisionRecord(home)).toBeNull();
    join(); holdHookTrust(home, 'codex', 'Approve capture');
    expect(readProvisionRecord(home)!.pendingTrust!.codex.at).toBeGreaterThan(old);
    await reportHarnesses(keepCurrent(home, { binaryFound: () => true }), home, 10000, { now: () => 1, fetch: ack });
    expect(calls).toBe(2);
  } finally { clock.mockRestore(); }
});

it('a corrupt feature cache cannot turn another Project cache into proof of report incapability', async () => {
  const entries = [SERVER, OTHER_SERVER, OTHER_SERVER, OTHER_SERVER].map((serverUrl, i) => ({ version: REGISTRY_VERSION, root: path.join(agentHome, `cache-project-${i}`), projectId: `proj_${i}`, serverUrl, token: 'A'.repeat(43), machineId: 'machine', joinedAt: 1, updatedAt: 1 }));
  for (const [i, entry] of entries.entries()) {
    fs.mkdirSync(entry.root, { recursive: true }); writeRegistryEntry(entry, { mycoHome: home });
    const spool = new MemberSpool(entry, { mycoHome: home });
    updateProjectContext(spool.dir, home, cache => { cache.features = i === 0 ? [HARNESS_HEALTH_FEATURE] : i === 3 ? ['turn'] : []; cache.featuresAt = i === 3 ? 0 : i + 1; });
  }
  provisionGlobally('codex', null, home, { serverUrl: SERVER }); holdHookTrust(home, 'codex', 'Approve capture'); useCodexAfterRepair();
  const result = keepCurrent(home, { binaryFound: () => true })!;
  const context = path.join(new MemberSpool(entries[2], { mycoHome: home }).dir, 'context');
  fs.writeFileSync(path.join(context, 'project.json'), '{', { mode: 0o600 });
  expect(readDeploymentFeatures(entries[3], home)).toEqual([]);
  const ack = async () => Response.json({ persisted: true });
  await expect(reportHarnesses(result, home, Date.now() + 10000, { fetch: ack })).rejects.toThrow('Project feature cache');
  expect(readProvisionRecord(home)!.pendingTrust?.codex).toBeDefined();
  fs.rmSync(context, { recursive: true });
  const snapshot = deploymentFeaturesPath(OTHER_SERVER, home);
  fs.writeFileSync(snapshot, JSON.stringify({ version: 1, features: [{}], receivedAt: 1 }), { mode: 0o600 });
  await expect(reportHarnesses(result, home, Date.now() + 10000, { fetch: ack })).rejects.toThrow('feature snapshot');
  expect(readProvisionRecord(home)!.pendingTrust?.codex).toBeDefined();
  fs.unlinkSync(snapshot);
  await reportHarnesses(result, home, Date.now() + 10000, { fetch: ack });
  expect(readProvisionRecord(home)!.pendingTrust?.codex).toBeUndefined();
});
