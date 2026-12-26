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

const PATHS = ['/worker/claim', '/worker/lease', '/worker/end', '/worker/repository', '/worker/models', '/worker/steps', '/worker/hand-back'] as const;

describe('the worker control plane', () => {
  it('refuses an administrator member credential before authentication', async () => {
    const r = await rig();
    const admin = await r.member('mem_admin', 'admin');
    const before = r.e.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get();
    for (const path of PATHS) {
      expect({ path, ...await r.json(post(admin, path, {})) }).toEqual({
        path, status: 401, body: { error: 'unauthorized' },
      });
    }
    expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get()).toEqual(before);
  });

  it('refuses every route to a run\'s own credential: a run drives no worker', async () => {
    const r = await rig();
    for (const path of PATHS) {
      const answered = await r.json(post(r.harness, path, {}));
      expect({ path, ...answered }).toEqual({ path, status: 401, body: { error: 'unauthorized' } });
    }
  });

  it('refuses a body it cannot read, and answers an end it can', async () => {
    const r = await rig();
    const runnerToken = (await runnerCredential(r.e.db, 'worker', Date.now())).token;
    const unreadable = await worker.fetch(new Request('https://s/worker/lease', { method: 'POST', headers: memberHeaders(runnerToken), body: 'not json' }), r.e.env);
    expect(await jsonBody(unreadable)).toEqual({ persisted: false, code: 'parse', reason: expect.any(String) });

    // An end that names no outcome is answered rather than guessed at.
    expect((await r.json(post(runnerToken, '/worker/end', { projectId: 'proj_1', runId: 'run_absent' }))).body)
      .toEqual({ persisted: true, ended: false, reason: expect.any(String) });
  });

  it('reports its cadence, records an idle claim as contact, and gives a claim the queue\'s Project whatever Project the request names', async () => {
    const r = await rig();
    const runnerToken = (await runnerCredential(r.e.db, 'worker', Date.now())).token;
    const idle = await r.json(post(runnerToken, '/worker/claim', { harnesses: [] }));
    expect(idle.body).toEqual({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: expect.any(Number) });
    expect(r.e.sqlite.query('SELECT last_reason FROM runner_contacts').all()).toEqual([{ last_reason: 'no_work' }]);

    // A claimed answer carries how often to renew; an idle one carries how long
    // to wait. Both are the Deployment's to change.
    r.e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    r.e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
       VALUES ('proj_1', 'run_c', 'myco-agent', 'title-summary', 'queued', ?, 'worker', ?, ?, 'do it')`,
      [NOW, JSON.stringify({ params: { session_id: 'fixture-session', mode: 'claim' }, serverUrl: 'https://s', actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300 })],
    );
    const claimed = await r.json(post(runnerToken, '/worker/claim', { harnesses: [offeredHarness('claude-code')], projectId: 'proj_2', runId: 'run_x' }, { [PROJECT_HEADER]: 'proj_2' }));
    expect(claimed.body).toMatchObject({ claimed: true, run: { projectId: 'proj_1', id: 'run_c' } });
    expect(claimed.body.heartbeatMs).toEqual(expect.any(Number));
    const run = claimed.body.run as { id: string; attemptId: string };
    const page = { status: 'failed', page: 0, pages: 1, total: 0, overflow: 0, unrecognized: { total: 0, shapes: {} }, steps: [] };
    for (const path of ['/worker/lease', '/worker/end', '/worker/repository', '/worker/steps']) {
      const ask = (named: object) => r.json(post(runnerToken, path, { ...(path === '/worker/steps' ? page : { status: 'failed' }), ...named }));
      expect(await ask({ projectId: 'proj_2', runId: run.id, attemptId: run.attemptId })).toEqual({ status: 200, body: { persisted: false, code: 'no_project', reason: 'Project not found' } });
      // An id another Project holds, and one in a Project that does not exist, read as one nobody holds.
      const attemptId = 'not-its-own', absent = await ask({ projectId: 'proj_2', runId: 'run_absent', attemptId });
      expect(absent.body).toMatchObject({ persisted: true, reason: expect.any(String) });
      for (const projectId of ['proj_2', 'missing']) expect(await ask({ projectId, runId: run.id, attemptId })).toEqual(absent);
    }
    const end = () => r.json(post(runnerToken, '/worker/end', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, status: 'failed' }));
    expect((await end()).body).toMatchObject({ ended: true });
    expect((await end()).body).toEqual({ persisted: true, ended: false, reason: 'the run is not running' });
  });
});
