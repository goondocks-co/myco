/**
 * The queue: a dispatch past a limit is a run row that waits, launched by the
 * drain as capacity returns, in order, and never refused. What a queued row
 * never has — a credential, a start — is held as firmly as what it has.
 */
import { describe, expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { DRAIN_BATCH, dispatchPrepared, dispatchTask, drainQueue, endQueuedRun, enqueueDispatch, launchDispatch, LimitReached, prepareDispatch, RuntimeDraining } from '@myco-server-worker/core/harness.js';
import { LAUNCH_REFUSED_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { agentRunRetention, QUEUE_EXPIRED_ERROR, QUEUE_MAX_AGE_MS, runStaleSweep } from '@myco-server-worker/core/jobs-run.js';
import { claimRun, launchQueued, recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { listQueuedAcrossProjects } from '@myco-server-worker/db/runs/queue.js';
import { seedCredential } from './helpers/d1.js';
import { sqliteEnv, turnOnGatedCapabilities, withHarness } from './helpers/fixtures.js';
import { prepared } from './helpers/prepared.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';

const NOW = 1_800_000_000_000;
const ORIGIN = 'https://s';
const WRAP_KEY = btoa('w'.repeat(32));
const PROBE_KEY = 'sk-ant-test-queue-probe';
type Launch = { runId: string; timeoutSeconds: number; envVars: Record<string, string> };

async function fixture(opts: { bound?: boolean; refuse?: () => Error | undefined } = {}) {
  const e = sqliteEnv();
  e.env.SECRET_WRAP_KEY = { get: async () => WRAP_KEY };
  turnOnGatedCapabilities(e.sqlite);
  const launches: Launch[] = [];
  const wakes: number[] = [];
  const base = opts.bound === false ? e.serverEnv : withHarness(() => e.serverEnv, {
    launch: async (spec) => {
      const refusal = opts.refuse?.();
      if (refusal !== undefined) throw refusal;
      launches.push(spec);
    },
  });
  const env: ServerEnv = { ...base, wake: async () => { wakes.push(Date.now()); } };
  const setting = (leaf: string, value: unknown) => e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, ?, 'mem_1')`, [leaf, JSON.stringify(value), NOW]);
  const clear = (leaf: string) => e.sqlite.run(`DELETE FROM deployment_settings WHERE leaf = ?`, [leaf]);
  const secrets = deploymentSecretStore(env.db, env.wrappingKey);
  await secrets.put('anthropic', PROBE_KEY, 'test', NOW);
  const run = (id: string) => e.sqlite.query(`SELECT status, task, started_at AS startedAt, queued_at AS queuedAt, held_by AS heldBy, dispatched_by AS dispatchedBy, run_context AS runContext, dispatch_spec AS dispatchSpec, error FROM agent_runs WHERE id = ?`).get(id) as Record<string, unknown> | null;
  const dispatch = (task = 'embedding-reconcile', now = NOW) => dispatchTask(env, task, 'proj_1', { serverUrl: ORIGIN, actor: 'mem_1', timeoutSeconds: 120 }, now);
  const complete = (id: string, at = NOW) => e.sqlite.run(`UPDATE agent_runs SET status = 'completed', completed_at = ? WHERE id = ?`, [at, id]);
  return { ...e, env, launches, wakes, setting, clear, secrets, run, dispatch, complete };
}

describe('a dispatch past a limit', () => {
  it('launches once there is room, however many older runs wait for a runner', async () => {
    const f = await fixture();
    f.setting('agent.limits.concurrent_runs', 1);
    const first = (await f.dispatch()) as { runId: string };
    const queued = (await f.dispatch('embedding-reconcile', NOW + 1)) as { runId: string };
    for (let i = 0; i < DRAIN_BATCH; i += 1) {
      f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec) VALUES ('proj_1', ?, 'myco-agent', 'title-summary', 'queued', ?, 'worker', '{}')`, [`waiting-${i}`, NOW - 1_000]);
    }
    f.complete(first.runId);
    expect(await drainQueue(f.env, NOW + 2)).toBe(1);
    expect(f.run(queued.runId)?.status).toBe('pending');
    expect(f.run('waiting-0')?.status).toBe('queued');
  });

  it('is refused a claim, from any credential: nothing has been dispatched to it', async () => {
    const f = await fixture();
    f.setting('agent.limits.concurrent_runs', 1);
    await f.dispatch();
    const queued = (await f.dispatch('embedding-reconcile', NOW + 1)) as { runId: string };
    const claim = await claimRun(f.env.db, { projectId: 'proj_1' }, { id: queued.runId, agentId: 'myco-agent', task: 'embedding-reconcile', instruction: null, harness: 'h', provider: null, model: null, dryRun: false, startedAt: NOW, runContext: null, dispatchedBy: 'cred_x' }, { taskName: 'embedding-reconcile', admission: { kind: 'capability', capability: 'cortex' }, dispatchedOnly: true }, NOW);
    expect(claim.claimed).toBe(false);
    expect(f.run(queued.runId)?.status).toBe('queued');
  });
});

describe('the write is the admission', () => {
  const none = { concurrent_runs: null, task_concurrent_runs: null, task_runs_per_hour: null, fleet: null };
  const record = (id: string) => ({ id, agentId: 'myco-agent', task: 'embedding-reconcile', provider: null, model: null, runContext: null, dispatchedBy: null, startedAt: NOW });

  it('refuses a launch write at a limit in the same statement that would have written it, and admits under it', async () => {
    const f = await fixture();
    f.sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    const scope = { projectId: 'proj_1' };
    expect(await recordDispatch(f.env.db, scope, record('a'), { limits: { ...none, concurrent_runs: 1 }, now: NOW })).toBe(true);
    expect(await recordDispatch(f.env.db, scope, record('b'), { limits: { ...none, concurrent_runs: 1 }, now: NOW })).toBe(false);
    expect(f.run('b')).toBeNull();
    expect(await recordDispatch(f.env.db, scope, record('b'), { limits: { ...none, concurrent_runs: 2 }, now: NOW })).toBe(true);
    expect(await recordDispatch(f.env.db, scope, record('c'), { limits: { ...none, task_runs_per_hour: 2 }, now: NOW })).toBe(false);
    expect(await recordDispatch(f.env.db, scope, record('c'), { limits: { ...none, task_runs_per_hour: 2 }, now: NOW + 3_600_001 })).toBe(true);
    f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec) VALUES ('proj_1', 'q', 'myco-agent', 'embedding-reconcile', 'queued', ?, 'fleet', '{}')`, [NOW]);
    const launch = { task: 'embedding-reconcile', dispatchedBy: 'cred_q', startedAt: NOW, runContext: null, provider: null, model: null };
    seedCredential(f.sqlite, { id: 'cred_q', memberId: 'mem_harness', machineId: 'harness' });
    expect(await launchQueued(f.env.db, scope, 'q', launch, { limits: { ...none, fleet: 3 }, now: NOW })).toBe(false);
    expect(f.run('q')?.status).toBe('queued');
    expect(await launchQueued(f.env.db, scope, 'q', launch, { limits: { ...none, fleet: 4 }, now: NOW })).toBe(true);
    expect(f.run('q')?.status).toBe('pending');
  });

  it('revokes the credential a refused launch minted, and the dispatch lands in the queue instead', async () => {
    const f = await fixture();
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    expect(preparedOutcome.ok).toBe(true);
    f.sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'live', 'myco-agent', 'title-summary', 'running', ?)`, [NOW]);
    const spec = { serverUrl: ORIGIN, actor: 'mem_1', timeoutSeconds: 120 };
    await expect(launchDispatch(f.env, prepared(preparedOutcome), spec, NOW, { limits: { ...none, concurrent_runs: 1 } })).rejects.toBeInstanceOf(LimitReached);
    const credentials = f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE member_id = 'mem_harness'`).all() as Array<{ revoked_at: number | null }>;
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.revoked_at).toBe(NOW);
    expect(f.launches).toHaveLength(0);
    // The one dispatch path reads the load as free, loses the write to a run that lands between the read and the write, and queues.
    f.setting('agent.limits.concurrent_runs', 2);
    let raced = false;
    const racing: ServerEnv = { ...f.env, db: { ...f.env.db, prepare: (sql: string) => {
      if (!raced && sql.includes(`?, 'pending', ?`)) {
        raced = true;
        f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'live-2', 'myco-agent', 'title-summary', 'running', ?)`, [NOW]);
      }
      return f.env.db.prepare(sql);
    } } };
    const outcome = await dispatchPrepared(racing, prepared(preparedOutcome), spec, NOW + 1);
    expect(outcome).toMatchObject({ queued: true, heldBy: 'concurrent_runs' });
    expect(f.run((outcome as { runId: string }).runId)?.status).toBe('queued');
    expect(f.launches).toHaveLength(0);
  });

  it('revokes the credential a run whose runtime refused to start minted, and fails its row in the runtime\'s own words', async () => {
    const f = await fixture({ refuse: () => new Error('the harness runtime refused to launch run_refused: duplicate') });
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    expect(preparedOutcome.ok).toBe(true);
    const spec = { serverUrl: ORIGIN, actor: 'mem_1', timeoutSeconds: 120, runId: 'run_refused' };

    await expect(launchDispatch(f.env, prepared(preparedOutcome), spec, NOW)).rejects.toThrow(/duplicate/);
    // The row carries the refusal's own word, which is the only place an operator reads why.
    expect(f.run('run_refused')).toMatchObject({ status: 'failed', error: `${LAUNCH_REFUSED_ERROR}: the harness runtime refused to launch run_refused: duplicate` });

    // A run that never started never presents the credential minted for it.
    const credentials = f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE member_id = 'mem_harness'`).all() as Array<{ revoked_at: number | null }>;
    expect(credentials).toHaveLength(1);
    expect(credentials[0]!.revoked_at).toBe(NOW);
  });
});

/**
 * A runtime that is stopping is not a run that failed.
 *
 * Every `myco server update` stops the harness first, and a wake landing inside
 * that window reaches a supervisor answering `draining`. A refusal treated as
 * terminal would fail the dispatch that caused the wake and then walk the queue
 * failing every row behind it.
 */
/** Every line the emit surface wrote while `act` ran. */
async function emitted(act: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const log = console.log;
  console.log = (text?: unknown) => {
    try { lines.push(JSON.parse(String(text)) as Record<string, unknown>); } catch { /* not a telemetry line */ }
  };
  try { await act(); } finally { console.log = log; }
  return lines;
}

describe('a runtime that is not taking runs', () => {
  const draining = () => new RuntimeDraining('the harness runtime refused to launch: draining');

  it('leaves no credential when the atomic launch write throws', async () => {
    const f = await fixture();
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    await enqueueDispatch(f.env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'q_throws' }, 'fleet', NOW);

    // The store fails the write that would have named the credential.
    const broken: ServerEnv = { ...f.env, db: { ...f.env.db, prepare: (sql: string) => {
      if (sql.includes(`SET status = 'pending'`)) throw new Error('the store is unreachable');
      return f.env.db.prepare(sql);
    } } };

    const lines = await emitted(async () => { expect(await drainQueue(broken, NOW + 1)).toBe(0); });
    // The row is as the queue left it, and the drain says the write never landed.
    expect(f.run('q_throws')).toMatchObject({ status: 'queued', heldBy: 'fleet', dispatchedBy: null });
    expect(lines.filter((l) => l.kind === 'harness_drain_failed').map((l) => l.runId)).toEqual(['q_throws']);
    expect(lines.some((l) => l.kind === 'harness_drain_refused')).toBe(false);
    // The rejected transaction leaves no credential row.
    const credentials = f.sqlite.query(`SELECT revoked_at AS r FROM member_credentials WHERE member_id = 'mem_harness'`).all() as Array<{ r: number | null }>;
    expect(credentials).toEqual([]);
  });

  it('leaves a row another drain took to that drain, and carries on with the rest', async () => {
    const f = await fixture();
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    for (const id of ['q_taken', 'q_next']) {
      await enqueueDispatch(f.env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: id }, 'fleet', NOW);
    }

    // Another drain moves the first row past `queued` between this drain's read
    // and its write, which is what the launch's guarded write answers.
    let raced = false;
    const racing: ServerEnv = { ...f.env, db: { ...f.env.db, prepare: (sql: string) => {
      if (!raced && sql.includes(`SET status = 'pending'`)) {
        raced = true;
        f.sqlite.run(`UPDATE agent_runs SET status = 'pending' WHERE id = 'q_taken'`);
      }
      return f.env.db.prepare(sql);
    } } };

    const lines = await emitted(async () => { expect(await drainQueue(racing, NOW + 1)).toBe(1); });
    expect(lines.filter((l) => l.kind === 'harness_drain_raced'))
      .toEqual([{ kind: 'harness_drain_raced', runId: 'q_taken', task: 'embedding-reconcile', projectId: 'proj_1' }]);
    // The row the other drain took is left as it took it, and the next row ran.
    expect(f.run('q_taken')?.status).toBe('pending');
    expect(f.run('q_next')?.status).toBe('pending');
    expect(f.launches.map((l) => l.runId)).toEqual(['q_next']);
  });

  it('leaves a run alone when the launch answer was lost after its runtime claimed it', async () => {
    // The launch reached a runtime, the child claimed the run, and only the
    // answer went missing: the row has moved past `pending` and holds a live
    // credential the runtime is using.
    let claimed = false;
    const f = await fixture({
      refuse: () => {
        if (claimed) return undefined;
        claimed = true;
        return draining();
      },
    });
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    const original = f.env.harnessLaunch!;
    const env = {
      ...f.env,
      harnessLaunch: async (spec: Launch) => {
        f.sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE id = ?`, [spec.runId]);
        await original(spec);
      },
    };

    const launched = await launchDispatch(env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'run_claimed' }, NOW);
    expect(launched.runId).toBe('run_claimed');
    const row = f.run('run_claimed')!;
    expect(row.status).toBe('running');
    expect(row.dispatchedBy).not.toBeNull();
    // The credential the runtime is presenting is not taken from under it.
    expect(f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(row.dispatchedBy as string))
      .toEqual({ revoked_at: null });
    // Every credential but that one is retired: the row names one child.
    expect((f.sqlite.query(`SELECT COUNT(*) c FROM member_credentials WHERE revoked_at IS NULL`).get() as { c: number }).c).toBe(1);
  });

  it('retires the credential of the attempt before, when a relaunch lands on a row a claim already moved', async () => {
    // The relaunch's own answer is lost, but the child it started claims first:
    // the row is running under the new credential, and the one the queue carried
    // belongs to an attempt that is over.
    let attempts = 0;
    const f = await fixture({ refuse: () => (attempts += 1) === 1 ? draining() : undefined });
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    await dispatchPrepared(f.env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'run_raced' }, NOW);
    const carried = f.run('run_raced')!.dispatchedBy as string;

    const original = f.env.harnessLaunch!;
    const racing: ServerEnv = {
      ...f.env,
      harnessLaunch: async (spec: Launch) => {
        f.sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE id = ?`, [spec.runId]);
        await original(spec);
        throw new RuntimeDraining('the harness runtime could not be reached', 'unreachable');
      },
    };
    const queuedRow = (await listQueuedAcrossProjects(f.env.db, 10))[0]!;
    const stored = JSON.parse(queuedRow.dispatchSpec!) as { serverUrl: string; actor: string; timeoutSeconds: number };
    await launchDispatch(racing, prepared(preparedOutcome), { ...stored, runId: 'run_raced', fromQueue: true }, NOW + 1);

    const row = f.run('run_raced')!;
    expect(row.status).toBe('running');
    expect(row.dispatchedBy).not.toBe(carried);
    expect(f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(carried)).toEqual({ revoked_at: NOW + 1 });
    expect(f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(row.dispatchedBy as string)).toEqual({ revoked_at: null });
  });

  it('leaves one live credential per outcome a relaunch can have, and it is the one the row names', async () => {
    const live = (f: Awaited<ReturnType<typeof fixture>>) =>
      (f.sqlite.query(`SELECT id FROM member_credentials WHERE revoked_at IS NULL ORDER BY id`).all() as Array<{ id: string }>).map((c) => c.id);
    const minted = (f: Awaited<ReturnType<typeof fixture>>) =>
      (f.sqlite.query(`SELECT COUNT(*) c FROM member_credentials`).get() as { c: number }).c;

    // A row re-queued three times over: each attempt mints one, and the row
    // goes on naming the first — the one whose child a late answer may have
    // started — so exactly one is live and the rest are retired.
    const stopping = await fixture({ refuse: () => draining() });
    const preparedOutcome = await prepareDispatch(stopping.env, 'embedding-reconcile', 'proj_1');
    await dispatchPrepared(stopping.env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'run_thrice' }, NOW);
    const first = stopping.run('run_thrice')!.dispatchedBy as string;
    for (const at of [NOW + 1, NOW + 2]) expect(await drainQueue(stopping.env, at)).toBe(0);
    expect(stopping.run('run_thrice')).toMatchObject({ status: 'queued', heldBy: 'runtime', dispatchedBy: first });
    expect(minted(stopping)).toBe(3);
    expect(live(stopping)).toEqual([first]);

    // A relaunch the runtime refuses outright ends the run, and the row names
    // neither of the two credentials in play.
    let attempts = 0;
    const refusing = await fixture({ refuse: () => (attempts += 1) === 1 ? draining() : new Error('the harness runtime refused to launch: spawn') });
    const preparedRefusing = await prepareDispatch(refusing.env, 'embedding-reconcile', 'proj_1');
    await dispatchPrepared(refusing.env, prepared(preparedRefusing), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'run_spawn' }, NOW);
    expect(await drainQueue(refusing.env, NOW + 1)).toBe(0);
    expect(refusing.run('run_spawn')?.status).toBe('failed');
    expect(minted(refusing)).toBe(2);
    expect(live(refusing)).toEqual([]);
  });

  it('retires the credential its own write displaced, not the one it read before it', async () => {
    // A drain that relaunched and re-queued the row between the sweep's read
    // and its write leaves the row naming a credential the sweep never saw.
    const f = await fixture({ refuse: () => draining() });
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    await dispatchPrepared(f.env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'run_moved' }, NOW);
    const stale = f.run('run_moved')!.dispatchedBy as string;

    // The row moves to a fresh credential; the caller still holds the old one.
    seedCredential(f.sqlite, { id: 'cred_fresh', memberId: 'mem_harness', machineId: 'harness' });
    f.sqlite.run(`UPDATE agent_runs SET dispatched_by = 'cred_fresh' WHERE id = 'run_moved'`);

    expect(await endQueuedRun(f.env, { projectId: 'proj_1' }, { id: 'run_moved' }, NOW + 5, { failed: QUEUE_EXPIRED_ERROR, errorCode: 'machine_did_not_start' })).toBe(true);
    // What the row named when the write landed is retired; the one the caller
    // read is left to whatever else still names it.
    expect(f.sqlite.query(`SELECT revoked_at AS r FROM member_credentials WHERE id = 'cred_fresh'`).get()).toEqual({ r: NOW + 5 });
    expect(f.sqlite.query(`SELECT revoked_at AS r FROM member_credentials WHERE id = ?`).get(stale)).toEqual({ r: null });
  });

  it('revokes the credential a run kept for a child that never claimed, when it gives up on the run', async () => {
    const f = await fixture({ refuse: () => draining() });
    const preparedOutcome = await prepareDispatch(f.env, 'embedding-reconcile', 'proj_1');
    await dispatchPrepared(f.env, prepared(preparedOutcome), { serverUrl: ORIGIN, actor: 'mem_1', runId: 'run_forgotten' }, NOW);
    const held = f.run('run_forgotten')!.dispatchedBy as string;
    expect(f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(held)).toEqual({ revoked_at: null });

    // Nothing launched it, so nothing is coming to retire what it holds.
    expect(await runStaleSweep(f.env, NOW + QUEUE_MAX_AGE_MS)).toBe(1);
    expect(f.run('run_forgotten')).toMatchObject({ status: 'failed', error: QUEUE_EXPIRED_ERROR });
    expect(f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(held))
      .toEqual({ revoked_at: NOW + QUEUE_MAX_AGE_MS });
  });

  it('prunes the revoked credentials its runs no longer name, and keeps the live ones', async () => {
    const f = await fixture();
    const day = 86_400_000;
    const old = NOW - 40 * day;
    for (const [id, revokedAt] of [['cred_old', old], ['cred_recent', NOW], ['cred_live', null]] as const) {
      seedCredential(f.sqlite, { id, memberId: 'mem_harness', machineId: 'harness' });
      f.sqlite.run(`UPDATE member_credentials SET revoked_at = ? WHERE id = ?`, [revokedAt, id]);
    }
    // A credential an unpruned run still names is held by the reference itself.
    seedCredential(f.sqlite, { id: 'cred_named', memberId: 'mem_harness', machineId: 'harness' });
    f.sqlite.run(`UPDATE member_credentials SET revoked_at = ? WHERE id = 'cred_named'`, [old]);
    f.sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, dispatched_by) VALUES ('proj_1', 'r_named', 'myco-agent', 'embedding-reconcile', 'running', ?, 'cred_named')`, [NOW]);

    await agentRunRetention(f.env, NOW);
    expect((f.sqlite.query(`SELECT id FROM member_credentials ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id))
      .toEqual(['cred_live', 'cred_named', 'cred_recent']);
  });
});
