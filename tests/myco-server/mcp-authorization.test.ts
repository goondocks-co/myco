import { describe, expect, it } from 'bun:test';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { issueMemberToken } from './helpers/member-token.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';

import { TOOL_REGISTRY } from '@myco-server-worker/mcp/registry.js';
import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';
import { authorizedDefinitionsFor, callTool } from '@myco-server-worker/mcp/server.js';
import { authorizeTool } from '@myco-server-worker/auth/mcp-authorization.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { REPAIR_CHANCE_MS } from '@myco-server-worker/core/signals/contract.js';
import { asCaller } from './helpers/capture.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { enterProjects } from './helpers/projects.js';

async function setup() {
  const e = sqliteEnv();
  const now = Date.now();
  const credential = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const ctx = asCaller(e.serverEnv, { kind: 'member', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId: credential.tokenId }, { projectId: 'proj_1', now });
  return { ...e, ctx, now, credential };
}

describe('MCP authorization declarations', () => {
  it('tells an administrator’s tool what the dashboard is told of the server, and any other member nothing of it', async () => {
    const { ctx, db, serverEnv, sqlite, now } = await setup();
    sqlite.run(`INSERT INTO job_failures(job,failures,first_failed_at,last_failed_at,reason) VALUES('spore-curation',9,?,?,'transient')`, [now - 2 * REPAIR_CHANCE_MS, now]);
    await enterProjects(db, 'mem_machine_1', 'proj_1');
    const as = (role: string) => { sqlite.run('UPDATE members SET role=? WHERE id=?', [role, 'mem_machine_1']); return callTool(ctx, 'myco_cortex', { op: 'signals' }); };
    const { result } = await as('admin');
    expect(result).toEqual(await readSignals(serverEnv, now, 'mem_machine_1'));
    expect(result).toMatchObject({ items: [{ kind: 'job_failing', standing: 'needs_person', step: 'report_fault' }] });
    expect((await as('member')).result).toMatchObject({ items: [], unavailable: [], storage: null });
  });

  it('preserves grant write semantics and denies ordinary member and grant access to run-only controls', async () => {
    const { ctx, db, serverEnv, sqlite, now } = await setup();
    const grant = await issueExternalGrant(db, { projectId: 'proj_1' }, 'review', 'mem_machine_1', now);
    const scoped = asCaller(serverEnv, { kind: 'grant', projectId: 'proj_1', grantId: grant.id }, { now });
    const definitions = await authorizedDefinitionsFor(scoped);
    // A client that calls only tools which say they never write still reads spores and plans.
    expect(['myco_spores', 'myco_spores_write', 'myco_plans'].map((name) => definitions.find((definition) => definition.name === name)).map((d) => [d?.annotations?.readOnlyHint, d?.inputSchema.properties.op?.enum]))
      .toEqual([[true, ['list', 'get']], [false, ['save', 'supersede']], [true, ['list', 'get']]]);
    // The decider is the admitted caller's alone: a context that names an administrator over it still decides for the grant.
    const erase = TOOL_REGISTRY.myco_spores.ops.erase.authorization, named = { project: 'proj_1' };
    await expect(authorizeTool(ctx, erase, named, 'myco_spores', 'erase')).resolves.toMatchObject({ kind: 'authorized' });
    await expect(authorizeTool({ ...scoped, principal: ctx.principal }, erase, named, 'myco_spores', 'erase')).rejects.toMatchObject({ code: 'unknown_tool' });
    // So is the writer: a save under that context is the grant's.
    await callTool({ ...scoped, principal: ctx.principal }, 'myco_spores', { op: 'save', type: 'gotcha', content: 'c', agent_line: 'When saving, name the writer.', provenance_kind: 'commit', provenance_ref: 'abc1234' });
    expect(sqlite.query('SELECT author FROM spores').all()).toEqual([{ author: grant.id }]);
    for (const op of ['storage', 'decision_models', 'decisions', 'agents', 'plugins', 'signals', 'server_update']) await expect(callTool(scoped, 'myco_cortex', { op })).rejects.toMatchObject({ code: 'unknown_tool' });
    for (const principal of [ctx, scoped]) {
      await expect(callTool(principal, 'myco_run', { op: 'report' })).rejects.toMatchObject({ code: 'unknown_tool' });
      expect((await authorizedDefinitionsFor(principal)).some((definition) => definition.name.startsWith('myco_run'))).toBe(false);
    }
  });

  it('resolves exact run credential, Project and current attempt before any run operation', async () => {
    const { ctx, db, serverEnv, sqlite, now } = await setup();
    await ensureMember(db, HARNESS_MEMBER_ID, now, 'member', 'harness runtime');
    const token = await issueMemberToken(db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, now);
    sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('authorization-agent', 'Authorization', 'built-in', 1, ?)`, [now]);
    await recordDispatch(db, { projectId: 'proj_1' }, { id: 'authorization-run', agentId: 'authorization-agent', task: 'title-summary', provider: null, model: null, runContext: null, dispatchedBy: token.tokenId, startedAt: now });
    sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE id = 'authorization-run'`);
    const row = await getRun(db, { projectId: 'proj_1' }, 'authorization-run');
    if (row === null) throw new Error('run fixture missing');
    const held = { ...row, projectId: 'proj_1', enabled: 1 }, speaking = (over: Partial<typeof held> = {}, tokenId = token.tokenId) =>
      asCaller(serverEnv, { kind: 'run', tokenId, run: { ...held, ...over } }, { now });
    const run = speaking();
    const declaration = RUN_TOOL_REGISTRY.myco_run.ops.report.authorization;
    await expect(authorizeTool(run, declaration, {}, 'myco_run', 'report')).resolves.toMatchObject({ kind: 'authorized' });
    for (const op of ['storage', 'decision_models', 'decisions', 'agents', 'plugins', 'signals', 'server_update']) await expect(callTool(run, 'myco_cortex', { op })).rejects.toMatchObject({ code: 'unknown_tool' });
    for (const other of [speaking({ id: 'other-run' }), speaking({}, ctx.principal.kind === 'member' ? ctx.principal.tokenId : ''), speaking({ resumedAt: now + 1 }), speaking({ startedAt: null })])
      await expect(authorizeTool(other, declaration, {}, 'myco_run', 'report')).rejects.toMatchObject({ code: 'unknown_tool' });
    await expect(authorizeTool({ ...run, projectId: 'proj_2' }, declaration, {}, 'myco_run', 'report')).rejects.toMatchObject({ code: 'invalid_input' });
    sqlite.run(`UPDATE agent_runs SET resumed_at = ? WHERE id = 'authorization-run'`, [now + 1]);
    await expect(authorizeTool(run, declaration, {}, 'myco_run', 'report')).rejects.toMatchObject({ code: 'unknown_tool' });
    let admitted = false;
    await expect(callTool(run, 'myco_run', { op: 'report' }, () => { admitted = true; })).rejects.toMatchObject({ code: 'unknown_tool' });
    expect(admitted).toBe(false);
  });

  it('refuses a revoked identity during discovery and dispatch', async () => {
    const { ctx, sqlite, credential } = await setup();
    sqlite.run('UPDATE member_credentials SET revoked_at = ? WHERE id = ?', [ctx.now, credential.tokenId]);
    await expect(authorizedDefinitionsFor(ctx)).rejects.toMatchObject({ code: 'unknown_tool' });
    await expect(callTool(ctx, 'myco_spores', { op: 'list' })).rejects.toMatchObject({ code: 'unknown_tool' });
  });
});
