import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { recordDefaultDeployment } from '@myco/member/default-deployment.js';
import { writeDeploymentMembership, acquireRegistryLock } from '@myco/member/registry.js';
import { exchangeJoinCode } from '@myco/member/join-code.js';
import { rootKeyFor, markLeft, leftForConnection } from '@myco/member/auto-join.js';
import { autoJoinHold, LEFT_ALONE } from '@myco/member/auto-join-hook.js';
import { cacheMachineSettings } from '@myco/member/machine-settings.js';
import { removeLegacyRegistrations, scanLegacyRegistrations } from '@myco/symbionts/legacy-registrations.js';
import { fakeDeployment, harnessHistory, withHarnessHome } from './helpers/history-fakes.js';

const IMPORT_PLAN = '/import/plan';

const roots: string[] = [];
const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-setup-review-'));
  roots.push(root);
  return root;
};
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const SERVER = 'https://fixture.invalid';

it('keeps invitation bodies at their original authority', async () => {
  const received: string[] = [];
  const destination = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
    received.push(await request.text()); return Response.json({ joined: false });
  } });
  const origin = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.redirect(destination.url, 307) });
  try {
    const result = await exchangeJoinCode({ serverUrl: origin.url.origin, key: 'synthetic-invitation' }, { machineId: 'fixture', timeoutMs: 500 });
    expect(received).toEqual([]);
    expect(result).toMatchObject({ ok: false, code: 'redirect' });
  } finally { await origin.stop(true); await destination.stop(true); }
});

it('retains capture while an ordinary reconnect waits for the registry lease', () => {
  const base = scratch();
  const home = path.join(base, 'myco');
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  writeDeploymentMembership({ serverUrl: SERVER, token: 'mt_' + 'a'.repeat(40), machineId: 'machine', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
  recordDefaultDeployment(SERVER, { mycoHome: home });
  const key = rootKeyFor(root, home);
  markLeft(key, home, 1);
  cacheMachineSettings(SERVER, { leaves: { 'capture.auto_join_roots': [base], 'capture.connect_roots': { [key]: 'proj_fixture' } } }, home);
  const lock = acquireRegistryLock(home);
  expect(lock.acquired).toBe(true);
  if (!lock.acquired) return;
  try {
    const hold = autoJoinHold({ root, hookName: 'session-start', agent: 'claude-code', sessionId: 'fixture', mycoHome: home,
      now: 2, env: { ...process.env, MYCO_TEMPORARY_FOLDERS: path.join(home, 'elsewhere') }, later: () => {} });
    expect(hold).not.toBe(LEFT_ALONE);
    expect(hold !== null && typeof hold === 'object' && hold.spool !== null).toBe(true);
  } finally { lock.lock.release(); }
  expect(leftForConnection(key, home, 'proj_fixture')).toBe('ready');
});

it('preserves unrelated TOML comments during legacy MCP removal', () => {
  const root = scratch();
  const file = path.join(root, '.codex/config.toml');
  const legacy = path.join(root, 'legacy');
  fs.mkdirSync(legacy);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '# user note\nmodel = "custom" # keep this\n\n[mcp_servers.myco]\ncommand = "' + legacy + '/bin/myco"\nargs = ["mcp"]\n\n# the staging server: keep this note\n[mcp_servers.other]\ncommand = "other" # other note\n');
  const scan = scanLegacyRegistrations({ homeDir: root, folders: [], legacyHomes: [legacy] });
  removeLegacyRegistrations(file, scan.findings, [legacy]);
  expect(fs.readFileSync(file, 'utf8')).toContain('# user note\nmodel = "custom" # keep this');
  expect(fs.readFileSync(file, 'utf8')).toContain('command = "other" # other note');
  expect(fs.readFileSync(file, 'utf8')).toContain('# the staging server: keep this note\n[mcp_servers.other]');
  expect(fs.readFileSync(file, 'utf8')).not.toContain('[mcp_servers.myco]');
});

it('refuses executable syntax in binary paths used by direct hook hosts', async () => {
  const { SymbiontInstaller } = await import('@myco/symbionts/installer.js');
  const { loadManifests, resolvePackageRoot } = await import('@myco/symbionts/detect.js');
  const root = scratch();
  const home = path.join(root, 'member;false');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin/myco'), '', { mode: 0o755 });
  const installer = new SymbiontInstaller(loadManifests().find(m => m.name === 'claude-code')!, root, resolvePackageRoot(), false, home);
  expect(() => installer.renderMemberHooks('registry')).toThrow();
});

it('encodes literal shell arguments without executing their contents', async () => {
  const { commandLine } = await import('@goondocks/myco-shared/shell-command');
  const root = scratch();
  const binary = path.join(root, 'echo;literal');
  fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' "$@"\n`, { mode: 0o755 });
  const values = ['$(touch marker)', "one'two", 'space and ; syntax'];
  const output = execFileSync('/bin/sh', ['-c', commandLine([binary, ...values])], { cwd: root, env: process.env, encoding: 'utf8' });
  expect(output.trimEnd().split('\n')).toEqual(values);
  expect(fs.existsSync(path.join(root, 'marker'))).toBe(false);
});

/**
 * A connected repository with one queued history import, one finished harness session recorded in it, and a fake
 * Deployment whose import plan answers 503 until a test changes `server.answers`.
 */
async function historyFixture() {
  const auto = await import('@myco/member/auto-join.js');
  const registry = await import('@myco/member/registry.js');
  const home = scratch(), root = path.join(home, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  registry.writeRegistryEntry({ version: registry.REGISTRY_VERSION, root, serverUrl: SERVER, projectId: 'proj_fixture', token: 'mt_' + 'a'.repeat(40), machineId: 'machine', joinedAt: 1, updatedAt: 1, expiresAt: 1e15, refreshAfter: 1e15 }, { mycoHome: home });
  const pending = { root, rootKey: auto.rootKeyFor(root, home), serverUrl: SERVER, projectId: 'proj_fixture', at: 1 };
  auto.queueImport(pending, home);
  auto.markSweepDone(home, 1);
  harnessHistory(home, root);
  restores.push(withHarnessHome(home));
  const server = fakeDeployment({ [IMPORT_PLAN]: new Response('{}', { status: 503 }) });
  return { auto, home, root, pending, server };
}

it('keeps a durable opt-out intact during background connection repair', async () => {
  const { settleConnection } = await import('@myco/cli/member-auto-join.js');
  const { readRegistryEntry } = await import('@myco/member/registry.js');
  const { auto, home, root, pending } = await historyFixture();
  auto.markLeft(pending.rootKey, home, 1, { explicitJoinOnly: true, repository: { root } });
  const entry = readRegistryEntry(root, home)!;
  const deps = { mycoHome: home, now: () => 100, tell: false, fetch: async () => new Response('{}', { status: 503 }) };
  await expect(settleConnection(entry, deps)).rejects.toThrow('was left');
  expect(auto.isLeft(pending.rootKey, home)).toBe(true);
  await settleConnection(entry, { ...deps, explicitJoin: true });
  expect(auto.isLeft(pending.rootKey, home)).toBe(false);
});
