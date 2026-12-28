import { afterEach, beforeEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { observeLegacyMigration } from '@myco/member/legacy-confirmation.js';
import { readVaultContent } from '@myco/member/legacy-backup.js';
import { readCutoverState, writeCutoverState } from '@myco/member/legacy-migration.js';
import { registryKeyFor, writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

let root: string;
let restore: () => void;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-legacy-correction-'));
  restore = bindSandboxChildHome(root, { MYCO_HOME: path.join(root, 'myco') });
});
afterEach(() => { restore(); fs.rmSync(root, { recursive: true, force: true }); });

function fixture(projects: string[], options: { receipt?: boolean; complete?: boolean; sameName?: boolean; noMembers?: boolean; routes?: boolean } = {}) {
  const home = path.join(root, 'myco');
  const vault = path.join(home, 'groves', 'retained', 'myco.db');
  fs.mkdirSync(path.dirname(vault), { recursive: true });
  const db = new Database(vault);
  db.exec(fs.readFileSync(new URL('../fixtures/legacy/vault-v76.sql', import.meta.url), 'utf8'));
  for (const id of projects) db.run("INSERT INTO sessions (id, project_id, project_root, agent, started_at, ended_at, status, title, created_at) VALUES (?, ?, ?, 'claude-code', 1700000000, 1700000060, 'completed', 'Retained title', 1700000000)",
    [`source-${id}`, id, path.join(root, id, options.sameName ? 'same-name' : id)]);
  db.close();
  if (options.receipt !== false) {
    const stamp = fs.statSync(vault);
    writeCutoverState(home, { backups: {}, migrations: { [vault]: { ...readVaultContent(vault), size: stamp.size, mtimeMs: stamp.mtimeMs,
      projects: Object.fromEntries(projects.map(id => [id, options.complete ? { vault: { state: 'complete', at: 1 } } : {}])) } } });
  }
  const member = (name: string) => ({ serverUrl: `https://${name}.invalid`, token: 'F'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 });
  if (!options.noMembers) for (const name of ['b', 'a']) writeDeploymentMembership(member(name), { mycoHome: home });
  if (options.routes) for (const name of ['a', 'b']) writeRegistryEntry({ ...member(name), version: 2, root: path.join(root, name), projectId: projects[0]! }, { mycoHome: home });
  if (options.noMembers && options.routes) {
    for (const name of ['a', 'b']) {
      const route = { ...member(name), version: 1, root: path.join(root, name), projectId: projects[0]! };
      fs.writeFileSync(path.join(home, 'member', 'projects', registryKeyFor(route.root) + '.json'), JSON.stringify(route), { mode: 0o600 });
    }
    for (const file of fs.readdirSync(path.join(home, 'member', 'deployments'))) fs.unlinkSync(path.join(home, 'member', 'deployments', file));
  }
  return { home, vault, bytes: fs.readFileSync(vault) };
}

function evidence(body: { eventGroups: string[][]; recordIds?: string[] }, last = false) {
  return Response.json({ persisted: true, confirmed: true, projectState: 'archived', eventIds: body.eventGroups.map(group => last ? group.at(-1) : group[0]), recordIds: body.recordIds ?? [], sporeIds: [], lineageIds: [] });
}

it('requires full proof for a vault-complete receipt with no destination', async () => {
  const f = fixture(['proj_shortcut'], { complete: true });
  let proofs = 0;
  const observed = await observeLegacyMigration(f.home, { fetch: async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === '/members/status') return Response.json({ persisted: true, deploymentId: 'one-deployment' });
    const body = JSON.parse(String(init?.body));
    if (body.eventGroups.length === 0) return evidence(body);
    proofs++;
    return Response.json({ persisted: false, code: 'parse' });
  } });
  expect(proofs).toBeGreaterThan(0);
  expect(observed.confirmation).toBe('update-required');
  expect(readCutoverState(f.home).migrations![f.vault]!.projects.proj_shortcut).toEqual({ vault: { state: 'complete', at: 1 } });
  expect(fs.readFileSync(f.vault)).toEqual(f.bytes);
});

function routedProject(home: string, projectId: string, address: string) {
  writeRegistryEntry({ version: 2, root: path.join(root, projectId + '-' + address), projectId,
    serverUrl: 'https://' + address + '.invalid', token: 'F'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
}

it('B3: a sibling project-missing refusal does not remove a competing confirmer', async () => {
  const f = fixture(['proj_a', 'proj_b']);
  routedProject(f.home, 'proj_a', 'b');
  let competingProofs = 0;
  const observed = await observeLegacyMigration(f.home, { fetch: async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/members/status') return Response.json({ persisted: true, deploymentId: url.hostname });
    if (request.headers.get('x-myco-project') === 'proj_a') return Response.json({ persisted: false, code: 'no_project' });
    const body = JSON.parse(String(init?.body));
    if (url.hostname === 'b.invalid' && body.eventGroups.length > 0) competingProofs++;
    return evidence(body);
  } });
  expect(competingProofs).toBe(1);
  expect(observed.confirmation).toBe('ambiguous');
  expect(readCutoverState(f.home).migrations![f.vault]!.projects).toEqual({ proj_a: {}, proj_b: {} });
  expect(fs.readFileSync(f.vault)).toEqual(f.bytes);
});
