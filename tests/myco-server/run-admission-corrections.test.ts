import { runWriteStore, RunWriteExpired } from '@myco-server-worker/core/run-write-store.js';
import { prepareLearningSlice } from './helpers/extraction.js';
import { recordServedPrompts } from '@myco-server-worker/db/runs/served.js';
import { describe, expect, it } from 'bun:test';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueMemberToken } from './helpers/member-token.js';
import { HARNESS_MEMBER_ID, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { MAX_BODY_BYTES } from '@myco-server-worker/ingest/body.js';
import { insertFixtureEvents, publishFixture, memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement } from './helpers/store-faults.js';

async function setup(options?: Parameters<typeof sqliteEnv>[0]) {
  const f = sqliteEnv(options), now = Date.now();
  await ensureMember(f.db, HARNESS_MEMBER_ID, now, 'member', 'harness');
  const holder = await issueMemberToken(f.db, { memberId: HARNESS_MEMBER_ID, machineId: 'machine_1' }, now);
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,0)");
  await recordDispatch(f.db, { projectId: 'proj_1' }, { id: 'target', agentId: 'myco-agent', task: 'extract-curate', provider: null, model: null,
    runContext: JSON.stringify({ timeoutSeconds: 300, session_id: 'sess', mode: 'claim' }), startedAt: now, dispatchedBy: holder.tokenId });
  f.sqlite.run("UPDATE agent_runs SET status = 'running' WHERE id = 'target'");
  const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: fetch });
  const call = async (name: string, args: Record<string, unknown>) => {
    if (name === 'myco_spores' && ['save', 'consolidate'].includes(String(args.op))) args = { agent_line: 'When using this fixture, retain its evidence.', ...args };
    const res = await server.handleRequest(new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(holder.token),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), f.serverEnv);
    return await res.json() as { error?: unknown; result?: { isError?: boolean } };
  };
  return { ...f, now, holder, server, call };
}

for (const code of ['no_project', 'body_cap', 'no_machine_identity'] as const) for (const held of ['unique', 'none', 'ambiguous'] as const) {
  it(`${code} admission receipt requires a ${held} open dispatch`, async () => {
    const f = await setup();
    try {
      if (held === 'none') f.sqlite.run("UPDATE agent_runs SET status = 'failed'");
      if (held === 'ambiguous') await recordDispatch(f.db, { projectId: 'proj_1' }, { id: 'other', agentId: 'myco-agent', task: 'extract-curate', provider: null, model: null, runContext: null, startedAt: f.now, dispatchedBy: f.holder.tokenId });
      if (code === 'no_machine_identity') f.sqlite.run('UPDATE member_credentials SET machine_id = NULL WHERE id = ?', [f.holder.tokenId]);
      const headers = memberHeaders(f.holder.token);
      if (code === 'no_project') delete headers[PROJECT_HEADER];
      const offer = code === 'body_cap' ? 'a'.repeat(MAX_BODY_BYTES + 1) : JSON.stringify({ runId: 'target', update: { status: 'failed' } });
      const post = () => f.server.handleRequest(new Request('https://s/runs/update', { method: 'POST', headers, body: offer }), f.serverEnv);
      const body = await (await post()).json() as { code: string; refusalId?: string };
      expect(body.code).toBe(code);
      if (held !== 'unique') expect(body.refusalId).toBeUndefined();
      else {
        expect(body.refusalId).toEqual(expect.any(String));
        expect((await (await post()).json() as typeof body).refusalId).toBe(body.refusalId);
        const row = f.sqlite.query("SELECT run_context AS context FROM agent_runs WHERE id = 'target'").get() as { context: string };
        expect(JSON.parse(row.context).runControlRefusals[code]).toEqual({ id: body.refusalId, tokenId: f.holder.tokenId, code });
      }
    } finally { f.sqlite.close(); }
  });
}

for (const op of ['learning', 'title', 'map'] as const) for (const loss of ['lease', 'revocation', 'mid_batch_revocation', 'none'] as const) {
  it(`${op} commits its domain write and attribution together under ${loss}`, async () => {
    const f = await setup();
    try {
      f.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,started_at,ended_at) VALUES('proj_1','sess','m','t',0,0,0,1)");
      insertFixtureEvents(f.sqlite, "INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'sess' AS session_id,'prompt' AS prompt_id,'ev' AS event_id,'hello' AS text,'user' AS origin,'h' AS content_hash,0 AS created_at,0 AS updated_at,'t' AS token_id,0 AS received_at)");
      await publishFixture(f);
      if (op === 'learning') {
        const assignment = await prepareLearningSlice(f.db, { projectId: 'proj_1' }, 'target', 'sess', [{promptId:'prompt',sessionId:'sess',createdAt:0,endedAt:1}], f.now);
        f.sqlite.run("UPDATE agent_runs SET run_context=? WHERE id='target'", [JSON.stringify({ timeoutSeconds: 300, session_id: 'sess', assignment })]);
        await f.call('myco_run_learning', { op: 'material' });
      }
      if (op === 'title') {
        f.sqlite.run("UPDATE agent_runs SET task = 'title-summary' WHERE id = 'target'");
        await f.call('myco_run_sessions', { op: 'material' });
      }
      if (op === 'map') {
        const repository = { url: 'https://example.test/source', branch: 'main', commit: 'a'.repeat(40) };
        f.sqlite.run("INSERT INTO project_repositories(project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by) VALUES('proj_1','r1',?,?,1296269,41,0,'test')", [repository.url, repository.branch]);
        f.sqlite.run("UPDATE agent_runs SET task = 'canopy-map', run_context = ? WHERE id = 'target'", [JSON.stringify({ timeoutSeconds: 300, repository, canopy: { inputHash: 'b'.repeat(64), priorRevision: null } })]);
      }
      if (loss === 'mid_batch_revocation') f.sqlite.exec(`CREATE TRIGGER revoke_domain AFTER ${op === 'title' ? 'UPDATE' : 'INSERT'}
        ON ${op === 'learning' ? 'extraction_acks' : op === 'title' ? 'sessions' : 'canopy_maps'} BEGIN
        UPDATE members SET revoked_at = 1 WHERE id = '${HARNESS_MEMBER_ID}'; END`);
      const landing = loss === 'lease' || loss === 'revocation' ? changingAtStatement(f.db, 'runs.attributeWrite', () => {
        if (loss === 'lease') f.sqlite.run("UPDATE agent_runs SET lease_expires_at = 1 WHERE id = 'target'");
        if (loss === 'revocation') f.sqlite.run('UPDATE members SET revoked_at = 1 WHERE id = ?', [HARNESS_MEMBER_ID]); }) : undefined;
      if (landing !== undefined) f.env.MYCO_DB = landing.store;
      const answer = op === 'learning' ? await f.call('myco_run_learning', { op: 'complete', handoff: '' })
        : op === 'title' ? await f.call('myco_run_sessions', { op: 'title', title: 'title', summary: 'summary' })
        : await f.call('myco_run_map', { op: 'write', artifact: { directories: [{ path: 'src', annotation: 'Source', groundedIn: [{ path: 'src/a.ts', sha256: 'c'.repeat(64) }] }], domains: [{ id: 'main', title: 'Main', files: [{ path: 'src/a.ts', annotation: 'Entry', groundedIn: [{ path: 'src/a.ts', sha256: 'c'.repeat(64) }] }] }] } });
      const count = (sql: string) => (f.sqlite.query(sql).get() as { n: number }).n;
      const changed = op === 'learning' ? count("SELECT COUNT(*) AS n FROM extraction_acks WHERE record_id = 'prompt'")
        : op === 'title' ? count("SELECT COUNT(*) AS n FROM sessions WHERE title IS NOT NULL") : count('SELECT COUNT(*) AS n FROM canopy_maps');
      const attributed = count("SELECT COUNT(*) AS n FROM agent_run_events WHERE event_type = 'run_write'");
      expect(changed).toBe(loss === 'none' ? 1 : 0);
      expect(attributed).toBe(changed);
      if (landing !== undefined) expect(landing.landed()).toBe(true);
      if (loss !== 'none') expect(answer.result?.isError).toBe(true);
    } finally { f.sqlite.close(); }
  });
}

for (const op of ['save', 'obsolete', 'consolidate'] as const) for (const revoke of [false, true]) {
  it(`spore ${op} preserves domain and author atomicity with revocation=${revoke}`, async () => {
    const f = await setup();
    try {
      f.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,started_at,ended_at) VALUES('proj_1','sess','m','t',0,0,0,1)");
      insertFixtureEvents(f.sqlite, "INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'sess' AS session_id,'prompt' AS prompt_id,'ev' AS event_id,'hello' AS text,'user' AS origin,'h' AS content_hash,0 AS created_at,0 AS updated_at,'t' AS token_id,0 AS received_at)");
      await publishFixture(f);
      await recordServedPrompts(f.db, {projectId:'proj_1'}, 'target', [{promptId:'prompt',sessionId:'sess',createdAt:0,endedAt:1}], f.now);
      for (const id of ['a', 'b']) f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) VALUES('proj_1',?,'myco-agent','gotcha','active','source',0)", [id]);
      if (revoke) f.sqlite.exec(`CREATE TRIGGER revoke_spore AFTER ${op === 'obsolete' ? 'UPDATE' : 'INSERT'} ON spores BEGIN
        UPDATE members SET revoked_at = 1 WHERE id = '${HARNESS_MEMBER_ID}'; END`);
      const args = op === 'save' ? { op, content: 'observation', type: 'gotcha', session_id: 'sess' }
        : op === 'obsolete' ? { op, id: 'a', expect_revision: 0, reason: 'obsolete' }
        : { op, source_spore_ids: [{ id: 'a', revision: 0 }, { id: 'b', revision: 0 }], consolidated_content: 'wisdom', observation_type: 'wisdom', session_id: 'sess' };
      const answer = await f.call('myco_spores', args);
      const count = (sql: string) => (f.sqlite.query(sql).get() as { n: number }).n;
      expect(count("SELECT COUNT(*) AS n FROM spores WHERE author = 'target'"))
        .toBe(!revoke && op !== 'obsolete' ? 1 : 0);
      expect(count("SELECT COUNT(*) AS n FROM resolution_events WHERE author = 'target'"))
        .toBe(revoke || op === 'save' ? 0 : op === 'obsolete' ? 1 : 2);
      expect(count("SELECT COUNT(*) AS n FROM spores WHERE status != 'active'"))
        .toBe(revoke || op === 'save' ? 0 : op === 'obsolete' ? 1 : 2);
      if (revoke) expect(answer.result?.isError).toBe(true);
    } finally { f.sqlite.close(); }
  });
}

describe('MCP mutation authority', () => {
  for (const op of ['state_set', 'report'] as const) for (const bound of ['lease', 'deadline', 'credential', 'revocation', 'server-clock expiry', 'terminal', 'attempt'] as const) {
    it(`${op} refuses ${bound} lost between admission and mutation`, async () => {
      let now = Date.now();
      const f = await setup();
      now = f.now;
      if (op === 'state_set') f.sqlite.run("UPDATE agent_runs SET task = 'extract-curate' WHERE id = 'target'");
      const pipeline = createServer({ now: () => now, sourceOf: () => '127.0.0.1', fetchImpl: fetch });
      const args = op === 'state_set' ? { op, key: 'k', value: 'v' } : { op, action: 'extract', summary: 'done' };
      const request = () => new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(f.holder.token),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run', arguments: args } }) });
      const envFor = (db: typeof f.db) => ({ ...f.serverEnv, db });
      try {
        if (op === 'report' && bound !== 'deadline') { await pipeline.handleRequest(request(), envFor(f.db)); f.sqlite.run("DELETE FROM agent_reports WHERE run_id='target'"); }
        const lose = () => {
          if (bound === 'lease') f.sqlite.run("UPDATE agent_runs SET lease_expires_at = 1 WHERE id = 'target'");
          if (bound === 'deadline') f.sqlite.run("UPDATE agent_runs SET started_at = 1 WHERE id = 'target'");
          if (bound === 'credential') f.sqlite.run("UPDATE agent_runs SET dispatched_by = NULL WHERE id = 'target'");
          if (bound === 'attempt') f.sqlite.run("UPDATE agent_runs SET resumed_at = started_at + 1 WHERE id = 'target'");
          if (bound === 'terminal') f.sqlite.run("UPDATE agent_runs SET status = 'failed' WHERE id = 'target'");
          if (bound === 'revocation') f.sqlite.run('UPDATE member_credentials SET revoked_at = 1 WHERE id = ?', [f.holder.tokenId]);
          if (bound === 'server-clock expiry') now += 365 * 86_400_000;
        };
        const name = bound === 'deadline' || bound === 'server-clock expiry' ? (op === 'state_set' ? 'runs.stateRead' : 'runs.getRun') : (op === 'state_set' ? 'runs.stateInsert' : 'runs.insertReportAny');
        const landing = changingAtStatement(f.db, name, lose);
        const response = await pipeline.handleRequest(request(), envFor(landing.store));
        expect(landing.landed()).toBe(true);
        const body = await response.json() as { result?: { isError?: boolean; structuredContent: { result: unknown } } };
        expect(body.result).toMatchObject({ isError: true, structuredContent: { result: { code: 'tool_call_failed' } } });
        expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_state').get()).toEqual({ n: 0 });
        expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_reports').get()).toEqual({ n: 0 });
      } finally { f.sqlite.close(); }
    });
  }
  for (const stopped of ['capability', 'archive'] as const) it(`stops a write but takes a report when the Project's ${stopped} ends the run's work mid-call, and records both calls`, async () => {
    const f = await setup();
    const pipeline = createServer({ now: () => f.now, sourceOf: () => '127.0.0.1', fetchImpl: fetch });
    const ask = async (args: Record<string, unknown>, statement: string) => {
      const landing = changingAtStatement(f.db, statement, () => {
        if (stopped === 'archive') f.sqlite.run("UPDATE projects SET archived_at = 1 WHERE project_id = 'proj_1'");
        else f.sqlite.run("INSERT OR REPLACE INTO project_capabilities(project_id,capability,enabled,updated_at,updated_by) VALUES('proj_1','vault_evolution',0,1,'test')");
      });
      const env = { ...f.serverEnv, db: landing.store };
      const response = await pipeline.handleRequest(new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(f.holder.token),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run', arguments: args } }) }), env);
      expect(landing.landed()).toBe(true);
      return (await response.json() as { result: { structuredContent: { result: unknown } } }).result.structuredContent.result;
    };
    try {
      expect(await ask({ op: 'state_set', key: 'k', value: 'v' }, 'runs.stateInsert')).toMatchObject({ ok: false, code: 'tool_call_failed', error: expect.stringContaining('turned off the work') });
      expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_state').get()).toEqual({ n: 0 });
      f.sqlite.run('UPDATE projects SET archived_at = NULL');
      f.sqlite.run('DELETE FROM project_capabilities');
      expect(await ask({ op: 'report', action: 'extract', summary: 'done' }, 'runs.insertReportAny')).toMatchObject({ recorded: true });
      expect(f.sqlite.query("SELECT outcome FROM agent_run_events WHERE event_type = 'run_tool' ORDER BY id").all()).toEqual([{ outcome: 'failed' }, { outcome: 'success' }]);
    } finally { f.sqlite.close(); }
  });
  it('rolls back an entire editorial batch when it loses run authority', async () => {
    const f = await setup();
    try {
      const db = runWriteStore(f.db, 'proj_1', 'target', { tokenId: f.holder.tokenId, now: f.now, deadline: f.now + 420_000 });
      await expect(db.batch([
        db.prepare("INSERT INTO agent_state(project_id,agent_id,key,value,updated_at) VALUES('proj_1','myco-agent','k','v',0)"),
        db.prepare("UPDATE agent_runs SET lease_expires_at = 1 WHERE id = 'target'"),
      ])).rejects.toBeInstanceOf(RunWriteExpired);
      expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_state').get()).toEqual({ n: 0 });
      expect(f.sqlite.query("SELECT lease_expires_at AS lease FROM agent_runs WHERE id = 'target'").get()).toEqual({ lease: null });
    } finally { f.sqlite.close(); }
  });
});
