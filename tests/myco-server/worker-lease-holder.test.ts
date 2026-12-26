import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
/**
 * Who holds a run, and who ran it (#1424).
 *
 * A lease is one worker's until it lapses: a second worker is refused while it
 * is live and takes the run only after the sweep returns it to the queue. And
 * the durable run names the worker that ran it after it ends, so which machine
 * won a run is read off the run rather than recovered from worker logs.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { failingStatement, sweepChange } from './helpers/store-faults.js';
import { leaseOperations } from '@myco-server-worker/core/lease-operations.js';
import { claimNextRun, endLeasedRun, expireLeases, renewLease } from '@myco-server-worker/core/harness.js';
import { HARNESS_MEMBER_ID, WORKER_LEASE_MS } from '@myco-server-worker/constants.js';
import { commit } from '@myco-server-worker/db/index.js';
import { releaseRunsLapsedInUpdate } from '@myco-server-worker/db/runs/update-stop.js';
import { serverUpdates } from '@myco-server-worker/core/server-updates.js';
import { getRunDetail, listRuns, runAttempts } from '@myco-server-worker/read/runs.js';
import worker_ from '@myco-server-worker/entry/cloudflare.js';

const NOW = 4_000_000_000_000;
const SCOPE = { projectId: 'proj_1' };
const OFFERED = [offeredHarness('claude-code')];
const RUN = { projectId: 'proj_1', runId: 'run_1' };

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  turnOnGatedCapabilities(e.sqlite);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  e.sqlite.run(
    `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
     VALUES ('proj_1', 'run_1', 'myco-agent', 'title-summary', 'queued', ?, 'worker', ?, ?, 'do the thing')`,
    [NOW, JSON.stringify({ serverUrl: 'https://s', params: { session_id: 'session', mode: 'claim' }, actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300 })],
  );
  /** A worker: an administrator's credential issued on a named machine. */
  const issued = new Map<string, string>();
  const worker = async (memberId: string, machineId: string) => {
    e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'a worker', ?, 'admin')`, [memberId, NOW]);
    const minted = await runnerCredential(e.db, machineId, NOW);
    issued.set(minted.tokenId, minted.token);
    return minted.tokenId;
  };
  /** A worker route asked over the Deployment's own pipeline, as the worker whose credential this is. */
  const route = async (tokenId: string, path: string, body: unknown) => {
    const res = await worker_.fetch(new Request(`https://s${path}`, { method: 'POST', headers: memberHeaders(issued.get(tokenId)!), body: JSON.stringify(body) }), e.env);
    return await res.json() as Record<string, unknown>;
  };
  const claim = (tokenId: string, now: number) => claimNextRun(e.serverEnv, { principal: runnerWorker(tokenId, 'unused'), harnesses: OFFERED, now });
  const row = () => e.sqlite.query(`SELECT status, leased_runner_credential_id AS leasedBy, lease_expires_at AS leaseExpiresAt FROM agent_runs WHERE id = 'run_1'`).get() as Record<string, unknown>;
  return { e, worker, claim, row, route };
}

describe('the lease on a run', () => {
  it('refuses a second worker while the first holds a live lease', async () => {
    const r = await rig();
    const [mac, vm] = [await r.worker('mem_mac', 'sirkirby_mac'), await r.worker('mem_vm', 'local_vm')];
    const held = await r.claim(mac, NOW);
    if (!held.claimed) throw new Error('not claimed');
    // Every instant inside the lease: the other worker is told there is nothing to take, and cannot renew it.
    for (const at of [NOW + 1, NOW + WORKER_LEASE_MS / 2, NOW + WORKER_LEASE_MS - 1]) {
      expect(await r.claim(vm, at)).toEqual({ claimed: false, reason: 'no_work' });
      expect((await renewLease(r.e.serverEnv, { principal: runnerWorker(vm, 'm1'), now: at }, { ...RUN, attemptId: held.run.attemptId })).held).toBe(false);
      expect(await expireLeases(r.e.serverEnv, at)).toBe(0);
    }
    expect(r.row()).toMatchObject({ status: 'running', leasedBy: mac });
  });

  it('hands a run on once its holder genuinely stopped renewing, and not to the holder that lapsed', async () => {
    const r = await rig();
    const [mac, vm] = [await r.worker('mem_mac', 'sirkirby_mac'), await r.worker('mem_vm', 'local_vm')];
    const lapsed = await r.claim(mac, NOW);
    if (!lapsed.claimed) throw new Error('not claimed');
    expect(await expireLeases(r.e.serverEnv, NOW + WORKER_LEASE_MS)).toBe(1);
    expect((await r.claim(vm, NOW + WORKER_LEASE_MS + 1)).claimed).toBe(true);
    expect(r.row()).toMatchObject({ status: 'running', leasedBy: vm });
    // The lapsed holder learns it lost the run, and cannot end it.
    expect((await renewLease(r.e.serverEnv, { principal: runnerWorker(mac, 'm1'), now: NOW + WORKER_LEASE_MS + 2 }, { ...RUN, attemptId: lapsed.run.attemptId })).held).toBe(false);
    expect(await endLeasedRun(r.e.serverEnv, { principal: runnerWorker(mac, 'm1'), now: NOW + WORKER_LEASE_MS + 3 }, { ...RUN, attemptId: lapsed.run.attemptId, status: 'completed' }))
      .toEqual({ ended: false, reason: 'the lease is no longer held' });
    expect(r.row()).toMatchObject({ status: 'running', leasedBy: vm });
  });
});

describe('a renewal or an end is for the attempt it names', () => {
  for (const update of ['server', 'machine'] as const) it(`tells a machine at work of a waiting update of the ${update}, and gives the job it stops back to the queue, unblamed and never twice at once`, async () => {
    const r = await rig(), now = Date.now();
    const mac = await r.worker('mem_mac', 'sirkirby_mac');
    const first = await r.claim(mac, now);
    if (!first.claimed) throw new Error('not claimed');
    const named = { ...RUN, attemptId: first.run.attemptId };
    const running = async () => (await serverUpdates.serverUpdate({ env: r.e.serverEnv, memberId: 'mem_mac', now })).runningJobs;
    expect({ lease: await r.route(mac, '/worker/lease', named), jobs: await running() }).toEqual({ lease: { persisted: true, held: true, expiresAt: expect.any(Number), leaseMs: WORKER_LEASE_MS }, jobs: 1 });
    r.e.sqlite.run("INSERT INTO run_subject_interruptions(project_id,task,subject,interruptions) VALUES('proj_1','title-summary','session',2)");
    if (update === 'machine') {
      r.e.sqlite.run("INSERT INTO runner_update_requests(runner_id,id,requested_at) VALUES(?,'asked',?)", [runnerWorker(mac, 'm1').runnerId, now]);
      expect(await r.route(mac, '/worker/lease', named)).toMatchObject({ held: true, updateRequest: { id: 'asked', requestedAt: now } });
      const vm = await r.worker('mem_vm', 'local_vm');
      expect(await r.route(vm, '/worker/hand-back', named)).toEqual({ persisted: true, handedBack: 0 });
      // A late request for an attempt before this one, or for none, takes nothing.
      for (const body of [{}, { attemptId: 'attempt_before' }]) expect(await r.route(mac, '/worker/hand-back', body)).toMatchObject({ handedBack: 0 });
      expect([await r.route(mac, '/worker/hand-back', named), await r.route(mac, '/worker/hand-back', named)]).toEqual([{ persisted: true, handedBack: 1 }, { persisted: true, handedBack: 0 }]);
    } else {
      r.e.sqlite.run(`INSERT INTO server_operator(id,machine_id,member_id,bound_at,generation,fingerprint,serving_version,serving_release)
      SELECT 1,machine_id,'mem_mac',?,'g','f','v','2.0.0' FROM runners WHERE id=?`, [now, runnerWorker(mac, 'm1').runnerId]);
      r.e.sqlite.run("INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,requested_by,policy_revision,state) VALUES('up',1,'2.0.1','stable',?,'mem_mac',0,'pending')", [now]);
      expect(await r.route(mac, '/worker/lease', named)).toMatchObject({ held: true, serverUpdatePending: true });
      // A hint that cannot be read leaves the renewal as it is, and is recorded.
      const lines = spyOn(console, 'log').mockImplementation(() => {});
      const asked = { db: failingStatement(r.e.serverEnv.db, 'serverUpdates.runnerContactMatch').store, worker: runnerWorker(mac, 'm1'), lease: { ...named, standing: 'held' as const }, now, clock: () => now };
      expect(await leaseOperations.renew(asked)).toEqual({ held: true, expiresAt: expect.any(Number), leaseMs: expect.any(Number) });
      expect(lines.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([{ kind: 'update_hint_failed', runnerId: asked.worker.runnerId, error_class: 'unknown', error_reason: 'Error:unknown' }]);
      lines.mockRestore();

      r.e.sqlite.run('UPDATE agent_runs SET lease_expires_at=?', [now]);
      await commit(r.e.db, ...releaseRunsLapsedInUpdate(now));
    }
    const read = async () => (await listRuns(r.e.db, SCOPE, now, 'mem_viewer')).rows[0]!;
    const note = update === 'server' ? 'Stopped for a server update. The work starts again by itself.' : 'Stopped to update the machine it ran on. The work starts again by itself.';
    expect({ run: await read(), jobs: await running() }).toMatchObject({ run: { status: 'queued', failed: false, worker: null, stoppedNote: note }, jobs: 0 });
    expect(await r.route(mac, '/worker/lease', named)).toMatchObject({ held: false });
    expect(await r.route(mac, '/worker/end', { ...named, status: 'completed' })).toMatchObject({ ended: false });
    const again = await r.claim(mac, now + 1);
    if (!again.claimed) throw new Error('not claimed again');
    expect(again.run).toMatchObject({ id: 'run_1' });
    expect(await r.route(mac, '/worker/end', { ...named, status: 'completed' })).toMatchObject({ ended: false });
    expect(Object.keys(await read())).not.toContain('stoppedNote');
    expect(r.e.sqlite.query('SELECT interruptions FROM run_subject_interruptions').all()).toEqual([{ interruptions: 2 }]);
    // A lapse after it says the runner stopped answering, and nothing of the update, which is over.
    await expireLeases(r.e.serverEnv, now + 1 + WORKER_LEASE_MS);
    expect(await read()).toMatchObject({ status: 'queued', stoppedNote: 'The runner stopped answering. The work starts again by itself.' });
    expect((await r.claim(mac, now + 2 + WORKER_LEASE_MS)).claimed).toBe(true);
    expect((await runAttempts(r.e.db, SCOPE, 'run_1')).rows.map((attempt) => attempt.queuedAgain)).toEqual([undefined, update, 'silence']);
  });

  it('renews the attempt a worker names and no earlier one, and refuses a renewal without an attempt', async () => {
    const r = await rig();
    // The first attempt expires before the real clock used by the Deployment pipeline.
    const now = Date.now() - WORKER_LEASE_MS - 1;
    const mac = await r.worker('mem_mac', 'sirkirby_mac');
    const first = await r.claim(mac, now);
    if (!first.claimed) throw new Error('not claimed');
    // The same worker's lease lapses and it takes the run again: a second attempt, on the same credential.
    await expireLeases(r.e.serverEnv, now + WORKER_LEASE_MS);
    const second = await r.claim(mac, now + WORKER_LEASE_MS + 1);
    if (!second.claimed) throw new Error('not reclaimed');
    expect(second.run.attemptId).not.toBe(first.run.attemptId);
    expect(await r.route(mac, '/worker/lease', { ...RUN, attemptId: first.run.attemptId })).toMatchObject({ persisted: true, held: false });
    expect(await r.route(mac, '/worker/lease', { ...RUN, attemptId: second.run.attemptId })).toMatchObject({ persisted: true, held: true, leaseMs: WORKER_LEASE_MS });
    expect(await r.route(mac, '/worker/lease', RUN)).toMatchObject({ persisted: true, held: false });
  });

  it('refuses a renewal naming an attempt it cannot read, as it refuses such an end', async () => {
    const r = await rig();
    const mac = await r.worker('mem_mac', 'sirkirby_mac');
    expect((await r.claim(mac, Date.now())).claimed).toBe(true);
    for (const attemptId of ['not an id!', 42, '']) {
      expect({ attemptId, lease: await r.route(mac, '/worker/lease', { ...RUN, attemptId }) })
        .toEqual({ attemptId, lease: { persisted: false, code: 'parse', reason: expect.any(String) } });
      expect({ attemptId, end: await r.route(mac, '/worker/end', { ...RUN, status: 'failed', attemptId }) })
        .toEqual({ attemptId, end: { persisted: false, code: 'parse', reason: expect.any(String) } });
    }
    expect(r.row()).toMatchObject({ status: 'running', leasedBy: mac });
  });

  it('neither renews nor ends a run that leaves its holder at any point of the call, and still takes that attempt\'s log', async () => {
    for (const path of ['/worker/lease', '/worker/end', '/worker/steps']) for (const lost of ['taken over', 'replaced', 'ended']) {
      const r = await rig(), { sqlite, env, db } = r.e, log = path === '/worker/steps';
      const [mac, vm] = [await r.worker('mem_mac', 'sirkirby_mac'), await r.worker('mem_vm', 'local_vm')];
      const next = await issueMemberToken(db, { memberId: HARNESS_MEMBER_ID, machineId: null }, NOW), claimed = await r.claim(mac, NOW);
      if (!claimed.claimed) throw new Error('not claimed');
      // The attempt's own credential may go once its run is over. Nothing else may move.
      const held = () => JSON.stringify(['agent_runs', 'agent_run_attempts', 'agent_run_steps', `member_credentials WHERE id<>'${claimed.run.attemptId}'`].map((rows) => sqlite.query(`SELECT * FROM ${rows}`).all()));
      const kept = sqlite.query('SELECT status,leased_runner_id,leased_runner_credential_id,dispatched_by,lease_expires_at FROM agent_runs').values()[0] as string[];
      const ask = { ...RUN, attemptId: claimed.run.attemptId, ...(log ? { page: 0, pages: 1, total: 1, overflow: 0, unrecognized: { total: 0, shapes: {} },
        steps: [{ seq: 0, callId: null, kind: 'read', tool: 'Read', target: null, outcome: 'ok', exitCode: null, startedAt: NOW, endedAt: NOW }] } : { status: 'failed' }) };
      let expected = held();
      await sweepChange(db, {
        request: (store) => { (env as { MYCO_DB: unknown }).MYCO_DB = store; return r.route(mac, path, ask); },
        stored: () => held() !== expected,
        change: () => {
          if (lost === 'ended') sqlite.run("UPDATE agent_runs SET status='failed',lease_expires_at=NULL");
          else sqlite.run('UPDATE agent_runs SET dispatched_by=?,leased_runner_id=COALESCE(?,leased_runner_id),leased_runner_credential_id=COALESCE(?,leased_runner_credential_id)',
            [next.tokenId, ...(lost === 'replaced' ? [null, null] : [runnerWorker(vm, 'local_vm').runnerId, vm])]);
          expected = held();
        },
        undo: () => {
          sqlite.exec('DELETE FROM agent_run_steps; DELETE FROM attempt_head; UPDATE member_credentials SET revoked_at=NULL,revoked_by=NULL');
          sqlite.run('UPDATE agent_runs SET status=?,leased_runner_id=?,leased_runner_credential_id=?,dispatched_by=?,lease_expires_at=?', kept);
          expected = held();
        },
        check: (answer, { landed, afterStored }) => {
          if (log) expect(answer).toEqual({ persisted: true, stored: true, landed: 1 });
          else if (landed && !afterStored) expect({ answer, held: held() }).toEqual({ answer: { persisted: true, [path === '/worker/end' ? 'ended' : 'held']: false, reason: expect.any(String) }, held: expected });
        },
      });
      sqlite.close();
    }
  });
});

describe('the worker that ran a run', () => {
  it('is named on the run after it ends, with the machine its credential was issued to', async () => {
    const r = await rig();
    const [mac, vm] = [await r.worker('mem_mac', 'sirkirby_mac'), await r.worker('mem_vm', 'local_vm')];
    const claimed = await r.claim(vm, NOW);
    if (!claimed.claimed) throw new Error('not claimed');
    expect(await r.claim(mac, NOW + 1)).toEqual({ claimed: false, reason: 'no_work' });
    expect(await endLeasedRun(r.e.serverEnv, { principal: runnerWorker(vm, 'm1'), now: NOW + 5_000 }, { ...RUN, status: 'failed', error: 'x', attemptId: claimed.run.attemptId }))
      .toMatchObject({ ended: true });

    // The lease is over, and the run still says whose it was.
    expect(r.row()).toMatchObject({ status: 'failed', leasedBy: vm, leaseExpiresAt: null });
    const detail = await getRunDetail(r.e.db, SCOPE, 'run_1', Date.now(), 'mem_viewer');
    expect(detail?.run).toMatchObject({ status: 'failed', leasedBy: null, leaseExpiresAt: null, worker: { runner: { id: runnerWorker(vm, 'local_vm').runnerId } } });
    const page = await listRuns(r.e.db, SCOPE, Date.now(), 'mem_viewer');
    expect(page.rows[0]).toMatchObject({ id: 'run_1', worker: { runner: { id: runnerWorker(vm, 'local_vm').runnerId } } });
  });

  it('is named while the run is held, and names nobody for a run no worker took', async () => {
    const r = await rig();
    const mac = await r.worker('mem_mac', 'sirkirby_mac');
    expect((await getRunDetail(r.e.db, SCOPE, 'run_1', Date.now(), 'mem_viewer'))?.run).toMatchObject({ status: 'queued', worker: null });
    await r.claim(mac, NOW);
    expect((await getRunDetail(r.e.db, SCOPE, 'run_1', Date.now(), 'mem_viewer'))?.run).toMatchObject({ status: 'running', leasedBy: mac, worker: { runner: { id: runnerWorker(mac, 'sirkirby_mac').runnerId } } });
    // A run returned to the queue names nobody: nobody is running it.
    await expireLeases(r.e.serverEnv, NOW + WORKER_LEASE_MS);
    expect((await getRunDetail(r.e.db, SCOPE, 'run_1', Date.now(), 'mem_viewer'))?.run).toMatchObject({ status: 'queued', worker: null });
  });
});
