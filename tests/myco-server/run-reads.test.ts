import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { recordRunReads } from '@myco-server-worker/db/runs/evidence.js';
import { pruneTerminalRuns } from '@myco-server-worker/db/runs/retention.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';

import { tombstoneSession } from './helpers/session-deletion.js';

import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';

const NOW = Date.now();
const TITLING = 'title-summary';
const SWEEP = 'extract-curate';

async function setup() {
  const e = sqliteEnv();
  const env = { ...e.env, ...OWNER_ENV };
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'myco-agent', 'built-in', 1, ?)`, [NOW]);
  const session = (id: string, project = 'proj_1') => e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at, ended_at, title)
    VALUES (?, ?, 'm1', 'tok_1', ?, ?, 'claude-code', ?, ?, ?)`, [project, id, NOW - 10_000, NOW, NOW - 10_000, NOW, `Title of ${id}`]);
  const spore = (id: string, sessionId: string | null, author: string, project = 'proj_1', at = NOW) => e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, observation_type, status, content, agent_line, author, created_at)
    VALUES (?, ?, 'myco-agent', ?, 'gotcha', 'active', 'body', ?, ?, ?)`, [project, id, sessionId, `line of ${id}`, author, at]);
  session('sess_1');
  session('sess_2');
  await ensureMember(e.db, HARNESS_MEMBER_ID, NOW, 'member', 'harness runtime');
  await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);

  /** A running run, dispatched over a credential of its own, as the dispatcher mints one per run; answers that credential. */
  const dispatch = async (runId: string, task: string, over: { sessionId?: string | null; project?: string; startedAt?: number } = {}) => {
    const credential = await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, NOW);
    const runContext = JSON.stringify({ ...(over.sessionId === null ? {} : { session_id: over.sessionId ?? 'sess_1' }), mode: 'claim', timeoutSeconds: 300 });
    expect(await recordDispatch(e.db, { projectId: over.project ?? 'proj_1' }, {
      id: runId, agentId: 'myco-agent', task, provider: 'anthropic', model: null, runContext, dispatchedBy: credential.tokenId, startedAt: over.startedAt ?? NOW,
    })).toBe(true);
    e.sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE project_id = ? AND id = ?`, [over.project ?? 'proj_1', runId]);
    return credential;
  };
  const reads = () => e.sqlite.query(`SELECT project_id AS projectId, run_id AS runId, session_id AS sessionId, token_id AS tokenId, received_at AS receivedAt FROM run_reads ORDER BY run_id, session_id`).all();
  const get = async (path: string, sub?: string) => {
    const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(e.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4' } }), env as never);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return { ...e, dispatch, reads, get, session, spore };
}

describe('what a member reads off a session and a run', () => {

  it('keeps each Project\'s reads to itself: the same run and session ids under another Project are never read through this one', async () => {
    const { db, sqlite, dispatch, spore, get } = await setup();
    sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, title) VALUES ('proj_2', 'sess_1', 'm1', 'tok_1', ?, ?, 'Theirs')`, [NOW, NOW]);
    const harness = await dispatch('run_x', SWEEP, { sessionId: null, project: 'proj_2' });
    // A run of this Project under the same id, which read another session and wrote nothing.
    const ourRun = await dispatch('run_x', SWEEP, { sessionId: null });
    expect(await recordRunReads(db, { projectId: 'proj_2' }, { runId: 'run_x', tokenId: harness.tokenId, sessionIds: ['sess_1'], receivedAt: NOW })).toBe(1);
    expect(await recordRunReads(db, { projectId: 'proj_1' }, { runId: 'run_x', tokenId: ourRun.tokenId, sessionIds: ['sess_2'], receivedAt: NOW })).toBe(1);
    spore('sp_theirs', 'sess_1', 'run_x', 'proj_2');
    expect((await get('/api/projects/proj_1/sessions/sess_1')).body.outcome).toEqual({ runs: [], spores: { total: 0, items: [] } });
    const listed = await get('/api/projects/proj_1/runs');
    expect(listed.body.rows[0].outcome).toEqual({ spores: 0, sessions: 1, readsRecorded: true });
    const ours = await get('/api/projects/proj_1/runs/run_x');
    expect({ status: ours.status, read: ours.body.read, produced: ours.body.produced }).toEqual({
      status: 200,
      read: { sessions: [{ sessionId: 'sess_2', title: 'Title of sess_2', readAt: NOW }], total: 1, recorded: true },
      produced: { spores: { total: 0, items: [] } },
    });
    const theirs = await get('/api/projects/proj_2/sessions/sess_1');
    expect(theirs.body.outcome.runs.map((r: { runId: string }) => r.runId)).toEqual(['run_x']);
    expect(theirs.body.outcome.spores.total).toBe(1);
  });
});

describe('retention', () => {
  it('removes a run\'s reads with the run when run retention takes it, and leaves every other run\'s', async () => {
    const { db, sqlite, dispatch, reads } = await setup();
    const old = await dispatch('run_old', SWEEP, { sessionId: null });
    await dispatch('run_new', SWEEP, { sessionId: null });
    for (const runId of ['run_old', 'run_new']) await recordRunReads(db, { projectId: 'proj_1' }, { runId, tokenId: old.tokenId, sessionIds: ['sess_1', 'sess_2'], receivedAt: NOW });
    sqlite.run(`UPDATE agent_runs SET status = 'completed', completed_at = ? WHERE id = 'run_old'`, [NOW - 100_000]);
    expect(await pruneTerminalRuns(db, NOW - 50_000, 100)).toBeGreaterThanOrEqual(1);
    expect(sqlite.query(`SELECT id FROM agent_runs WHERE id IN ('run_old', 'run_new')`).all()).toEqual([{ id: 'run_new' }]);
    expect((reads() as Array<{ runId: string }>).map((r) => r.runId)).toEqual(['run_new', 'run_new']);
  });

  it('removes the record of every run reading a deleted session, and leaves those runs and their other reads', async () => {
    const { db, dispatch, reads, get } = await setup();
    const harness = await dispatch('run_x', SWEEP, { sessionId: null });
    await recordRunReads(db, { projectId: 'proj_1' }, { runId: 'run_x', tokenId: harness.tokenId, sessionIds: ['sess_1', 'sess_2'], receivedAt: NOW });
    expect((await tombstoneSession({ db }, { projectId: 'proj_1' }, 'sess_1', 'mem_machine_1', NOW)).applied).toBe(true);
    expect(reads()).toEqual([expect.objectContaining({ runId: 'run_x', sessionId: 'sess_2' })]);
    expect((await get('/api/projects/proj_1/runs/run_x')).body.read.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual(['sess_2']);
    // A record that lands after the deletion — a read deferred past it — writes nothing.
    expect(await recordRunReads(db, { projectId: 'proj_1' }, { runId: 'run_x', tokenId: harness.tokenId, sessionIds: ['sess_1'], receivedAt: NOW + 1 })).toBe(0);
    expect(reads()).toEqual([expect.objectContaining({ runId: 'run_x', sessionId: 'sess_2' })]);
  });

  it('never lists a deleted session among a run\'s reads, recorded or known from its spores and dispatch', async () => {
    const { db, sqlite, dispatch, spore, get, session } = await setup();
    session('sess_3');
    const harness = await dispatch('run_rec', SWEEP, { sessionId: null });
    await recordRunReads(db, { projectId: 'proj_1' }, { runId: 'run_rec', tokenId: harness.tokenId, sessionIds: ['sess_1', 'sess_2', 'sess_3'], receivedAt: NOW });
    await dispatch('run_old', TITLING, { sessionId: 'sess_1' });
    spore('sp_old', 'sess_2', 'run_old');
    // A tombstone standing without the deletion's sweep, as a record racing the sweep would leave it.
    sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES ('proj_1', 'sess_1', ?, 'mem_machine_1'), ('proj_1', 'sess_2', ?, 'mem_machine_1')`, [NOW, NOW]);
    expect((await get('/api/projects/proj_1/runs/run_rec')).body.read)
      .toEqual({ sessions: [{ sessionId: 'sess_3', title: 'Title of sess_3', readAt: NOW }], total: 1, recorded: true });
    expect((await get('/api/projects/proj_1/runs/run_old')).body.read).toEqual({ sessions: [], total: 0, recorded: false });
  });
});
