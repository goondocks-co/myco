import { runningEnv as sqliteEnv } from './helpers/running-env.js';
/**
 * A run's report carries the agent's audit; reporting outcomes close completed only on one.
 *
 * The audit is judged by its shape, never by what it says; a report without one is still recorded, is answered as a
 * failure naming what the audit lacks, and leaves the run to close failed in the reader's words with every write it
 * landed kept. Both doors a run ends through judge it alike.
 */
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { claimNextRun, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { HARNESS_MEMBER_ID, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { TITLING_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { RUN_CLOSE_AUDIT_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { listReports } from '@myco-server-worker/db/runs/evidence.js';

import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { titleSession } from '@myco-server-worker/core/titling.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { insertFixtureEvents, publishFixture, memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';

const NOW = 4_000_000_000_000;
const ORIGIN = 'https://s';
const SCOPE = { projectId: 'proj_1' };

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  turnOnGatedCapabilities(e.sqlite);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  await ensureMember(e.db, 'mem_worker', NOW, 'admin', 'a worker');
  const workerToken = (await runnerCredential(e.db, 'm1', NOW)).tokenId;
  const asRun = async (token: string, input: Record<string, unknown>) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST', headers: memberHeaders(token, { [PROJECT_HEADER]: 'proj_1' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run', arguments: input } }),
    }), e.env);
    const body = await res.json() as { result?: { content?: Array<{ text?: string }> } };
    return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
  };
  const claimedTitling = async () => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES ('proj_1', 's1', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [NOW - 10_000, NOW, NOW - 10_000, NOW]);
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s1' AS session_id,'p1' AS prompt_id,'e1' AS event_id,'add a retry to the runner' AS text,'user' AS origin,'h1' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [NOW - 5000, NOW - 5000, NOW - 5000]);
    await publishFixture(e);
    expect((await titleSession(e.serverEnv, { projectId: 'proj_1', sessionId: 's1', now: NOW + 1, origin: ORIGIN })).outcome).toBe('queued');
    const claimed = await claimNextRun(e.serverEnv, { principal: runnerWorker(workerToken, 'm1'), harnesses: [offeredHarness('claude-code')], capabilities: WORKER_CAPABILITIES, now: NOW + 2 });
    if (!claimed.claimed) throw new Error('the titling run was not claimed');
    await worker.fetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST', headers: memberHeaders(claimed.run.runToken, { [PROJECT_HEADER]: 'proj_1' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run_sessions', arguments: { op: 'material' } } }),
    }), e.env);
    const title = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST', headers: memberHeaders(claimed.run.runToken, { [PROJECT_HEADER]: 'proj_1' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run_sessions', arguments: { op: 'title', title: 'Add a retry to the runner', summary: 'The runner gained a retry.' } } }),
    }), e.env);
    expect(title.status).toBe(200);
    return claimed.run;
  };
  const row = (id: string) => e.sqlite.query(`SELECT status, error, error_code AS errorCode FROM agent_runs WHERE id = ?`).get(id);
  const end = (runId: string) => endLeasedRun(e.serverEnv, { principal: runnerWorker(workerToken, 'm1'), now: NOW + 9 }, { projectId: 'proj_1', runId, attemptId: (e.sqlite.query('SELECT dispatched_by AS id FROM agent_runs WHERE id=?').get(runId) as { id: string }).id, status: 'completed' });
  return { e, asRun, claimedTitling, row, end };
}

describe('a run whose report carries no audit', () => {
  it('is told so by the report tool, closes failed in the reader\'s words, and keeps the title it wrote', async () => {
    const r = await rig();
    const run = await r.claimedTitling();
    const answered = await r.asRun(run.runToken, { op: 'report', action: TITLING_REPORT_ACTION, summary: 'titled one session' });
    expect(answered.ok).toBe(false);
    expect(String(answered.error)).toContain('the report was recorded without its audit');
    expect((await listReports(r.e.db, SCOPE, run.id)).reports.map((report) => [report.action, report.audit])).toEqual([[TITLING_REPORT_ACTION, null]]);

    expect(await r.end(run.id)).toEqual({ ended: true, status: 'failed' });
    expect(r.row(run.id)).toEqual({ status: 'failed', error: RUN_CLOSE_AUDIT_ERROR, errorCode: 'report_without_audit' });
    expect(r.e.sqlite.query(`SELECT title FROM sessions WHERE session_id = 's1'`).get()).toEqual({ title: 'Add a retry to the runner' });
    const detail = await getRunDetail(r.e.db, SCOPE, run.id, 'mem_worker');
    expect(detail?.run).toMatchObject({ errorCode: 'report_without_audit', result: 'failed_with_output' });
    expect(detail?.outcomeEvidence).toMatchObject({ hasReport: true, hasAudit: false, artifactPresent: true });
    // The rate is said where an administrator looks: the runs that ended without it, of the runs that owed it.
    const open = await readSignals(r.e.serverEnv, NOW + 10);
    expect(open.items.filter((item) => item.kind === 'runs_without_audit'))
      .toEqual([{ kind: 'runs_without_audit', key: '["proj_1"]', tone: 'info', affects: 'learning', standing: 'noted', projectId: 'proj_1', runs: 1, closed: 1, since: expect.any(Number), latestAt: expect.any(Number), runId: run.id }]);
  });

  it('closes as it did for a run claimed before attempts were recorded, which owes no audit', async () => {
    const r = await rig();
    const run = await r.claimedTitling();
    r.e.sqlite.run(`DELETE FROM agent_run_attempts WHERE run_id = ?`, [run.id]);
    expect(await r.asRun(run.runToken, { op: 'report', action: TITLING_REPORT_ACTION, summary: 'titled one session' })).toEqual({ recorded: true, action: TITLING_REPORT_ACTION });
    expect(await r.end(run.id)).toEqual({ ended: true, status: 'completed' });
    expect(r.row(run.id)).toEqual({ status: 'completed', error: null, errorCode: null });
  });
});

describe('the audit\'s shape', () => {

  it('closes a run completed on a repaired audit, whose report is answered with what was repaired', async () => {
    const r = await rig();
    const run = await r.claimedTitling();
    const answered = await r.asRun(run.runToken, { op: 'report', action: TITLING_REPORT_ACTION, summary: 'titled', audit: { steps: 'read and wrote the title', reasoning: 'the session was about retries', note: 'extra' } });
    expect(answered).toEqual({ recorded: true, action: TITLING_REPORT_ACTION, audit_repaired: ['steps read as a list of one', 'unknown fields dropped: note'] });
    expect(await r.end(run.id)).toEqual({ ended: true, status: 'completed' });
    const stored = r.e.sqlite.query(`SELECT audit FROM agent_reports WHERE run_id = ?`).get(run.id) as { audit: string };
    expect(JSON.parse(stored.audit)).toEqual({ steps: ['read and wrote the title'], examined: [], commands: [], failures: [], reasoning: 'the session was about retries', omitted: 0 });
  });
});
