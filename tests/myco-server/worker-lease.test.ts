import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { NEXT_TOKEN_KINDS } from '@myco-server-worker/db/schema-vNEXT-token-kinds.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { schemaSqlite } from './helpers/schema-image.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { queuedWaits } from '@myco-server-worker/db/runs/queue.js';
import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
/**
 * The claim queue and the lease a worker holds on what it took.
 *
 * The behaviour the issue's gate names: a killed worker's run returns to the
 * queue at lease expiry, is re-claimable after it, and is never double-claimed
 * before it.
 */
import { describe, expect, it } from 'bun:test';
import { memberPost, noOutboundFetch, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import {
  HARNESS_MEMBER_ID,
  WORKER_HEARTBEAT_MS,
  WORKER_LEASE_MS,
} from '@myco-server-worker/constants.js';
import {
  claimNextRun,
  endLeasedRun,
  expireLeases,
  renewLease,
} from '@myco-server-worker/core/harness.js';
import { chooseHarness, RUNTIME_SERVED_TASKS } from '@myco-server-worker/core/worker-selection.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { workerLiveness } from '@myco-server-worker/db/runs/status.js';
import { TASK_RUN_TIMEOUT_SECONDS } from '@myco-server-worker/core/task-catalogue.js';
import { RUN_OVERRUN_MARGIN_MS } from '@myco-server-worker/core/run-deadline.js';

const NOW = 1_800_000_000_000;
const SCOPE = { projectId: 'proj_1' };
const OFFERED = [offeredHarness('claude-code')];

/** A Deployment holding one queued run of a worker-served task. */
const WRAP_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));

function fixture(task = 'title-summary', sqlite?: ReturnType<typeof schemaSqlite>) {
  const e = sqliteEnv({ workerLogin: true, sqlite });
  turnOnGatedCapabilities(e.sqlite);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  const queue = (id: string, at: number, over: Record<string, unknown> = {}) => {
    e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction, dispatched_by)
       VALUES ('proj_1', ?, 'myco-agent', ?, 'queued', ?, 'worker', ?, ?, 'do the thing', ?)`,
      [id, task, at, JSON.stringify({ serverUrl: 'https://s', actor: 'deployment', timeoutSeconds: 300, params: { session_id: 'session', mode: 'claim' } }), JSON.stringify({ timeoutSeconds: 300 }), (over.dispatchedBy as string | null) ?? null],
    );
  };
  // A worker's lease names its own credential, which the schema holds to a real
  // one: the pipeline has authenticated it before any claim reaches the core.
  const worker = async (memberId: string) => {
    e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'a worker', ?, 'admin')`, [memberId, NOW]);
    return (await runnerCredential(e.db, memberId, NOW)).tokenId;
  };
  const row = (id: string) => e.sqlite.query(`SELECT status, leased_runner_credential_id AS leasedBy, lease_expires_at AS leaseExpiresAt, dispatched_by AS dispatchedBy, harness, started_at AS startedAt FROM agent_runs WHERE id = ?`).get(id) as Record<string, unknown>;
  const live = (tokenId: string) => e.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(tokenId) as { revoked_at: number | null } | null;
  return { e, queue, row, live, worker };
}

describe('the claim queue', () => {
  it('takes the oldest run a worker can serve, naming its credential in the same write', async () => {
    const f = fixture();
    f.queue('run_new', NOW + 10);
    f.queue('run_old', NOW);
    const claimed = await claimNextRun(f.e.serverEnv, { principal: runnerWorker(await f.worker('mem_w'), 'm1'), harnesses: OFFERED, now: NOW + 100 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    // The oldest waits longest, so it goes first.
    expect(claimed.run.id).toBe('run_old');
    const taken = f.row('run_old');
    expect({ status: taken.status, harness: taken.harness, startedAt: taken.startedAt }).toEqual({ status: 'running', harness: 'claude-code', startedAt: NOW + 100 });
    // The row names the credential the claim answered, so the MCP surface
    // resolves the run the moment the worker has its token.
    expect(taken.dispatchedBy).not.toBeNull();
    expect(taken.leasedBy).not.toBeNull();
    expect(taken.leaseExpiresAt).toBe(NOW + 100 + WORKER_LEASE_MS);
    // The run's own budget travels with it, so a worker bounds the harness.
    expect(claimed.run.timeoutSeconds).toBeGreaterThan(0);
  });

  it('answers exactly one of two workers claiming at once', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    const [ta, tb] = [await f.worker('mem_a'), await f.worker('mem_b')];
    const [a, b] = await Promise.all([
      claimNextRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW + 1 }),
      claimNextRun(f.e.serverEnv, { principal: runnerWorker(tb, 'm2'), harnesses: OFFERED, now: NOW + 1 }),
    ]);
    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
    const loser = a.claimed ? b : a;
    expect(loser).toEqual({ claimed: false, reason: 'no_work' });
    expect(f.e.sqlite.query(`SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running'`).get()).toEqual({ n: 1 });
  });

  it('holds a third titling across Projects at the default task cap until a running titling finishes', async () => {
    const f = fixture();
    try {
      f.e.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('proj_3','three',?)", [NOW]);
      for (const n of [1, 2, 3]) {
        f.queue('run_' + n, NOW + n);
        f.e.sqlite.run('UPDATE agent_runs SET project_id=? WHERE id=?', ['proj_' + n, 'run_' + n]);
      }
      const tokens = await Promise.all(['mem_a','mem_b','mem_c'].map(f.worker));
      const claim = (n: number, at: number) => claimNextRun(f.e.serverEnv, { principal: runnerWorker(tokens[n]!, 'm' + n), harnesses: OFFERED, now: at });
      expect(await claim(0, NOW + 4)).toMatchObject({ claimed: true, run: { projectId: 'proj_1' } });
      expect(await claim(1, NOW + 5)).toMatchObject({ claimed: true, run: { projectId: 'proj_2' } });
      expect(await claim(2, NOW + 6)).toEqual({ claimed: false, reason: 'at_limit' });
      expect((await queuedWaits(f.e.db, { projectId: 'proj_3' }, ['run_3'])).get('run_3')?.reason).toBe('task_concurrent_runs');
      f.e.sqlite.run("UPDATE agent_runs SET status='completed',completed_at=? WHERE id='run_1'", [NOW + 7]);
      expect(await claim(2, NOW + 8)).toMatchObject({ claimed: true, run: { projectId: 'proj_3' } });
      expect(f.e.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status='running'").get()).toEqual({ n: 2 });
    } finally { f.e.sqlite.close(); }
  });

  it('holds a claim at the limits the Deployment set, and records the limit on the task head', async () => {
    const f = fixture();
    f.e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('agent.limits.concurrent_runs', '1', ?, 'test')`, [NOW]);
    f.queue('run_1', NOW);
    f.queue('run_2', NOW + 1);
    const [ta, tb] = [await f.worker('mem_a'), await f.worker('mem_b')];

    // One run at a time: the first worker takes one, the second is held by the
    // limit rather than taking the other, and the limit is on the row an
    // operator reads.
    const first = await claimNextRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW + 2 });
    expect(first.claimed).toBe(true);
    expect(await claimNextRun(f.e.serverEnv, { principal: runnerWorker(tb, 'm2'), harnesses: OFFERED, now: NOW + 3 }))
      .toEqual({ claimed: false, reason: 'at_limit' });
    expect(f.row('run_2')).toMatchObject({ status: 'queued' });
    expect((await queuedWaits(f.e.db, { projectId: 'proj_1' }, ['run_2'])).get('run_2')?.reason).toBe('concurrent_runs');
    expect(f.e.sqlite.query(`SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running'`).get()).toEqual({ n: 1 });
    // Only an admitted claim mints a harness credential.
    expect(f.e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials WHERE member_id = ?`).get(HARNESS_MEMBER_ID)).toEqual({ n: 1 });
    expect(f.e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials WHERE revoked_at IS NULL AND member_id = ?`).get(HARNESS_MEMBER_ID)).toEqual({ n: 1 });

    // The first ending frees the place, and the second run is taken.
    f.e.sqlite.run(`UPDATE agent_runs SET status = 'completed', completed_at = ? WHERE id = 'run_1'`, [NOW + 4]);
    expect((await claimNextRun(f.e.serverEnv, { principal: runnerWorker(tb, 'm2'), harnesses: OFFERED, now: NOW + 5 })).claimed).toBe(true);
  });

  it('leaves a queued run that still names a launch credential to the launch that holds it', async () => {
    const f = fixture();
    f.queue('run_held', NOW);
    const launch = await issueMemberToken(f.e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, NOW);
    f.e.sqlite.run(`UPDATE agent_runs SET dispatched_by = ? WHERE id = 'run_held'`, [launch.tokenId]);
    // A row the queue took back from a launch is that launch's to reclaim; a
    // worker taking it would run the same work twice.
    expect(await claimNextRun(f.e.serverEnv, { principal: runnerWorker(await f.worker('mem_w'), 'm1'), harnesses: OFFERED, now: NOW + 1 })).toEqual({ claimed: false, reason: 'no_work' });
  });

  it('leaves the embedding task the in-process runtime serves out of the queue a worker reads', async () => {
    // Named here rather than read from the constant: a list that loops over
    // itself passes on an empty one.
    expect([...RUNTIME_SERVED_TASKS].sort()).toEqual(['embedding-reconcile']);
    for (const task of ['embedding-reconcile']) {
      const f = fixture(task);
      f.queue(`run_${task}`, NOW);
      expect({ task, outcome: await claimNextRun(f.e.serverEnv, { principal: runnerWorker(await f.worker('mem_w'), 'm1'), harnesses: OFFERED, now: NOW + 1 }) })
        .toEqual({ task, outcome: { claimed: false, reason: 'no_work' } });
    }
  });

  it('answers no harness, and mints nothing, when the worker offers none the Deployment wants', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    const token = await f.worker('mem_w');
    const before = (f.e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get() as { n: number }).n;
    expect(await claimNextRun(f.e.serverEnv, { principal: runnerWorker(token, 'm1'), harnesses: [{ id: 'claude-code', authenticated: false }], now: NOW + 1 }))
      .toEqual({ claimed: false, reason: 'no_harness' });
    // No harness match is decided before anything is minted, so this one mints nothing at all.
    expect(f.e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get()).toEqual({ n: before });
    expect(f.row('run_1').status).toBe('queued');
  });

  it('mints nothing on an idle poll', async () => {
    const f = fixture();
    const token = await f.worker('mem_w');
    const before = (f.e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get() as { n: number }).n;
    expect(await claimNextRun(f.e.serverEnv, { principal: runnerWorker(token, 'm1'), harnesses: OFFERED, now: NOW })).toEqual({ claimed: false, reason: 'no_work' });
    expect(f.e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get()).toEqual({ n: before });
  });
});

describe('the prompt a claim hands a worker', () => {
  it('is built again at the claim, so a run reads the vault as it stands when it runs', async () => {
    const f = fixture('title-summary');
    f.e.sqlite.run(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'vault_evolution', 1, ?, 'test')`, [NOW]);
    f.queue('run_1', NOW);
    // The dispatch left a prompt on the row; the claim replaces it with one
    // built now, and files the hash the server recorded for it.
    f.e.sqlite.run(`UPDATE agent_runs SET instruction = 'a prompt from the dispatch' WHERE id = 'run_1'`);
    const claimed = await claimNextRun(f.e.serverEnv, { principal: runnerWorker(await f.worker('mem_w'), 'm1'), harnesses: OFFERED, now: NOW + 1 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    expect(claimed.run.instruction).not.toBe('a prompt from the dispatch');
    const row = f.e.sqlite.query(`SELECT instruction, run_context AS runContext FROM agent_runs WHERE id = 'run_1'`).get() as { instruction: string; runContext: string };
    expect(claimed.run.instruction).not.toBeNull();
    expect(row.instruction).toBe(claimed.run.instruction!);
    expect(JSON.parse(row.runContext).input_hash).toEqual(expect.any(String));
  });
});

describe('which harness a claim chooses', () => {
  it('takes the preferred one, then the fallback order, and only what the worker has logged in', () => {
    const offered = [{ id: 'codex', authenticated: true }, { id: 'opencode', authenticated: true }, { id: 'claude-code', authenticated: false }];
    expect(chooseHarness('claude-code', ['codex', 'opencode'], null, offered)).toBe('codex');
    expect(chooseHarness('claude-code', ['opencode'], null, offered)).toBe('opencode');
    // A Deployment that names nothing takes what the worker has, so a machine
    // with a logged-in harness runs work the moment it attaches.
    expect(chooseHarness(null, [], null, offered)).toBe('codex');
    // A Deployment that names only harnesses this worker lacks takes none.
    expect(chooseHarness('claude-code', [], null, offered)).toBeNull();
    // A per-task override is tried ahead of the Deployment's preference.
    expect(chooseHarness('codex', ['codex'], 'opencode', offered)).toBe('opencode');
  });
});

describe('the lease', () => {
  it('returns a run to the queue at expiry and not before, and never lets it be taken twice', async () => {
    const sqlite = schemaSqlite({ through: NEXT_TOKEN_KINDS - 1 });
    sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('proj_1','one',0),('proj_2','two',0)");
    const f = fixture('title-summary', sqlite);
    f.queue('run_1', NOW);
    const [ta, tb] = [await f.worker('mem_a'), await f.worker('mem_b')];
    // Claim on the prior store before the new server's schema fence takes effect.
    const claimed = await claimNextRun({ ...f.e.serverEnv, db: f.e.db }, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    const credential = f.row('run_1').dispatchedBy as string;
    const bare = MYCO_TOKENS.run.digestInput(claimed.run.runToken);
    await applySchemaSteps(f.e.db);
    const server = createServer({ now: () => NOW + 1, sourceOf: () => 'loopback', fetchImpl: noOutboundFetch });
    expect((await server.handleRequest(memberPost(bare, {}, '/mcp'), f.e.serverEnv)).status).toBe(401);

    // Before expiry the run is held: the sweep leaves it and a second worker gets nothing.
    expect(await expireLeases(f.e.serverEnv, NOW + WORKER_LEASE_MS - 1)).toBe(0);
    expect(f.row('run_1').status).toBe('running');
    expect(await claimNextRun(f.e.serverEnv, { principal: runnerWorker(tb, 'm2'), harnesses: OFFERED, now: NOW + WORKER_LEASE_MS - 1 }))
      .toEqual({ claimed: false, reason: 'no_work' });

    // At expiry it returns to the queue, its credential retired with it.
    expect(await expireLeases(f.e.serverEnv, NOW + WORKER_LEASE_MS)).toBe(1);
    expect(f.row('run_1')).toMatchObject({ status: 'queued', leasedBy: null, leaseExpiresAt: null, dispatchedBy: null });
    expect(f.live(credential)?.revoked_at).not.toBeNull();
    // It says it waits for a worker again, rather than naming no holder, which reads as a limit (#1481).
    expect(f.e.sqlite.query(`SELECT held_by AS heldBy FROM agent_runs WHERE id = 'run_1'`).get()).toEqual({ heldBy: 'worker' });

    // And another worker takes it.
    const again = await claimNextRun(f.e.serverEnv, { principal: runnerWorker(tb, 'm2'), harnesses: OFFERED, now: NOW + WORKER_LEASE_MS + 1 });
    expect(again.claimed && again.run.runToken).toMatch(MYCO_TOKENS.run.pattern);
    expect(f.row('run_1').leasedBy).toBe(tb);
  });

  it('tells a worker whose lease was swept that it no longer holds the run', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    const ta = await f.worker('mem_a');
    await claimNextRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW });
    expect(await renewLease(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), now: NOW + 1 }, { projectId: 'proj_1', runId: 'run_1', attemptId: f.row('run_1').dispatchedBy as string }))
      .toEqual({ held: true, expiresAt: NOW + 1 + WORKER_LEASE_MS });
    await expireLeases(f.e.serverEnv, NOW + 1 + WORKER_LEASE_MS);
    expect(await renewLease(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), now: NOW + 1 + WORKER_LEASE_MS }, { projectId: 'proj_1', runId: 'run_1' }))
      .toMatchObject({ held: false });
  });

  it('ends a run only for the worker that leases it, and retires the run\'s credential with it', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    const ta = await f.worker('mem_a');
    const other = await f.worker('mem_other');
    await claimNextRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW });
    const credential = f.row('run_1').dispatchedBy as string;
    expect(await endLeasedRun(f.e.serverEnv, { principal: runnerWorker(other, 'm1'), now: NOW + 5 }, { projectId: 'proj_1', runId: 'run_1', attemptId: f.row('run_1').dispatchedBy as string, status: 'completed' }))
      .toEqual({ ended: false, reason: 'the lease is no longer held' });
    expect(f.row('run_1').status).toBe('running');
    // The lease is what admits the write; the task's own close rule decides what
    // the row records, and this run left none of the evidence a titling run owes.
    expect(await endLeasedRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), now: NOW + 5 }, { projectId: 'proj_1', runId: 'run_1', attemptId: f.row('run_1').dispatchedBy as string, status: 'completed' }))
      .toEqual({ ended: true, status: 'failed' });
    expect((await getRun(f.e.db, SCOPE, 'run_1'))?.status).toBe('failed');
    expect(f.live(credential)?.revoked_at).not.toBeNull();
    // A second ending finds the run already over.
    expect(await endLeasedRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), now: NOW + 6 }, { projectId: 'proj_1', runId: 'run_1', attemptId: f.row('run_1').dispatchedBy as string, status: 'failed' }))
      .toMatchObject({ ended: false });
  });

  it('heals a restored lease whose worker is long gone', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    await claimNextRun(f.e.serverEnv, { principal: runnerWorker(await f.worker('mem_a'), 'm1'), harnesses: OFFERED, now: NOW });
    // A backup carries both lease columns, so a restore can land a lease no
    // worker holds. The next sweep returns the run rather than stranding it.
    expect(await expireLeases(f.e.serverEnv, NOW + WORKER_LEASE_MS * 10)).toBe(1);
    expect(f.row('run_1').status).toBe('queued');
  });

  it('holds the relation between the heartbeat, the lease and the shortest task budget', () => {
    // The numbers are tunable; the relation is not. A lease survives three
    // missed renewals, and expires before a run's own budget can, so the two
    // never answer the same question.
    // Two missed renewals survive; the third is the expiry.
    expect(WORKER_HEARTBEAT_MS * 3).toBeLessThanOrEqual(WORKER_LEASE_MS);
    const shortest = Math.min(...Object.values(TASK_RUN_TIMEOUT_SECONDS)) * 1000;
    expect(WORKER_LEASE_MS).toBeLessThan(shortest + RUN_OVERRUN_MARGIN_MS);
  });
});

describe('what an operator reads', () => {
  it('counts the workers driving a run and the runs still waiting, and stops counting a worker that finished', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    f.queue('run_2', NOW + 1);
    const ta = await f.worker('mem_a');
    expect(await workerLiveness(f.e.db, NOW)).toEqual({ workersBusy: 0, runsQueued: 2 });
    await claimNextRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW });
    expect(await workerLiveness(f.e.db, NOW + 1)).toEqual({ workersBusy: 1, runsQueued: 1 });
    // A lease nobody renews stops counting.
    expect(await workerLiveness(f.e.db, NOW + WORKER_LEASE_MS + 1)).toEqual({ workersBusy: 0, runsQueued: 1 });
  });

  it('stops counting a worker the moment its run ends, rather than until the lease would have lapsed', async () => {
    const f = fixture();
    f.queue('run_1', NOW);
    const ta = await f.worker('mem_a');
    await claimNextRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), harnesses: OFFERED, now: NOW });
    expect(await workerLiveness(f.e.db, NOW + 1)).toEqual({ workersBusy: 1, runsQueued: 0 });
    expect(await endLeasedRun(f.e.serverEnv, { principal: runnerWorker(ta, 'm1'), now: NOW + 2 }, { projectId: 'proj_1', runId: 'run_1', attemptId: f.row('run_1').dispatchedBy as string, status: 'completed' }))
      .toMatchObject({ ended: true });
    expect(await workerLiveness(f.e.db, NOW + 3)).toEqual({ workersBusy: 0, runsQueued: 0 });
    // The lease is over; the row still names the worker that ran it.
    expect(f.row('run_1')).toMatchObject({ leasedBy: ta, leaseExpiresAt: null });
  });
});
