import { afterEach, beforeEach, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/setup.js';
import { run as dryCutover } from '@myco/cli/cutover.js';
import { renderSetupStatus } from '@myco/cli/setup-status.js';
import { observeSetupStatus, type Observation } from '@myco/setup/observe.js';
import { saveSetupFile } from '@myco/setup/answers.js';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { writeRegistryEntry, deploymentPath } from '@myco/member/registry.js';
import { recordProvision } from '@myco/symbionts/member-provision-record.js';
import { newRunnerBearer, runnerRecordPath } from '@myco/runner/runner-registry.js';
import { statusHome, STATUS_URL, STATUS_NOW } from './fixtures/status-home.js';
import { Database } from 'bun:sqlite';
import { provisionGlobally } from '@myco/cli/member.js';
import { writeInstallMarker } from '@myco/install/managed-binary.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

let scratch: string;
let fixture: ReturnType<typeof statusHome>;
let lines: string[];
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-setup-status-'));
  fixture = statusHome(scratch);
  lines = [];
});
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const deps = () => ({
  mycoHome: fixture.home, cwd: scratch, now: () => STATUS_NOW, agents: () => ['claude-code'],
  stdout: (line: string) => lines.push(line), stderr: (line: string) => { throw new Error(line); },
  fetch: Object.assign(async () => { throw new Error('status must not call the network'); }, { preconnect: () => {} }),
  worker: { runner: () => { throw new Error('status must not query services'); } },
});

function snapshot(directory: string): unknown {
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    return [name, stat.mode, stat.mtimeMs, stat.isDirectory() ? snapshot(file) : fs.readFileSync(file).toString('base64')];
  });
}

it('reports missing and elsewhere bindings for the current repository', async () => {
  const root = fixture.repositories[3];
  writeRegistryEntry({ version: 2, root, projectId: 'proj_other', serverUrl: 'https://elsewhere.example', token: 'E'.repeat(43), machineId: 'synthetic', joinedAt: 1, updatedAt: 1 }, { mycoHome: fixture.home });
  await run(['--status', '--join', STATUS_URL], { ...deps(), cwd: root });
  expect(lines.join('\n')).toContain('bound elsewhere (https://elsewhere.example)');
  execFileSync('git', ['init', '-q', path.join(scratch, 'unbound')]);
  lines = [];
  await run(['--status', '--join', STATUS_URL], { ...deps(), cwd: path.join(scratch, 'unbound') });
  expect(lines.join('\n')).toContain('unbound: missing. Run myco member join');
});

it('keeps complete status at zero and unreadable observations at four', async () => {
  recordDefaultDeployment(STATUS_URL, { mycoHome: fixture.home });
  recordProvision(fixture.home, { serverUrl: STATUS_URL, agents: [], version: 'synthetic', at: 1 }, { replace: true });
  expect(await run(['--status', '--no-agents'], deps())).toBe(0);
  fs.writeFileSync(deploymentPath(STATUS_URL, fixture.home), '{', { mode: 0o600 });
  lines = [];
  expect(await run(['--status'], deps())).toBe(4);
});

it('reports valid runners alongside unreadable records and deduplicates a joined runner', async () => {
  const bad = runnerRecordPath('https://bad.example', fixture.home);
  fs.mkdirSync(path.dirname(bad), { recursive: true });
  fs.writeFileSync(bad, '{', { mode: 0o600 });
  const good = runnerRecordPath(STATUS_URL, fixture.home);
  fs.mkdirSync(path.dirname(good), { recursive: true });
  fs.writeFileSync(good, JSON.stringify({ version: 1, serverUrl: STATUS_URL, name: 'Synthetic runner', token: newRunnerBearer(), runnerId: 'rn_synthetic', deploymentId: 'synthetic' }), { mode: 0o600 });
  for (const runWork of [true, false]) {
    lines = [];
    saveSetupFile(fixture.home, { version: 1, answers: { role: 'join', url: STATUS_URL, runWork, runnerService: 'skip', noAgents: true }, consented: {} });
    expect(await run(['--status'], deps())).toBe(4);
    expect(lines.filter(line => line.includes('Runner: live: Synthetic runner'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('Runner: This machine does not');
    expect(lines.join('\n')).toContain('Could not read Runner');
  }
});

it('uses the shared repository binding from a linked worktree without caching a verdict', async () => {
  const main = fixture.repositories[3];
  execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Synthetic fixture'], { cwd: main });
  const linked = path.join(scratch, 'linked');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'synthetic-linked', linked], { cwd: main });
  const before = snapshot(scratch);
  await run(['--status'], { ...deps(), cwd: linked });
  expect(lines.join('\n')).toContain(`${main}: bound here.`);
  expect(snapshot(scratch)).toEqual(before);
});

it('separates split repository counts and capture, with home facts above default-first groups', async () => {
  const other = 'https://alpha.example';
  fixture = statusHome(path.join(scratch, 'split'), [STATUS_URL, other]);
  recordDefaultDeployment(STATUS_URL, { mycoHome: fixture.home });
  const before = snapshot(scratch);
  await run(['--status'], deps());
  const text = lines.join('\n');
  const first = text.slice(text.indexOf(`Deployment ${STATUS_URL}`), text.indexOf(`Deployment ${other}`));
  const second = text.slice(text.indexOf(`Deployment ${other}`));
  expect(first).toContain(`6 repositories send to ${STATUS_URL}`);
  expect(second).toContain(`6 repositories send to ${other}`);
  expect(first).toContain('Capture: 6 repositories: 5 without a delivery problem; 1 needs attention.');
  expect(second).toContain('Capture: 6 repositories: capture in progress.');
  expect(first).not.toContain(fixture.repositories[6]);
  expect(second).not.toContain(fixture.repositories[0]);
  expect(lines.filter(line => line.startsWith('Agent hooks:'))).toHaveLength(1);
  expect(lines.filter(line => line.startsWith('Default Deployment:'))).toHaveLength(1);
  expect(text.indexOf('Agent hooks:')).toBeLessThan(text.indexOf('Deployment https:'));
  expect(second).not.toContain('needs attention');
  expect(text).toContain('1 delivery refusal in the last 7 UTC days');
  expect(text).not.toContain('0 unreadable log lines');
  expect(text).not.toContain('..');
  expect(snapshot(scratch)).toEqual(before);
  lines = [];
  await run(['--status', '--json'], deps());
  const facts = JSON.parse(lines[0]).observations as Observation[];
  for (const id of ['legacy', 'default', 'machine.agents']) {
    expect(facts.filter(fact => fact.id === id)).toHaveLength(1);
    expect(facts.find(fact => fact.id === id)).not.toHaveProperty('deployment');
  }
  lines = [];
  await run(['--status'], { ...deps(), cwd: fixture.repositories[7] });
  expect(lines.filter(line => line.includes('bound here'))).toEqual([`  Repository: ${fixture.repositories[7]}: bound here.`]);
});

it('uses recorded global hooks even when saved answers declined agents for another Deployment', async () => {
  const other = 'https://hooks.example';
  recordProvision(fixture.home, { serverUrl: other, agents: ['claude-code'], version: 'stale-version', at: 1 });
  const facts = await observeSetupStatus(fixture.home, { role: 'join', url: STATUS_URL, noAgents: true }, deps());
  expect(facts.find(fact => fact.id === 'machine.agents')).toMatchObject({ detail: 'stale', state: 'incomplete', hooksDeployment: other });
  expect(renderSetupStatus(facts).join('\n')).toContain('Agent hooks: Out of date; run myco member provision --refresh.');
});

for (const explicit of [true, false]) it(`status and dry run confirm the same ${explicit ? 'explicit legacy homes' : 'legacy home directory'} source set`, async () => {
  const legacyHomeDir = path.join(scratch, 'source-home');
  const sourceHome = path.join(legacyHomeDir, explicit ? 'retained' : '.myco');
  const vault = path.join(sourceHome, 'groves', 'retained', 'myco.db');
  fs.mkdirSync(path.dirname(vault), { recursive: true });
  const db = new Database(vault);
  db.exec(fs.readFileSync(new URL('../fixtures/legacy/vault-v76.sql', import.meta.url), 'utf8'));
  db.run("INSERT INTO sessions (id, project_id, project_root, agent, started_at, ended_at, status, created_at) VALUES ('source-session', 'proj_status_1', ?, 'claude-code', 1700000000, 1700000060, 'completed', 1700000000)", [fixture.repositories[0]]);
  db.close();
  const bytes = fs.readFileSync(vault);
  let passes = 0;
  const fetch = Object.assign(async (_input: unknown, init?: RequestInit) => {
    passes++;
    const body = JSON.parse(String(init?.body)) as { eventGroups: string[][] };
    return Response.json({ persisted: true, confirmed: true, eventIds: body.eventGroups.flat(), sporeIds: [], lineageIds: [], projectState: 'active' });
  }, { preconnect: () => {} });
  const facts = await observeSetupStatus(fixture.home, {}, { ...deps(), fetch, legacyHomeDir, ...(explicit ? { legacyHomes: [sourceHome] } : {}) });
  expect(facts.find(fact => fact.id === 'legacy')?.detail).toMatch(/^moved /);
  expect(passes).toBe(1);
  expect(await dryCutover(['--dry-run', ...(explicit ? ['--legacy-home', sourceHome] : [])], {
    mycoHome: fixture.home, env: { ...process.env, HOME: legacyHomeDir }, machineId: 'synthetic-machine', fetch,
    stdout: line => lines.push(line), stderr: line => { throw new Error(line); },
  })).toBe(true);
  expect(passes).toBe(1);
  expect(lines.join('\n')).toContain('Importing earlier agent transcripts is optional');
  expect(fs.readFileSync(vault)).toEqual(bytes);
});

it('says nothing is captured when 1.4 hook entries point at the installed 2.x binary', async () => {
  const restore = bindSandboxChildHome(scratch, { MYCO_HOME: fixture.home });
  try {
    const binary = path.join(fixture.home, 'bin', 'myco');
    const stamp = path.join(scratch, 'executed');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, `#!/bin/sh\necho ran > ${JSON.stringify(stamp)}\n`, { mode: 0o755 });
    writeInstallMarker(fixture.home, {
      channel: 'alpha', source: 'curl', version: '2.0.0-alpha.29', bin: binary,
      binary_sha256: createHash('sha256').update(fs.readFileSync(binary)).digest('hex'),
    });
    const settings = path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `${binary} hook session-start --myco-managed` }] }] } }));
    const facts = await observeSetupStatus(fixture.home, { role: 'join', url: STATUS_URL }, deps());
    expect(facts.find(fact => fact.id === 'machine.agents')).toMatchObject({ state: 'incomplete', detail: 'legacy-hooks-idle' });
    expect(await run(['--status'], deps())).toBe(3);
    expect(lines.find(line => line.includes('Agent hooks:'))).toContain('Agents still have Myco 1.4 hook entries; nothing is captured until the move finishes. Run myco setup --cutover.');
    expect(fs.existsSync(stamp)).toBe(false);
  } finally { restore(); }
});

it('reports current capture and stale-blocked tools with the delete-then-refresh remedy', async () => {
  const restore = bindSandboxChildHome(scratch, { MYCO_HOME: fixture.home });
  try {
    provisionGlobally('claude-code', null, fixture.home, { serverUrl: STATUS_URL });
    const file = path.join(process.env.HOME!, '.claude.json');
    const binary = path.join(scratch, 'deleted-install', 'bin', 'myco');
    const before = JSON.stringify({ mcpServers: { myco: { command: binary } } });
    fs.writeFileSync(file, before);
    await run(['--status'], deps());
    const row = lines.find(line => line.startsWith('Agent hooks:'))!;
    expect(row).toContain('Capture is set up.');
    expect(row).toContain(`stale Myco entry in ${file}`);
    expect(row).toContain('the top-level "myco" MCP server');
    expect(row).toContain(`binary ${binary} is missing`);
    expect(row).toContain('tools are not set up because this entry occupies their place');
    expect(row).toContain('You may delete it, then run myco member provision --refresh.');
    expect(row).not.toMatch(/Out of date|held elsewhere|another installation/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    const settings = path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json');
    const data = JSON.parse(fs.readFileSync(settings, 'utf8'));
    data.hooks.Stop[0].hooks[0].timeout = 999;
    fs.writeFileSync(settings, JSON.stringify(data));
    lines = [];
    await run(['--status'], deps());
    expect(lines.find(line => line.startsWith('Agent hooks:'))).toContain('Out of date');
  } finally { restore(); }
});
