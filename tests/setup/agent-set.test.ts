import { mintMemberToken } from '@myco-server-worker/auth/tokens.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as member from '@myco/cli/member.js';
import * as recordModule from '@myco/symbionts/member-provision-record.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { setupChecks } from '@myco/cli/member-doctor.js';
import { keepCurrent } from '@myco/cli/member-keep-current.js';
import { REPAIR_LOCK } from '@myco/member/keep-current-lock.js';
import { renderSetupStatus } from '@myco/cli/setup-status.js';
import { observeSetupStatus } from '@myco/setup/observe.js';
import { run as setup } from '@myco/cli/setup.js';
import { recordProvision, readProvisionRecord, provisionRecordPath } from '@myco/symbionts/member-provision-record.js';
import { deploymentPath, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { getPluginVersion } from '@myco/version.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';
import { ownerDeployment, ACCOUNT } from './fixtures/owner-deployment.js';

const SERVER = 'https://agents.example';
let scratch: string;
let home: string;
let restore: () => void;
let previousPath: string | undefined;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-agent-set-'));
  home = path.join(scratch, 'myco');
  restore = bindSandboxChildHome(scratch, { MYCO_HOME: home });
  previousPath = process.env.PATH;
  const bin = path.join(process.env.HOME!, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['claude', 'codex', 'copilot', 'agy', 'windsurf']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  writeDeploymentMembership({ serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
});
afterEach(async () => {
  await Promise.all([...children].map(child => new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  })));
  restore();
  if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
  fs.rmSync(scratch, { recursive: true, force: true });
  process.exitCode = 0;
});

const detected = () => ['claude-code', 'codex', 'windsurf', 'copilot'];
const status = () => observeSetupStatus(home, { role: 'join', url: SERVER }, { agents: detected, includeCapture: false });
const provision = (agent: string) => member.provisionGlobally(agent, null, home, { serverUrl: SERVER });
const refresh = () => member.runProvision(['--refresh'], { mycoHome: home, cwd: scratch, agents: detected, stdout: () => {}, stderr: line => { throw new Error(line); } });
const omitCodex = () => recordProvision(home, { version: getPluginVersion(), serverUrl: SERVER, agents: ['claude-code'] }, { replace: true });

it('an empty Windsurf hooks file is no Myco registration and is never enrolled by refresh', async () => {
  provision('claude-code');
  provision('codex');
  const file = path.join(process.env.HOME!, '.codeium', 'windsurf', 'hooks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
  expect(member.memberHarnessStatus('windsurf', home, SERVER).current).toBe(false);
  expect(member.managedMemberHarnesses(home, SERVER)).toEqual(['claude-code', 'codex']);
  const facts = await status();
  expect(facts.find(fact => fact.id === 'machine.agents')?.state).toBe('complete');
  expect(renderSetupStatus(facts)).toContain("Windsurf is installed; Myco doesn't capture it yet. Run myco member provision windsurf to add it.");
  expect(refresh()).toBe(true);
  expect(readProvisionRecord(home)?.agents).toEqual(['claude-code', 'codex']);
  expect(fs.readFileSync(file, 'utf8')).toBe('{}');
});

it('keep-current leaves a torn record alone and logs once until its readable state changes', () => {
  provision('claude-code');
  const file = provisionRecordPath(home);
  const backup = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{not json');
  const errors: string[] = [];
  const log = spyOn(process.stderr, 'write').mockImplementation(chunk => { errors.push(String(chunk)); return true; });
  try {
    expect(keepCurrent(home)).toBeNull();
    expect(keepCurrent(home)).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(file);
    fs.writeFileSync(file, backup);
    recordProvision(home, { version: getPluginVersion(), serverUrl: SERVER, agents: ['claude-code'] });
    expect(keepCurrent(home, { binaryFound: () => true })?.harnesses.map(fact => fact.id)).toEqual(['claude-code']);
    fs.writeFileSync(file, '{not json');
    expect(keepCurrent(home)).toBeNull();
    expect(errors).toHaveLength(2);
    expect(fs.readFileSync(file, 'utf8')).toBe('{not json');
  } finally { log.mockRestore(); }
});

it('read paths stay quiet and an installed agent offer respects a left Deployment conflict', async () => {
  const second = 'https://second.example';
  writeDeploymentMembership({ serverUrl: second, token: 'B'.repeat(43), machineId: 'second', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  provision('claude-code');
  member.provisionGlobally('codex', null, home, { serverUrl: second });
  omitCodex();
  fs.unlinkSync(deploymentPath(second, home));
  const errors: string[] = [];
  const log = spyOn(process.stderr, 'write').mockImplementation(chunk => { errors.push(String(chunk)); return true; });
  try {
    const facts = await status();
    setupChecks(home);
    expect(errors).toEqual([]);
    expect(facts.find(fact => fact.id === 'machine.agents')?.state).toBe('complete');
    const lines = renderSetupStatus(facts).join('\n');
    expect(lines).toContain('second.example');
    expect(lines).toContain('myco login');
    expect(lines).not.toContain('Run myco member provision codex to add it');
  } finally { log.mockRestore(); }
});

it('healing re-reads choices and owned registrations after acquiring the repair lock', () => {
  provision('claude-code');
  provision('codex');
  const original = LifecycleLock.acquire;
  let removed = false;
  const acquire = spyOn(LifecycleLock, 'acquire').mockImplementation((file, opts) => {
    if (!removed && opts?.command === 'myco member reconcile') {
      removed = true;
      expect(member.runProvision(['codex', '--remove'], { mycoHome: home, cwd: scratch, stdout: () => {} })).toBe(true);
      expect(readProvisionRecord(home)?.agents).toEqual(['claude-code']);
    }
    return original(file, opts);
  });
  try {
    expect(member.runProvision(['claude-code', '--server', SERVER], { mycoHome: home, cwd: scratch, stdout: () => {} })).toBe(true);
    expect(removed).toBe(true);
  } finally { acquire.mockRestore(); }
  expect(readProvisionRecord(home)?.agents).toEqual(['claude-code']);
  expect(keepCurrent(home, { binaryFound: () => true })?.harnesses.map(fact => fact.id)).toEqual(['claude-code']);
  expect(fs.existsSync(path.join(process.env.CODEX_HOME!, 'hooks.json'))).toBe(false);
});

const children = new Set<ChildProcess>();
const fixture = path.join(import.meta.dir, 'fixtures/repair-lease.ts');
function repairChild(mode: string, signal: string) {
  const child = spawn(process.execPath, ['--tsconfig-override', path.resolve('tsconfig.json'), fixture, mode, home, signal], {
    cwd: scratch, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  child.stdout!.on('data', data => { output += String(data); });
  child.stderr!.on('data', data => { output += String(data); });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => { children.delete(child); resolve(code); });
  });
  return { child, exited, output: () => output };
}
/**
 * A helper process holding the repair lease until `signal` is written. With `releaseOnAttempt`, this process's first
 * open of the lease file writes the signal, so the helper lets go only once the caller is already trying the lease.
 */
async function helperLease(releaseOnAttempt = false) {
  const signal = path.join(scratch, 'release-helper');
  const holder = repairChild('hold', signal);
  await new Promise<void>((resolve, reject) => {
    holder.child.stdout!.on('data', data => { if (String(data).includes('READY')) resolve(); });
    holder.exited.then(() => reject(new Error('fixture helper exited before readiness')), reject);
  });
  const lease = path.join(home, 'member', REPAIR_LOCK);
  const open = fs.openSync;
  const attempt = releaseOnAttempt ? spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]) === lease && !fs.existsSync(signal)) fs.writeFileSync(signal, 'release');
    return open(...args);
  }) as typeof fs.openSync) : null;
  return { ...holder, signal, stopWatching: () => attempt?.mockRestore() };
}

for (const operation of ['named', 'batch', 'join', 'healing'] as const) it(operation + ' provision completes before a concurrent remove, which stays removed', async () => {
  provision('claude-code');
  provision('codex');
  let removal: ReturnType<typeof repairChild> | undefined;
  const signal = path.join(scratch, 'remove-requested');
  const beginRemoval = () => {
    if (removal) return;
    removal = repairChild('remove', signal);
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(signal) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    expect(fs.existsSync(signal)).toBe(true);
    expect(JSON.parse(fs.readFileSync(signal, 'utf8'))).toEqual({ wait: true });
    expect(readProvisionRecord(home)?.agents).toContain('codex');
  };
  const originalWrite = recordModule.recordProvision;
  const originalReconcile = recordModule.reconcileProvisionAgents;
  const write = operation === 'healing'
    ? spyOn(recordModule, 'reconcileProvisionAgents').mockImplementation((...args) => {
      beginRemoval();
      return originalReconcile(...args);
    })
    : spyOn(recordModule, 'recordProvision').mockImplementation((h, record, opts) => {
      if (record.agents.length === 1 && record.agents[0] === 'claude-code') beginRemoval();
      return originalWrite(h, record, opts);
    });
  try {
    if (operation === 'join') {
      const root = path.join(scratch, 'repo');
      fs.mkdirSync(root);
      execFileSync('git', ['init', '-q', root]);
      expect(await member.runJoin([SERVER, '--project', 'proj_fixture', '--token-env', 'JOIN_TOKEN', '--provision', 'claude-code', '--no-worker'], {
        mycoHome: home, cwd: root, env: { JOIN_TOKEN: mintMemberToken() },
        fetch: async () => Response.json({ ok: true, blocks: [], settings: {}, projectId: 'proj_fixture' }), stdout: () => {}, stderr: () => {},
      })).not.toBeNull();
    } else expect(member.runProvision([...(operation === 'batch' ? [] : ['claude-code']), '--server', SERVER], { mycoHome: home, cwd: scratch, agents: () => ['claude-code'], stdout: () => {} })).toBe(true);
  } finally { write.mockRestore(); }
  expect(removal).toBeDefined();
  expect(await removal!.exited, removal!.output()).toBe(0);
  expect(readProvisionRecord(home)?.agents).toEqual(['claude-code']);
  expect(keepCurrent(home, { binaryFound: () => true })?.harnesses.map(fact => fact.id)).toEqual(['claude-code']);
  expect(fs.existsSync(path.join(process.env.CODEX_HOME!, 'hooks.json'))).toBe(false);
});

it('healing keeps a hook-trust prompt settled during its registration scan settled', () => {
  provision('claude-code');
  provision('codex');
  recordModule.holdHookTrust(home, 'codex', 'Restart Codex and trust its hooks');
  const pending = readProvisionRecord(home)?.pendingTrust;
  const original = SymbiontInstaller.prototype.memberRegistrationPresent;
  let settled = false;
  const scan = spyOn(SymbiontInstaller.prototype, 'memberRegistrationPresent').mockImplementation(function (this: SymbiontInstaller, ...args) {
    if (!settled) {
      settled = true;
      recordModule.settleHookTrust(home, pending);
      expect(readProvisionRecord(home)?.pendingTrust?.codex).toBeUndefined();
    }
    return original.apply(this, args);
  });
  try {
    const result = keepCurrent(home, { binaryFound: () => true });
    expect(settled).toBe(true);
    expect(readProvisionRecord(home)?.pendingTrust?.codex).toBeUndefined();
    expect(result?.harnesses.find(fact => fact.id === 'codex')?.state).toBe('ready');
  } finally { scan.mockRestore(); }
});

it('healing retains a captured agent and its binary recorded by cutover during the scan', () => {
  provision('claude-code');
  const original = recordModule.reconcileProvisionAgents;
  let binary: string | undefined;
  const reconcile = spyOn(recordModule, 'reconcileProvisionAgents').mockImplementation((...args) => {
    expect(provision('codex').kind).toBe('provisioned');
    binary = readProvisionRecord(home)?.binaries?.codex;
    expect(binary).toBeDefined();
    return original(...args);
  });
  try {
    const result = keepCurrent(home, { binaryFound: () => true });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(readProvisionRecord(home)?.agents).toEqual(['claude-code', 'codex']);
    expect(readProvisionRecord(home)?.binaries?.codex).toBe(binary);
    expect(result?.harnesses.map(fact => fact.id)).toEqual(['claude-code', 'codex']);
  } finally { reconcile.mockRestore(); }
});

it('keep-current stays non-blocking while a helper holds the lease', async () => {
  provision('claude-code');
  const holder = await helperLease();
  try {
    const started = performance.now();
    expect(keepCurrent(home, { binaryFound: () => true })).toBeNull();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(holder.child.exitCode).toBeNull();
  } finally {
    fs.writeFileSync(holder.signal, 'release');
    expect(await holder.exited, holder.output()).toBe(0);
  }
});

it('refresh names the --server remedy for ambiguous joined Deployments without guessing', () => {
  provision('claude-code');
  fs.unlinkSync(provisionRecordPath(home));
  writeDeploymentMembership({ serverUrl: 'https://second.example', token: 'B'.repeat(43), machineId: 'second', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  const errors: string[] = [];
  expect(member.runProvision(['--refresh'], { mycoHome: home, cwd: scratch, stdout: () => {}, stderr: line => errors.push(line) })).toBe(false);
  expect(errors.join('\n')).toContain('name one with --server');
  expect(errors.join('\n')).not.toContain('has not set up');
  expect(readProvisionRecord(home)).toBeNull();
  expect(keepCurrent(home)).toBeNull();
});

for (const missingHooks of [false, true]) it(`manages unrecorded ${missingHooks ? 'deleted' : 'current'} capture while its tools remain on another joined Deployment`, async () => {
  const second = 'https://second.example';
  writeDeploymentMembership({ serverUrl: second, token: 'B'.repeat(43), machineId: 'second', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  provision('claude-code');
  expect(member.provisionGlobally('codex', null, home, { serverUrl: second })).toMatchObject({ kind: 'provisioned' });
  omitCodex();
  if (missingHooks) fs.unlinkSync(path.join(process.env.CODEX_HOME!, 'hooks.json'));
  const file = path.join(process.env.CODEX_HOME!, 'config.toml');
  const before = fs.readFileSync(file, 'utf8');
  expect(member.memberHarnessStatus('codex', home, SERVER)).toMatchObject({ current: !missingHooks, toolsDeployment: second });
  expect(member.managedMemberHarnesses(home, SERVER)).toEqual(['claude-code', 'codex']);
  expect((await status()).find(fact => fact.id === 'machine.agents')?.state).toBe(missingHooks ? 'incomplete' : 'complete');
  expect(setupChecks(home)).toContainEqual(expect.objectContaining({ status: missingHooks ? 'warn' : 'ok', toolsDeployment: second }));
  expect(refresh()).toBe(true);
  expect(readProvisionRecord(home)?.agents).toEqual(['claude-code', 'codex']);
  expect(member.memberHarnessStatus('codex', home, SERVER).current).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

for (const repair of ['refresh', 'provision', 'keep-current'] as const) it(`${repair} records surviving current Codex capture without choosing Copilot`, async () => {
  provision('claude-code');
  expect(provision('codex')).toMatchObject({ kind: 'provisioned' });
  expect(member.memberHarnessStatus('codex', home, SERVER).current).toBe(true);
  omitCodex();
  const before = fs.readFileSync(provisionRecordPath(home), 'utf8');
  expect(member.managedMemberHarnesses(home, SERVER)).toEqual(['claude-code', 'codex']);
  const facts = await status();
  expect(facts.find(fact => fact.id === 'machine.agents')?.state).toBe('complete');
  expect(renderSetupStatus(facts).join('\n')).not.toContain('Codex is installed;');
  expect(setupChecks(home)).toContainEqual(expect.objectContaining({ status: 'ok', detail: expect.stringContaining('claude-code, codex set up by this build') }));
  expect(fs.readFileSync(provisionRecordPath(home), 'utf8')).toBe(before);
  if (repair === 'refresh') expect(refresh()).toBe(true);
  else if (repair === 'provision') expect(member.runProvision(['claude-code', '--server', SERVER], { mycoHome: home, cwd: scratch, stdout: () => {} })).toBe(true);
  else expect(keepCurrent(home, { binaryFound: () => true })?.harnesses.map(fact => fact.id)).toEqual(['claude-code', 'codex']);
  expect(readProvisionRecord(home)?.agents).toEqual(['claude-code', 'codex']);
});

for (const role of ['join', 'create'] as const) it(`${role} first-run journey sets up the detected agents`, async () => {
  const root = path.join(scratch, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  const lines: string[] = [];
  const errors: string[] = [];
  const server = role === 'create' ? ownerDeployment(scratch, home, 'cloudflare') : undefined;
  if (role === 'join') writeRegistryEntry({ version: 2, root, projectId: 'proj_fixture', serverUrl: SERVER, token: 'A'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  const fetchImpl = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const route = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (route === '/health') return Response.json({ ok: true });
    if (route === '/auth/login') return new Response(null, { status: 302, headers: { location: `https://github.com/login/oauth/authorize?client_id=fixture&redirect_uri=${encodeURIComponent(`${SERVER}/auth/callback`)}` } });
    if (route === '/members/status') return Response.json({ target: 'fixture' });
    throw new Error(`unexpected route ${route}`);
  }, { preconnect: () => {} });
  try {
    const args = role === 'join' ? ['--join', SERVER] : ['--create', 'cloudflare', '--account-id', ACCOUNT, '--new', 'Fixture'];
    const code = await setup([...args, '--yes', '--no-runner'], {
      mycoHome: home, cwd: root, ask: async () => null, sleep: async () => {}, fetch: fetchImpl,
      ...server?.deps, agents: () => ['claude-code', 'codex'],
      stdout: line => lines.push(line), stderr: line => errors.push(line),
    });
    expect({ code, errors }).toEqual({ code: 0, errors: [] });
    expect(lines.join('\n')).toContain('Capture is set up for Claude Code, Codex.');
    expect(readProvisionRecord(home)?.agents).toEqual(['claude-code', 'codex']);
    if (role === 'create') {
      const config = JSON.parse(fs.readFileSync(path.join(process.env.HOME!, '.claude.json'), 'utf8'));
      expect(config.projects[fs.realpathSync(root)].mcpServers.myco.args).toEqual(['mcp', '--credential', 'registry', '--root', fs.realpathSync(root)]);
      expect(config.mcpServers?.myco).toBeUndefined();
      const codex = fs.readFileSync(path.join(process.env.CODEX_HOME!, 'config.toml'), 'utf8');
      expect(codex).toContain('args = ["mcp", "--credential", "registry"]');
      expect(codex).toContain('env_vars = ["MYCO_HOME"]');
      expect(codex).not.toContain('http_headers_helper');
    }
  } finally { await server?.close(); }
});
