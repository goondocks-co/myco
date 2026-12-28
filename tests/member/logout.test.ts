import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindSandboxChildHome, sandboxChildEnv } from '../../scripts/test-environment.ts';
import { logoutJournalPath } from '@myco/member/logout.js';
import { logoutDeployment, type LogoutRuntimeDeps } from '@myco/symbionts/logout-runtime.js';
import { run as logoutCli } from '@myco/cli/logout.js';
import { deploymentPath, deploymentFeaturesPath, machineSettingsPath, registryEntryPath, readDeploymentMembership, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { defaultDeploymentPath, recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { MemberSpool } from '@myco/member/spool.js';
import { loadManifests } from '@myco/symbionts/detect.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { provisionRecordPath } from '@myco/symbionts/member-provision-record.js';
import { runnerRecordPath } from '@myco/runner/runner-registry.js';
import { executorServiceTarget } from '@myco/cli/worker-service.js';
import { installWorkerService } from '@myco/runner/service.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { memberRig } from './helpers/server.js';
import { autoJoinHold, LEFT_ALONE } from '@myco/member/auto-join-hook.js';
import { rootKeyFor, isLeft, markLeft, listJoinRequests } from '@myco/member/auto-join.js';
import { cacheMachineSettings } from '@myco/member/machine-settings.js';
import { pendingSpool } from '@myco/member/pending.js';
import { execFileSync } from 'node:child_process';

const A = 'https://personal.example';
const B = 'https://work.example';
const PKG = path.resolve(import.meta.dir, '../../packages/myco');
let root: string;
let home: string;
let mycoHome: string;
let restore: () => void;
let requests: Request[];
let deps: LogoutRuntimeDeps;

const claude = () => loadManifests().find((m) => m.name === 'claude-code')!;
const globalInstaller = (url: string) => new SymbiontInstaller(claude(), mycoHome, PKG, false, mycoHome).withoutProjectRoot().forDeployment(url);
function join(url: string, project?: string): string | null {
  const membership = { serverUrl: url, token: `${url}-secret`, machineId: 'machine_test', joinedAt: 1, updatedAt: 1 };
  if (project === undefined) { writeDeploymentMembership(membership, { mycoHome }); return null; }
  const folder = path.join(root, project);
  fs.mkdirSync(folder, { recursive: true });
  writeRegistryEntry({ ...membership, version: 2, projectId: project, root: folder }, { mycoHome });
  return folder;
}
function spool(url: string, projectId: string): string {
  const held = new MemberSpool({ serverUrl: url, projectId }, { mycoHome });
  fs.writeFileSync(path.join(held.dir, 'session_pending.jsonl'), '{"retained":"capture"}\n');
  return held.dir;
}
function bytes(file: string): Buffer { return fs.readFileSync(file); }
function tree(dir: string): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
    const file = path.join(e.parentPath, e.name);
    return [path.relative(dir, file), bytes(file).toString('base64')];
  }));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-logout-'));
  home = path.join(root, 'home');
  mycoHome = path.join(home, '.myco');
  fs.mkdirSync(mycoHome, { recursive: true });
  restore = bindSandboxChildHome(root, { HOME: home, MYCO_HOME: mycoHome });
  requests = [];
  deps = { home, mycoHome, packageRoot: PKG, worker: { platform: 'darwin', runner: recordingPlatform().runner }, fetch: async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ persisted: true, revoked: 1 });
  } };
});
afterEach(() => { restore(); fs.rmSync(root, { recursive: true, force: true }); process.exitCode = 0; });

describe('Deployment-scoped logout', () => {
  it('counts and preserves pending capture only for the leaving Deployment', async () => {
    join(A, 'proj_a'); join(B);
    spool(A, 'proj_a');
    for (const serverUrl of [A, B]) {
      const folder = path.join(home, 'Repos', serverUrl === A ? 'held-personal' : 'held-work');
      fs.mkdirSync(folder, { recursive: true });
      const held = pendingSpool({ root: folder, rootKey: rootKeyFor(folder, mycoHome), serverUrl }, { login: {}, mycoHome, now: 1 })!;
      fs.writeFileSync(path.join(held.dir, 'session.jsonl'), 'retained capture\n');
    }
    const before = tree(path.join(mycoHome, 'member', 'pending'));
    const report = await logoutDeployment(A, { mode: 'revoke' }, deps);
    expect(report.keptSpool.sessions).toBe(2);
    expect(report.keptSpool.paths).toHaveLength(2);
    expect(tree(path.join(mycoHome, 'member', 'pending'))).toEqual(before);
    expect(fs.existsSync(logoutJournalPath(A, mycoHome))).toBe(false);
    expect(fs.existsSync(logoutJournalPath(A, mycoHome).replace(/\.json$/, '.lock'))).toBe(false);
  });

  for (const workCache of ['empty', 'stale', 'unreadable'] as const) it(`leaves former personal repositories out of work auto-join and capture (work cache: ${workCache})`, async () => {
    const homelab = path.join(home, 'Repos', 'homelab');
    fs.mkdirSync(homelab, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: homelab });
    writeRegistryEntry({ version: 2, root: homelab, projectId: 'proj_homelab', serverUrl: A, token: 'personal', machineId: 'machine_test', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    join(B, 'proj_work');
    recordDefaultDeployment(B, { mycoHome });
    cacheMachineSettings(B, { leaves: { 'capture.auto_join_roots': [path.join(home, 'Repos')], 'capture.connect_roots': workCache === 'empty' ? {} : { [rootKeyFor(homelab, mycoHome)]: '' } } }, mycoHome);
    if (workCache === 'unreadable') fs.writeFileSync(machineSettingsPath(B, mycoHome), '{');
    const beforeSettings = bytes(machineSettingsPath(B, mycoHome));
    const beforeB = tree(path.join(mycoHome, 'member', 'pending'));
    const out: string[] = [];
    expect(await logoutCli([A], { ...deps, stdout: (s) => out.push(s) })).toBe(true);
    expect(out.join('\n')).toContain("1 repository won't be captured, here or by another Myco, until you connect it again");
    expect(out.join('\n')).toContain(homelab);
    expect(bytes(machineSettingsPath(B, mycoHome))).toEqual(beforeSettings);
    if (workCache === 'unreadable') cacheMachineSettings(B, { leaves: { 'capture.auto_join_roots': [path.join(home, 'Repos')], 'capture.connect_roots': { [rootKeyFor(homelab, mycoHome)]: '' } } }, mycoHome);
    const steps: Array<() => void> = [];
    const hold = autoJoinHold({ root: homelab, hookName: 'user-prompt-submit', agent: 'claude-code', sessionId: 'personal-session', mycoHome, now: Date.now(), env: { ...process.env, MYCO_TEMPORARY_FOLDERS: path.join(root, 'other-temp') }, later: (step) => steps.push(step) });
    expect(hold).toBe(LEFT_ALONE);
    expect(steps).toEqual([]);
    expect(listJoinRequests(mycoHome)).toEqual([]);
    expect(tree(path.join(mycoHome, 'member', 'pending'))).toEqual(beforeB);
    expect(rootKeyFor(homelab, mycoHome)).toBeTruthy();
    markLeft(rootKeyFor(homelab, mycoHome), mycoHome, Date.now());
    cacheMachineSettings(B, { leaves: { 'capture.connect_roots': {} } }, mycoHome);
    const hook = { root: homelab, hookName: 'user-prompt-submit' as const, agent: 'claude-code', sessionId: 'refreshed-directive', mycoHome, now: Date.now(), env: { ...process.env, MYCO_TEMPORARY_FOLDERS: path.join(root, 'other-temp') }, later: (step: () => void) => steps.push(step) };
    expect(autoJoinHold(hook)).toBe(LEFT_ALONE);
    cacheMachineSettings(B, { leaves: { 'capture.connect_roots': { [rootKeyFor(homelab, mycoHome)]: '' } } }, mycoHome);
    expect(autoJoinHold(hook)).toBe(LEFT_ALONE);
    expect(steps).toEqual([]);
    expect(listJoinRequests(mycoHome)).toEqual([]);
    expect(tree(path.join(mycoHome, 'member', 'pending'))).toEqual(beforeB);
  });

  it('revokes one credential, removes its state and registrations, and keeps its capture', async () => {
    const folder = join(A, 'proj_a')!;
    recordDefaultDeployment(A, { mycoHome });
    globalInstaller(A).install();
    fs.writeFileSync(deploymentFeaturesPath(A, mycoHome), 'features');
    fs.writeFileSync(machineSettingsPath(A, mycoHome), 'settings');
    const dir = spool(A, 'proj_a');
    const before = tree(dir);
    const report = await logoutDeployment(A, { mode: 'revoke' }, deps);
    expect(requests.map((r) => [r.url, r.method, r.headers.get('authorization')])).toEqual([[`${A}/members/credential/revoke`, 'POST', `Bearer ${A}-secret`]]);
    expect(requests[0].headers.has('x-myco-project')).toBe(false);
    expect(await requests[0].text()).toBe('{}');
    for (const file of [deploymentPath(A, mycoHome), deploymentFeaturesPath(A, mycoHome), machineSettingsPath(A, mycoHome), registryEntryPath(folder, mycoHome), defaultDeploymentPath(mycoHome), provisionRecordPath(mycoHome)]) expect(fs.existsSync(file)).toBe(false);
    expect(globalInstaller(A).inspectMemberHooks().member).toBe(false);
    expect(globalInstaller(A).inspectMemberMcp(A).some((e) => e.present)).toBe(false);
    expect(tree(dir)).toEqual(before);
    expect(report.keptSpool.sessions).toBe(1);
    expect(report.revoked).toBe(true);
    expect(fs.existsSync(logoutJournalPath(A, mycoHome))).toBe(false);
    expect(fs.existsSync(logoutJournalPath(A, mycoHome).replace(/\.json$/, '.lock'))).toBe(false);
    await expect(logoutDeployment(A, { mode: 'revoke' }, deps)).rejects.toThrow('No membership matches');
    expect(requests).toHaveLength(1);
  });

  it('revokes through the real server pipeline before removing the local credential', async () => {
    const rig = await memberRig();
    try {
      writeDeploymentMembership({ serverUrl: A, token: rig.token, machineId: 'machine_1', joinedAt: 1, updatedAt: 1 }, { mycoHome });
      const report = await logoutDeployment(A, { mode: 'revoke' }, { ...deps, fetch: rig.fetch });
      expect(report.revoked).toBe(true);
      const response = await rig.fetch(`${A}/members/status`, { method: 'POST', headers: rig.headers(), body: '{}' });
      expect(response.status).toBe(401);
      expect(readDeploymentMembership(A, mycoHome)).toBeNull();
    } finally { rig.env.sqlite.close(); }
  });

  it('re-renders an alternate-key leaving entry under the primary key', async () => {
    join(A); join(B);
    recordDefaultDeployment(A, { mycoHome });
    globalInstaller(A).install();
    const file = globalInstaller(A).memberGlobalTargets().mcp[0];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.servers = data.mcpServers;
    delete data.mcpServers;
    fs.writeFileSync(file, JSON.stringify(data));
    await logoutDeployment(A, { mode: 'revoke' }, deps);
    expect(globalInstaller(B).inspectMemberMcp(B).some((e) => e.namesExpectedDeployment)).toBe(true);
  });

  it('can remove the last membership while preserving a foreign Deployment MCP entry', async () => {
    join(A);
    globalInstaller(A).install();
    const file = globalInstaller(A).memberGlobalTargets().mcp[0];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.mcpServers.myco = globalInstaller(B).renderMemberMcp('registry')!.myco;
    fs.writeFileSync(file, JSON.stringify(data));
    const before = bytes(file);
    await logoutDeployment(A, { mode: 'revoke' }, deps);
    expect(bytes(file)).toEqual(before);
    expect(globalInstaller(A).inspectMemberHooks().member).toBe(false);
    expect(fs.existsSync(logoutJournalPath(A, mycoHome))).toBe(false);
  });

  it('preserves B credentials, bindings, hooks and spool while restoring its one-Deployment global tools', async () => {
    join(A, 'proj_a');
    const folderB = join(B, 'proj_b')!;
    recordDefaultDeployment(B, { mycoHome });
    globalInstaller(B).install();
    const dirA = spool(A, 'proj_a');
    const dirB = spool(B, 'proj_b');
    fs.writeFileSync(deploymentFeaturesPath(B, mycoHome), 'work features');
    fs.writeFileSync(machineSettingsPath(B, mycoHome), 'work machine settings');
    const mcp = path.join(home, '.claude.json');
    const scopeB = JSON.parse(bytes(mcp).toString()).projects[folderB];
    const files = [deploymentPath(B, mycoHome), registryEntryPath(folderB, mycoHome), deploymentFeaturesPath(B, mycoHome), machineSettingsPath(B, mycoHome),
      defaultDeploymentPath(mycoHome), provisionRecordPath(mycoHome), ...globalInstaller(B).memberGlobalTargets().all.filter((f) => f !== mcp && fs.existsSync(f))];
    const snapshots = files.map((f) => [f, bytes(f)] as const);
    const beforeA = tree(dirA);
    const beforeB = tree(dirB);
    await logoutDeployment(A, { mode: 'revoke' }, deps);
    for (const [file, before] of snapshots) expect(bytes(file)).toEqual(before);
    const projects = JSON.parse(bytes(mcp).toString()).projects;
    const { mcpServers: _tools, ...survivor } = scopeB;
    expect(projects?.[folderB]).toEqual(Object.keys(survivor).length === 0 ? undefined : survivor);
    expect(projects?.[path.join(root, 'proj_a')]).toBeUndefined();
    expect(JSON.parse(bytes(mcp).toString()).mcpServers.myco.url).toBe(B + '/mcp');
    expect(tree(dirA)).toEqual(beforeA);
    expect(tree(dirB)).toEqual(beforeB);
    expect(readDeploymentMembership(A, mycoHome)).toBeNull();
  });

  it('keeps local state when unreachable, then permits explicit local-only and reports the still-live credential', async () => {
    join(A);
    deps.fetch = async () => { throw new Error('offline'); };
    await expect(logoutDeployment(A, { mode: 'revoke' }, deps)).rejects.toThrow('could not be reached');
    // An answer that does not say the credential was revoked is no revocation either.
    for (const answer of [Response.json({}), Response.json({ code: 'not_found' }, { status: 404 }), new Response('', { status: 503 })]) {
      deps.fetch = async () => answer.clone();
      await expect(logoutDeployment(A, { mode: 'revoke' }, deps)).rejects.toThrow();
    }
    expect(readDeploymentMembership(A, mycoHome)).not.toBeNull();
    const lines: string[] = [];
    expect(await logoutCli([A, '--local-only'], { ...deps, stdout: (s) => lines.push(s) })).toBe(true);
    expect(lines.join('\n')).toContain('may stay valid on the server until it expires');
    expect(lines.join('\n')).toContain('Settings › People and machines');
  });

  it('refuses an unreadable binding by filename before revocation', async () => {
    const folder = join(A, 'proj_a')!;
    const file = registryEntryPath(folder, mycoHome);
    fs.writeFileSync(file, '{broken');
    await expect(logoutDeployment(A, { mode: 'revoke' }, deps)).rejects.toThrow(file);
    expect(requests).toHaveLength(0);
  });

  it('removes only the target legacy service and leaves runner and B units and records untouched', async () => {
    join(A); join(B);
    const fake = recordingPlatform();
    const binary = path.join(mycoHome, 'bin', 'myco');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    deps.worker = { home, mycoHome, binaryPath: binary, platform: 'darwin', runner: fake.runner };
    const units = [
      installWorkerService(executorServiceTarget(A, deps.worker), [], { runner: fake.runner }),
      installWorkerService(executorServiceTarget(B, deps.worker), [], { runner: fake.runner }),
      installWorkerService(executorServiceTarget(A, deps.worker, 'runner'), [], { runner: fake.runner }),
    ];
    const record = runnerRecordPath(A, mycoHome);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, JSON.stringify({ version: 1, serverUrl: A, name: 'runner', runnerId: 'run_fixture' }), { mode: 0o600 });
    const before = [bytes(units[1].unitFile), bytes(units[2].unitFile), bytes(record)];
    fake.commands.length = 0;
    const report = await logoutDeployment(A, { mode: 'revoke' }, deps);
    expect(report.runner).toBe(true);
    expect(fs.existsSync(units[0].unitFile)).toBe(false);
    expect(bytes(units[1].unitFile)).toEqual(before[0]);
    expect(bytes(units[2].unitFile)).toEqual(before[1]);
    expect(bytes(record)).toEqual(before[2]);
    expect(fake.commands.some((c) => c.includes('myco.runner'))).toBe(false);
  });

  it('refuses a changed credential before touching its service, and a rerun can log the new credential out', async () => {
    join(A);
    const fake = recordingPlatform();
    const binary = path.join(mycoHome, 'bin', 'myco');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    deps.worker = { home, mycoHome, binaryPath: binary, platform: 'darwin', runner: fake.runner };
    const unit = installWorkerService(executorServiceTarget(A, deps.worker), [], { runner: fake.runner });
    const before = bytes(unit.unitFile);
    fake.commands.length = 0;
    deps.checkpoint = (phase) => {
      if (phase === 'local') writeDeploymentMembership({ serverUrl: A, token: 'new-login', machineId: 'machine_test', joinedAt: 1, updatedAt: 2 }, { mycoHome });
    };
    await expect(logoutDeployment(A, { mode: 'revoke' }, deps)).rejects.toThrow('membership changed');
    expect(bytes(unit.unitFile)).toEqual(before);
    expect(fake.commands).toEqual([]);
    deps.checkpoint = undefined;
    await logoutDeployment(A, { mode: 'revoke' }, deps);
    expect(fs.existsSync(unit.unitFile)).toBe(false);
  });
  for (const boundary of ['revoked', 'bindings-removed'] as const) it(`resumes after SIGKILL at ${boundary} against the real server`, async () => {
    const rig = await memberRig();
    let revokes = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (request) => {
      if (new URL(request.url).pathname === '/members/credential/revoke') revokes++;
      return rig.fetch(request);
    } });
    const url = server.url.origin;
    const folder = join(url, 'proj_personal')!;
    writeDeploymentMembership({ serverUrl: url, token: rig.token, machineId: 'machine_1', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    join(B, 'proj_work');
    recordDefaultDeployment(B, { mycoHome });
    const marker = path.join(root, 'checkpoint');
    const source = path.resolve(import.meta.dir, '../../packages/myco/src/symbionts/logout-runtime.ts');
    const script = path.join(root, 'interrupted-real.ts');
    const stop = `fs.writeFileSync(${JSON.stringify(marker)}, 'ready'); Bun.sleepSync(60000);`;
    const pause = boundary === 'revoked' ? `checkpoint: (phase) => { if (phase === 'revoked') { ${stop} } }` : `afterBindingsRemoved: () => { ${stop} }`;
    fs.writeFileSync(script, `import fs from 'node:fs'; import { logoutDeployment } from ${JSON.stringify(source)}; await logoutDeployment(${JSON.stringify(url)}, { mode: 'revoke' }, { mycoHome: ${JSON.stringify(mycoHome)}, home: ${JSON.stringify(home)}, packageRoot: ${JSON.stringify(PKG)}, ${pause} });`);
    const child = Bun.spawn([process.execPath, '--no-env-file', '--tsconfig-override', path.resolve(import.meta.dir, '../../tsconfig.json'), script], {
      cwd: root, env: sandboxChildEnv(root, { HOME: home, MYCO_HOME: mycoHome }), stdout: 'pipe', stderr: 'pipe',
    });
    try {
      const deadline = Date.now() + 8000;
      while (!fs.existsSync(marker) && Date.now() < deadline && child.exitCode === null) await Bun.sleep(20);
      if (!fs.existsSync(marker)) throw new Error(`child did not reach checkpoint: ${await new Response(child.stderr).text()}`);
      child.kill('SIGKILL');
      await child.exited;
      expect(revokes).toBe(1);
      expect(JSON.parse(fs.readFileSync(logoutJournalPath(url, mycoHome), 'utf8')).phase).toBe(boundary === 'revoked' ? 'revoke' : 'local');
      expect(readDeploymentMembership(url, mycoHome)).not.toBeNull();
      expect(fs.existsSync(registryEntryPath(folder, mycoHome))).toBe(boundary === 'revoked');
      const report = await logoutDeployment(url, { mode: 'revoke' }, { ...deps, fetch: globalThis.fetch });
      expect(report.revoked).toBe(true);
      expect(report.leftRoots).toContain(folder);
      expect(isLeft(rootKeyFor(folder, mycoHome), mycoHome)).toBe(true);
      expect(revokes).toBe(boundary === 'revoked' ? 2 : 1);
      expect(fs.existsSync(logoutJournalPath(url, mycoHome))).toBe(false);
      expect(fs.existsSync(logoutJournalPath(url, mycoHome).replace(/\.json$/, '.lock'))).toBe(false);
      expect(readDeploymentMembership(url, mycoHome)).toBeNull();
      expect(readDeploymentMembership(B, mycoHome)).not.toBeNull();
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
      await server.stop(true);
      rig.env.sqlite.close();
    }
  }, 15000);
});
