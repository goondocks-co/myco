import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { offeredHarness } from './helpers/offered-harness.js';
/**
 * Who reaches the worker control plane, and what it answers.
 *
 * Three properties the route table alone cannot state: a claim names no
 * Project and is answered anyway, a member who does not administer the
 * Deployment is refused before anything is minted, and a run's own credential
 * reaches none of these routes.
 */
import { jsonBody } from '../helpers/json-body.js';
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { runnerCredential } from './helpers/worker-principal.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { HARNESS_MEMBER_ID, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;

function post(token: string, path: string, body: unknown, extra: Record<string, string> = {}): Request {
  return new Request(`https://s${path}`, { method: 'POST', headers: memberHeaders(token, extra), body: JSON.stringify(body) });
}

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  turnOnGatedCapabilities(e.sqlite);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  const member = async (id: string, role: 'admin' | 'member') => {
    await ensureMember(e.db, id, NOW, role, id);
    return (await issueMemberToken(e.db, { memberId: id, machineId: id }, NOW)).token;
  };
  await ensureMember(e.db, HARNESS_MEMBER_ID, NOW, 'member', 'harness runtime');
  const harness = (await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, NOW)).token;
  const json = async (req: Request) => {
    const res = await worker.fetch(req, e.env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { e, member, harness, json };
}

const PATHS = ['/worker/claim', '/worker/lease', '/worker/end', '/worker/repository', '/worker/models', '/worker/steps'] as const;

describe('the worker control plane', () => {
  it('refuses an administrator member credential with the terminal retirement answer', async () => {
    const r = await rig();
    const admin = await r.member('mem_admin', 'admin');
    const before = r.e.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get();
    for (const path of PATHS) {
      expect({ path, ...await r.json(post(admin, path, {})) }).toEqual({
        path, status: 200, body: { persisted: false, code: 'not_admin', reason: expect.stringContaining('Register a runner') },
      });
    }
    expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get()).toEqual(before);
  });

  it('refuses every route to a run\'s own credential: a run drives no worker', async () => {
    const r = await rig();
    for (const path of PATHS) {
      const answered = await r.json(post(r.harness, path, {}));
      expect({ path, ...answered }).toEqual({ path, status: 200, body: { persisted: false, code: 'run_scope', reason: expect.any(String) } });
    }
  });

  it('refuses a body it cannot read, and answers a lease and an end it can', async () => {
    const r = await rig();
    const runnerToken = (await runnerCredential(r.e.db, 'worker', Date.now())).token;
    const unreadable = await worker.fetch(new Request('https://s/worker/lease', { method: 'POST', headers: memberHeaders(runnerToken), body: 'not json' }), r.e.env);
    expect(await jsonBody(unreadable)).toEqual({ persisted: false, code: 'parse', reason: expect.any(String) });

    const unknownRun = (projectId: string) => r.json(post(runnerToken, '/worker/lease', { projectId, runId: 'run_absent' }));
    const unheld = await unknownRun('proj_1');
    expect(unheld).toEqual({ status: 200, body: { persisted: true, held: false, reason: expect.any(String) } });
    expect(await unknownRun('missing')).toEqual(unheld);
    expect(await r.json(post(runnerToken, '/worker/end', { projectId: 'proj_1', runId: 'run_absent', status: 'failed' })))
      .toEqual({ status: 200, body: { persisted: true, ended: false, reason: expect.any(String) } });
    // An end that names no outcome is answered rather than guessed at.
    expect((await r.json(post(runnerToken, '/worker/end', { projectId: 'proj_1', runId: 'run_absent' }))).body)
      .toEqual({ persisted: true, ended: false, reason: expect.any(String) });
  });

  it('reports its cadence and refuses a claimed attempt under a different Project', async () => {
    const r = await rig();
    const runnerToken = (await runnerCredential(r.e.db, 'worker', Date.now())).token;
    const idle = await r.json(post(runnerToken, '/worker/claim', { harnesses: [] }));
    expect(idle.body.pollAfterMs).toEqual(expect.any(Number));

    // A claimed answer carries how often to renew; an idle one carries how long
    // to wait. Both are the Deployment's to change.
    r.e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    r.e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
       VALUES ('proj_1', 'run_c', 'myco-agent', 'title-summary', 'queued', ?, 'worker', ?, ?, 'do it')`,
      [NOW, JSON.stringify({ params: { session_id: 'fixture-session', mode: 'claim' }, serverUrl: 'https://s', actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300 })],
    );
    const claimed = await r.json(post(runnerToken, '/worker/claim', { harnesses: [offeredHarness('claude-code')] }));
    expect(claimed.body.claimed).toBe(true);
    expect(claimed.body.heartbeatMs).toEqual(expect.any(Number));
    const run = claimed.body.run as { id: string; attemptId: string };
    expect(await r.json(post(runnerToken, '/worker/lease', { projectId: 'proj_2', runId: run.id, attemptId: run.attemptId })))
      .toEqual({ status: 200, body: { persisted: false, code: 'no_project', reason: 'Project not found' } });
  });

  it('ignores a Project header a worker sends: the Project is the run\'s, never the caller\'s', async () => {
    const r = await rig();
    const runnerToken = (await runnerCredential(r.e.db, 'worker', Date.now())).token;
    const answered = await r.json(post(runnerToken, '/worker/claim', { harnesses: [] }, { [PROJECT_HEADER]: 'proj_elsewhere' }));
    expect(answered.status).toBe(200);
    expect(answered.body.persisted).toBe(true);
  });
});
