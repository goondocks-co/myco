import { describe, expect, it } from 'bun:test';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { issueMemberToken } from './helpers/member-token.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { TOOL_DEFINITIONS, type ToolDefinition } from '@myco-server-worker/mcp/definitions.js';
import { RUN_DEFINITIONS } from '@myco-server-worker/mcp/run-definitions.js';
import { NO_OP, TOOL_REGISTRY, type RegistryEntry } from '@myco-server-worker/mcp/registry.js';
import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';
import { authorizedDefinitionsFor, callTool } from '@myco-server-worker/mcp/server.js';
import { authorizeTool } from '@myco-server-worker/auth/mcp-authorization.js';
import { asCaller } from './helpers/capture.js';
import { sqliteEnv } from './helpers/fixtures.js';

async function setup() {
  const e = sqliteEnv();
  const now = Date.now();
  const credential = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const ctx = asCaller(e.serverEnv, { kind: 'member', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId: credential.tokenId }, { projectId: 'proj_1', now });
  return { ...e, ctx, now, credential };
}

describe('MCP authorization declarations', () => {
  it('covers exactly each served and run-only operation enum, including intentionally unserved operations', () => {
    const check = (definitions: readonly ToolDefinition[], registry: Readonly<Record<string, { ops: Readonly<Record<string, RegistryEntry>> }>>) => {
      expect(Object.keys(registry).sort()).toEqual(definitions.map((definition) => definition.name).sort());
      for (const definition of definitions) {
        const ops = definition.inputSchema.properties.op?.enum?.filter((op): op is string => typeof op === 'string') ?? [NO_OP];
        expect(Object.keys(registry[definition.name].ops).sort()).toEqual([...ops].sort());
      }
    };
    check(TOOL_DEFINITIONS, TOOL_REGISTRY);
    check(RUN_DEFINITIONS, RUN_TOOL_REGISTRY);
  });

  it('uses each declaration for discovery and dispatch and never invokes a handler with no declaration', async () => {
    const { ctx, sqlite } = await setup();
    const entry = TOOL_REGISTRY.myco_spores.ops.save;
    const declaration = entry.authorization;
    expect((await authorizedDefinitionsFor(ctx)).find((definition) => definition.name === 'myco_spores')?.inputSchema.properties.op?.enum).toContain('save');
    try {
      Reflect.deleteProperty(entry, 'authorization');
      expect((await authorizedDefinitionsFor(ctx)).find((definition) => definition.name === 'myco_spores')?.inputSchema.properties.op?.enum).not.toContain('save');
      await expect(callTool(ctx, 'myco_spores', { op: 'save', project: 'proj_1', type: 'gotcha', content: 'must not write' }))
        .rejects.toMatchObject({ code: 'unknown_tool', message: 'Unknown tool: myco_spores' });
    } finally { entry.authorization = declaration; }
    expect(sqlite.query('SELECT COUNT(*) AS count FROM spores').get()).toEqual({ count: 0 });
    const forbidden = { ...declaration, action: 'admin' as const };
    try {
      entry.authorization = forbidden;
      expect((await authorizedDefinitionsFor(ctx)).find((definition) => definition.name === 'myco_spores')?.inputSchema.properties.op?.enum).not.toContain('save');
      await expect(callTool(ctx, 'myco_spores', { op: 'save', project: 'proj_1', type: 'gotcha', content: 'must not write' })).rejects.toMatchObject({ code: 'unknown_tool' });
    } finally { entry.authorization = declaration; }
    expect(sqlite.query('SELECT COUNT(*) AS count FROM spores').get()).toEqual({ count: 0 });
  });

  it('preserves not_served refusals but advertises only operations the declaration authorizes', async () => {
    const { ctx, sqlite } = await setup();
    const definitions = await authorizedDefinitionsFor(ctx);
    expect(definitions.find((definition) => definition.name === 'myco_plans')?.inputSchema.properties.op?.enum).toEqual(['list', 'get', 'save']);
    expect(definitions.find((definition) => definition.name === 'myco_cortex')?.inputSchema.properties.op?.enum).toEqual(['instructions', 'canopy_map', 'projects_activity', 'prompt_preview', 'storage', 'decision_models', 'decisions', 'agents', 'server_update']);
    await expect(callTool(ctx, 'myco_cortex', { op: 'storage', project: 'absent' })).rejects.toMatchObject({ code: 'invalid_input' });
    // An administrator's credential bound to one Project, then a member's bound to none.
    for (const reduced of ["rotates=0, purpose='sandbox', bound_project_id='proj_1', source_enrollment_id='e'", "rotates=1, purpose='person', bound_project_id=NULL, source_enrollment_id=NULL"]) {
      sqlite.run(`UPDATE member_credentials SET ${reduced}`);
      if (reduced.startsWith('rotates=1')) sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_1'");
      expect((await authorizedDefinitionsFor(ctx)).find(d => d.name === 'myco_cortex')?.inputSchema.properties.op?.enum)
        .toEqual(['instructions', 'canopy_map', 'projects_activity', 'prompt_preview']);
      expect((await authorizedDefinitionsFor(ctx)).find(d => d.name === 'myco_spores')?.inputSchema.properties.op?.enum).not.toContain('erase');
      for (const op of ['storage', 'decision_models', 'decisions', 'agents', 'server_update']) await expect(callTool(ctx, 'myco_cortex', { op })).rejects.toMatchObject({ code: 'unknown_tool' });
    }
    await expect(callTool(ctx, 'myco_cortex', { op: 'storage', project: 'absent' })).rejects.toMatchObject({ code: 'unknown_tool' });
    await expect(callTool(ctx, 'myco_plans', { op: 'delete', id: 'nope' })).rejects.toMatchObject({ code: 'not_served' });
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
    for (const op of ['storage', 'decision_models', 'decisions', 'agents', 'server_update']) await expect(callTool(scoped, 'myco_cortex', { op })).rejects.toMatchObject({ code: 'unknown_tool' });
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
    for (const op of ['storage', 'decision_models', 'decisions', 'agents', 'server_update']) await expect(callTool(run, 'myco_cortex', { op })).rejects.toMatchObject({ code: 'unknown_tool' });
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
