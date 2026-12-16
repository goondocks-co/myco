import { describe, expect, it } from 'bun:test';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueMemberToken } from './helpers/member-token.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { runWriteStore, RunWriteExpired } from '@myco-server-worker/core/run-write-store.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { memberHeaders, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { changingAtStatement } from './helpers/store-faults.js';

async function setup() {
  const f = sqliteEnv();
  const now = Date.now();
  await ensureMember(f.db, HARNESS_MEMBER_ID, now, 'member', 'harness');
  const holder = await issueMemberToken(f.db, { memberId: HARNESS_MEMBER_ID, machineId: 'machine_1' }, now);
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,0)");
  await recordDispatch(f.db, { projectId: 'proj_1' }, { id: 'target', agentId: 'myco-agent', task: 'extract-curate', provider: null, model: null,
    runContext: JSON.stringify({ timeoutSeconds: 300 }), startedAt: now, dispatchedBy: holder.tokenId });
  f.sqlite.run("UPDATE agent_runs SET status = 'running' WHERE id = 'target'");
  return { ...f, holder, now };
}

for (const target of ['cloudflare', 'native'] as const) describe(`${target}: MCP mutation authority`, () => {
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
      const envFor = (db: typeof f.db) => target === 'native' ? { ...serverEnvFromBunConfig({ sqlite: f.sqlite, blobDir: '/unused' }), db } : { ...f.serverEnv, db };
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
        expect(body.result).toMatchObject({ isError: true, structuredContent: { result: { error: expect.stringContaining('credential holds no live run'), code: 'tool_call_failed' } } });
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
      const env = target === 'native' ? { ...serverEnvFromBunConfig({ sqlite: f.sqlite, blobDir: '/unused' }), db: landing.store } : { ...f.serverEnv, db: landing.store };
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
