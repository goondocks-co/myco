import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { afterEach, beforeEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runLegacyImport } from '@myco/member/legacy-import.js';
import { readVaultContent } from '@myco/member/legacy-backup.js';
import { memberRig, TEST_MACHINE_ID } from './helpers/server.js';
import { observeLegacyMigration } from '@myco/member/legacy-confirmation.js';
import { readCutoverState, writeCutoverState } from '@myco/member/legacy-migration.js';
import { planCutover } from '@myco/cli/cutover.js';
import { writeDeploymentMembership, writeRegistryEntry } from '@myco/member/registry.js';
import { legacyCaptureGuidance } from '@myco/cli/legacy-capture.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

let root: string;
let restore: () => void;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-legacy-evidence-'));
  restore = bindSandboxChildHome(root, { MYCO_HOME: path.join(root, 'myco') });
});
afterEach(() => { restore(); fs.rmSync(root, { recursive: true, force: true }); });

for (const scenario of ['unauthorized', 'ambiguous', 'route-race'] as const) {
  it(`confirms an empty earlier receipt using eligible Deployments: ${scenario}`, async () => {
    const home = path.join(root, 'myco');
    const vault = path.join(home, 'groves', 'retained', 'myco.db');
    const folder = path.join(root, 'removed-repository');
    fs.mkdirSync(path.dirname(vault), { recursive: true });
    const db = new Database(vault);
    db.exec(fs.readFileSync(new URL('../fixtures/legacy/vault-v76.sql', import.meta.url), 'utf8'));
    db.run("INSERT INTO sessions (id, project_id, project_root, agent, started_at, ended_at, status, title, created_at) VALUES ('source', 'proj_old', ?, 'claude-code', 1700000000, 1700000060, 'completed', 'Title', 1700000000)", [folder]);
    db.run("INSERT INTO prompt_batches (id, project_id, session_id, user_prompt, started_at, created_at) VALUES (1, 'proj_old', 'source', 'Retained prompt', 1700000000, 1700000000)");
    db.close();
    const bytes = fs.readFileSync(vault);
    const stamp = fs.statSync(vault);
    writeCutoverState(home, { backups: {}, migrations: { [vault]: { ...readVaultContent(vault), size: stamp.size, mtimeMs: stamp.mtimeMs, projects: { proj_old: {} } } } });
    const member = (name: string) => ({ serverUrl: `https://${name}.invalid`, token: 'F'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 });
    for (const name of ['a', 'b', 'c']) writeDeploymentMembership(member(name), { mycoHome: home });
    const before = readCutoverState(home).migrations![vault]!.projects.proj_old;
    const calls: { host: string; body: Record<string, unknown> }[] = [];
    const observed = await observeLegacyMigration(home, { fetch: async (input, init) => {
      const url = new URL(new Request(input, init).url);
      const host = url.hostname;
      if (url.pathname === '/members/status') return Response.json({ persisted: true, deploymentId: host });
      const body = JSON.parse(String(init?.body));
      calls.push({ host, body });
      if (host === 'b.invalid' && scenario === 'unauthorized') return new Response(null, { status: 401 });
      const holds = host === 'a.invalid' || scenario === 'ambiguous' && host === 'b.invalid';
      if (!holds) return Response.json({ persisted: false, code: 'no_project' });
      if (body.sessions) return Response.json({ persisted: true, confirmed: true, sources: { withTranscript: [], vaultSourced: [] } });
      if (body.eventGroups.length > 0 && scenario === 'route-race') writeRegistryEntry({ ...member('b'), version: 2, root: folder + '-new', projectId: 'proj_old' }, { mycoHome: home });
      return Response.json({ persisted: true, confirmed: true, projectState: 'archived', eventIds: body.eventGroups.flat(), recordIds: body.recordIds ?? [], sporeIds: [], lineageIds: [] });
    } });
    const receipt = readCutoverState(home).migrations![vault]!.projects.proj_old!;
    if (scenario !== 'unauthorized') {
      expect(receipt).toEqual(before!);
      expect(observed.confirmation).toBe(scenario === 'ambiguous' ? 'ambiguous' : 'pending');
      if (scenario === 'ambiguous') expect(legacyCaptureGuidance(observed).hint).toContain('Keep the 1.4 data.');
    } else {
      expect(observed.state).toBe('moved');
      expect(receipt).toMatchObject({ root: null, destination: { serverUrl: 'https://a.invalid' }, vault: { state: 'complete' }, evidence: { kind: 'deployment', machineId: 'fixture' } });
      expect(planCutover(home, { dryRun: true }).projects[0]?.destination.kind).toBe('moved');
    }
    // A Deployment that does not hold the Project is asked only whether it does.
    if (scenario !== 'ambiguous') for (const host of ['b.invalid', 'c.invalid']) {
      expect(calls.filter(call => call.host === host).every(call => call.body.projectState === true && !call.body.sessions && (call.body.eventGroups as unknown[]).length === 0)).toBe(true);
    }
    expect(fs.readFileSync(vault)).toEqual(bytes);
  });
}

it('requires vault prompts even when their session also has a transcript', async () => {
  const home = path.join(root, 'myco');
  const vault = path.join(home, 'groves', 'retained', 'myco.db');
  fs.mkdirSync(path.dirname(vault), { recursive: true });
  const db = new Database(vault);
  db.exec(fs.readFileSync(new URL('../fixtures/legacy/vault-v76.sql', import.meta.url), 'utf8'));
  db.run("INSERT INTO sessions (id, project_id, agent, started_at, ended_at, status, created_at) VALUES ('source', 'proj_old', 'claude-code', 1700000000, 1700000060, 'completed', 1700000000)");
  db.run("INSERT INTO prompt_batches (id, project_id, session_id, user_prompt, started_at, created_at) VALUES (1, 'proj_old', 'source', 'Retained prompt', 1700000000, 1700000000)");
  db.close();
  const membership = { serverUrl: 'https://a.invalid', token: 'F'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 };
  writeDeploymentMembership(membership, { mycoHome: home });
  writeRegistryEntry({ ...membership, version: 2, root, projectId: 'proj_old' }, { mycoHome: home });
  let offeredPrompts = false;
  const result = await observeLegacyMigration(home, { fetch: async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.sessions) return Response.json({ persisted: true, confirmed: true, sources: { withTranscript: body.sessions, vaultSourced: body.sessions } });
    offeredPrompts = body.recordIds.length > 0;
    return Response.json({ persisted: true, confirmed: !offeredPrompts, eventIds: body.eventGroups.flat(), recordIds: body.recordIds, sporeIds: [], lineageIds: [] });
  } });
  expect(offeredPrompts).toBe(true);
  expect(result.confirmation).toBe('not-found');
  expect(readCutoverState(home).migrations).toBeUndefined();
});

for (const refused of ['spores', 'complete'] as const) it(refused === 'complete' ? 'calls a finished import moved, though its transcripts were not asked for' : 'does not call an import moved when the server refused part of it', async () => {
  const rig = await memberRig({ projectId: 'proj_partial' });
  await settingsWriter(rig.env.db).setLeaf('import.spores_enabled', true, 'mem_machine_1', Date.now());
  const home = path.join(root, 'myco');
  const folder = path.join(root, 'repo');
  const vault = path.join(home, 'groves', 'retained', 'myco.db');
  fs.mkdirSync(folder); fs.mkdirSync(path.dirname(vault), { recursive: true });
  const db = new Database(vault);
  db.exec(fs.readFileSync(new URL('../fixtures/legacy/vault-v76.sql', import.meta.url), 'utf8'));
  db.run("INSERT INTO sessions (id, project_id, project_root, agent, started_at, ended_at, status, created_at) VALUES ('source-session', 'proj_partial', ?, 'claude-code', 1700000000, 1700000060, 'completed', 1700000000)", [folder]);
  db.run("INSERT INTO spores (id, project_id, agent_id, observation_type, status, content, created_at) VALUES ('spore-a', 'proj_partial', 'user', 'gotcha', 'obsolete', 'Retained fact', 1700000000)");
  if (refused === 'complete') db.run("INSERT INTO plans (id, project_id, logical_key, content, session_id, created_at, updated_at) VALUES ('unattached', 'proj_partial', 'key', '# Retained plan', NULL, 1700000000, 1700000060)");
  db.close();
  const membership = { serverUrl: 'https://member-test.invalid', token: rig.token, tokenId: rig.tokenId, machineId: TEST_MACHINE_ID, joinedAt: 1, updatedAt: 1 };
  writeDeploymentMembership(membership, { mycoHome: home });
  writeRegistryEntry({ ...membership, version: 2, root: folder, projectId: 'proj_partial' }, { mycoHome: home });
  const bytes = fs.readFileSync(vault);
  try {
    const report = await runLegacyImport({ sources: [vault], project: 'proj_partial', serverUrl: membership.serverUrl }, {
      mycoHome: home, machineId: TEST_MACHINE_ID, sleep: async () => {},
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const route = new URL(request.url).pathname;
        const refuse = refused === 'spores' && route.startsWith('/spores');
        return refuse
          ? Response.json({ persisted: false, code: 'parse', reason: 'fixture refuses history' }) : rig.fetch(request);
      },
    });
    expect(report.projects[0]?.sessions.fromVault).toBe(1);
    expect(rig.env.sqlite.query("SELECT COUNT(*) AS n FROM events WHERE project_id = 'proj_partial' AND kind = 'session.end'").get()).toMatchObject({ n: 1 });
    if (refused === 'complete') expect(report.projects[0]?.refusals).toEqual([]);
    else expect(report.projects[0]?.refusals.length).toBeGreaterThan(0);
    const copy = path.join(home, 'copy.db');
    fs.copyFileSync(vault, copy);
    fs.writeFileSync(path.join(home, 'member', 'cutover.json'), JSON.stringify({ backups: { [vault]: { copy, ...readVaultContent(copy), at: 1 } } }), { mode: 0o600 });
    const observed = await observeLegacyMigration(home, { fetch: rig.fetch });
    expect(observed.state).toBe(refused === 'complete' ? 'moved' : 'needs-destination');
    if (refused === 'complete') expect(readCutoverState(home).migrations?.[vault]?.projects.proj_partial).toMatchObject({ vault: { state: 'complete' }, evidence: { sporeIds: ['spore-a'] } });
    else { expect(observed.confirmation).toBe('not-found'); expect(readCutoverState(home).migrations).toBeUndefined(); }
    expect(readCutoverState(home).migrations?.[vault]?.projects.proj_partial?.transcripts).toBeUndefined();
    expect(fs.readFileSync(vault)).toEqual(bytes);
  } finally { rig.env.sqlite.close(); }
});
