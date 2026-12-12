/**
 * Stable machine and runner facts: a machine's revision and contact survive credential rotation and catch-up, harness
 * reports keep their trust state under concurrency, the active fleet pages without tombstones, and a legacy contact is
 * stored in an export before its row goes.
 */
import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { activateRunnerSuccessor, type RunnerAuth } from '@myco-server-worker/auth/runners.js';
import { CONTACT_THROTTLE_MS, HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { recordProvisionedHarnessReport, HarnessReportContended } from '@myco-server-worker/core/harness-health.js';
import { readRemovedRunners, readWorkerFleet } from '@myco-server-worker/core/worker-contacts.js';
import { catchUpProjections, projectionReadiness, resetProjectionCatchup } from '@myco-server-worker/db/projections/catchup.js';
import { commitHarnessReport, machineHarnessState } from '@myco-server-worker/db/runners/harness-health.js';
import { hasQueuedRun, unclaimedQueued } from '@myco-server-worker/db/runs/queue.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_S1C } from '@myco-server-worker/db/schema-vNEXT-s1c.js';
import { listMachines } from '@myco-server-worker/read/machines.js';
import { pruneTerminalRuns } from '@myco-server-worker/db/runs/retention.js';
import { fleetTotals, pageRunners, parseFleetPage } from '@myco-server-worker/core/fleet-page.js';
import type { RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import { sqliteEnv } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;
const OFFER = [{ id: 'codex', authenticated: true }];
const OTHER = [{ id: 'claude-code', authenticated: true }];

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  await ensureMember(e.db, HARNESS_MEMBER_ID, NOW, 'member', 'harness runtime');
  const admin = async (id: string, machineId: string) => {
    await ensureMember(e.db, id, NOW, 'admin', id);
    return issueMemberToken(e.db, { memberId: id, machineId }, NOW);
  };
  const head = (machine: string) => e.sqlite.query('SELECT * FROM machine_head WHERE machine_id = ?').get(machine) as Record<string, unknown> | null;
  const drain = async () => {
    const outcome = await catchUpProjections(e.db, { budget: { calls: 2_000, wallMs: 60_000 } });
    expect(outcome.more).toBe(false);
  };
  return { e, admin, head, drain };
}

describe('runner heads and deleted runs', () => {
  async function fleetRig() {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    r.e.sqlite.run(`INSERT INTO runners (id, name, created_at) VALUES ('rn_a', 'a', ?), ('rn_b', 'b', ?)`, [NOW, NOW]);
    for (const runner of ['rn_a', 'rn_b']) r.e.sqlite.run(`INSERT INTO runner_credentials (id, runner_id, token_hash, epoch, issued_at, expires_at, lineage_root) VALUES (?, ?, ?, 1, 1, ?, ?)`, [`rc_${runner}`, runner, `hash_${runner}`, NOW + 1_000_000, `rc_${runner}`]);
    const finish = (run: string, runner: string, status: 'completed' | 'failed', at: number) => {
      r.e.sqlite.run(`INSERT INTO member_credentials (id, member_id, token_hash, issued_at, expires_at, lineage_root, lineage_started_at) VALUES (?, ?, ?, 1, ?, ?, 1)`, [`at_${run}`, HARNESS_MEMBER_ID, `hash_${run}`, NOW + 1_000_000, `at_${run}`]);
      r.e.sqlite.run(`INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, started_at, leased_runner_id, leased_runner_credential_id, dispatched_by) VALUES (?, 'proj_1', 'myco-agent', 'title-summary', 'running', ?, ?, ?, ?, ?)`, [run, at, at, runner, `rc_${runner}`, `at_${run}`]);
      r.e.sqlite.run(`INSERT INTO agent_run_attempts (project_id, run_id, attempt_id, leased_by, claimed_at, owner_kind, runner_id) VALUES ('proj_1', ?, ?, ?, ?, 'runner', ?)`, [run, `at_${run}`, `rc_${runner}`, at, runner]);
      r.e.sqlite.run(`UPDATE agent_runs SET status = ?, completed_at = ? WHERE id = ?`, [status, at + 1, run]);
    };
    const runnerHead = (id: string) => r.e.sqlite.query('SELECT last_attempted, last_completed, last_failed FROM runner_head WHERE runner_id = ?').get(id) as Record<string, string | null>;
    const runId = (value: string | null) => value === null ? null : (JSON.parse(value) as { runId: string }).runId;
    return { ...r, finish, runnerHead, runId };
  }

  it('stops naming a run retention deleted, leaving every other runner and link alone', async () => {
    const r = await fleetRig();
    r.finish('run_old', 'rn_a', 'completed', NOW - 100);
    r.finish('run_fail', 'rn_a', 'failed', NOW + 50_000);
    r.finish('run_b', 'rn_b', 'completed', NOW - 90);
    expect(await pruneTerminalRuns(r.e.db, NOW, 10, undefined, NOW)).toBe(2);
    const a = r.runnerHead('rn_a');
    expect({ attempted: r.runId(a.last_attempted), completed: a.last_completed, failed: r.runId(a.last_failed) }).toEqual({ attempted: 'run_fail', completed: null, failed: 'run_fail' });
    expect(r.runnerHead('rn_b')).toEqual({ last_attempted: null, last_completed: null, last_failed: null });
    const details = (await readWorkerFleet(r.e.db, NOW)).find(row => row.credentialId === 'rn_a')!.runnerDetails!;
    expect(details).toMatchObject({ lastCompleted: null, lastFailed: { runId: 'run_fail' } });
  });

  it('keeps a link when an older run of the same runner goes', async () => {
    const r = await fleetRig();
    r.finish('run_old', 'rn_a', 'completed', NOW - 100);
    r.finish('run_new', 'rn_a', 'completed', NOW + 100);
    expect(await pruneTerminalRuns(r.e.db, NOW, 10, undefined, NOW)).toBe(1);
    expect(r.runId(r.runnerHead('rn_a').last_completed)).toBe('run_new');
  });
});

describe('the removed-runner view', () => {
  it('pages runners removed in the same millisecond without repeating or skipping any', async () => {
    const r = await rig();
    for (const id of ['rn_a', 'rn_b', 'rn_c', 'rn_d', 'rn_e']) r.e.sqlite.run(`INSERT INTO runners (id, name, state, created_at, removed_at) VALUES (?, ?, 'removed', 1, ?)`, [id, id, id === 'rn_e' ? NOW - 1 : NOW]);
    const seen: string[] = [];
    let after: { removedAt: number; id: string } | null = null;
    do {
      const page: Awaited<ReturnType<typeof readRemovedRunners>> = await readRemovedRunners(r.e.db, NOW, 2, after);
      seen.push(...page.runners.map(runner => runner.id));
      after = page.cursor;
    } while (after !== null);
    expect(seen).toEqual(['rn_a', 'rn_b', 'rn_c', 'rn_d', 'rn_e']);
  });
});

describe('harness reports under concurrency', () => {
  const trust = { id: 'codex', provisioned: true as const, state: 'trust_required' as const, action: 'Approve Codex.', hookRepairAt: 1 };
  const ready = { id: 'codex', provisioned: true as const, state: 'ready' as const };

  it('refuses a stale revision and leaves the winning trust state intact', async () => {
    const r = await rig();
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [trust] }, NOW);
    const stale = await machineHarnessState(r.e.db, 'machine_1');
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [{ ...trust, hookRepairAt: 2 }] }, NOW + 10);
    const committed = await commitHarnessReport(r.e.db, 'machine_1', stale.revision, [{ harness: 'codex', state: 'ready', action: null, ranAt: null, hookRepairAt: null, toolsDeployment: null, activityScope: null, sinceAt: NOW + 20, trustEpoch: 0, capabilityHash: 'x' }], NOW + 20);
    expect(committed).toBe(false);
    expect(r.e.sqlite.query('SELECT state, since_at, trust_epoch, hook_repair_at FROM machine_harness_reports').all())
      .toEqual([{ state: 'trust_required', since_at: NOW + 10, trust_epoch: 2, hook_repair_at: 2 }]);
  });

  it('re-derives from the winner when a concurrent report lands between its read and its commit', async () => {
    const r = await rig();
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [trust] }, NOW);
    const batch = r.e.db.batch.bind(r.e.db);
    let writes = 0;
    r.e.db.batch = async (statements) => {
      // The report's own read and its capture read are the first two batches; the third is its commit.
      if (++writes === 3) await recordProvisionedHarnessReport({ ...r.e.db, batch }, 'machine_1', { harnesses: [{ ...trust, hookRepairAt: 9 }] }, NOW + 5);
      return batch(statements);
    };
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [ready] }, NOW + 10);
    // Capture never confirmed the newest trust request, so the ready report cannot clear it, and it keeps the winner's instant.
    expect(r.e.sqlite.query('SELECT state, since_at, hook_repair_at FROM machine_harness_reports').all())
      .toEqual([{ state: 'trust_required', since_at: NOW + 5, hook_repair_at: 9 }]);
  });

  it('gives up without writing after repeated losses', async () => {
    const r = await rig();
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [ready] }, NOW);
    const batch = r.e.db.batch.bind(r.e.db);
    let bump = 100;
    r.e.db.batch = async (statements) => {
      r.e.sqlite.run('UPDATE machine_head SET harness_revision = ? WHERE machine_id = ?', [bump++, 'machine_1']);
      return batch(statements);
    };
    await expect(recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [trust] }, NOW + 1)).rejects.toBeInstanceOf(HarnessReportContended);
    expect(r.e.sqlite.query('SELECT state FROM machine_harness_reports').all()).toEqual([{ state: 'ready' }]);
  });

  it('removes a harness the next report no longer names and leaves an unchanged one untouched', async () => {
    const r = await rig();
    const other = { ...ready, id: 'cursor' };
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [ready, other] }, NOW);
    await recordProvisionedHarnessReport(r.e.db, 'machine_1', { harnesses: [ready] }, NOW + 1);
    expect(r.e.sqlite.query('SELECT harness, reported_at FROM machine_harness_reports').all()).toEqual([{ harness: 'codex', reported_at: NOW }]);
  });
});

describe('the schema step', () => {
  it('splits a stored report into per-harness rows and drops what it cannot read, keeping other machines', () => {
    const db = new Database(':memory:');
    for (const step of SCHEMA_STEPS.filter(step => step.version < NEXT_S1C)) db.exec(step.statements.join(';\n'));
    db.run(`INSERT INTO machine_harness_reports (machine_id, harnesses, reported_at) VALUES
      ('good', '[{"id":"codex","provisioned":true,"state":"trust_required","action":"Do it.","sinceAt":5,"hookRepairAt":3},{"id":"cursor","provisioned":true,"state":"ready","sinceAt":6,"ranAt":7}]', 9),
      ('broken', 'not json', 9), ('partial', '[{"id":"codex","state":"ready"}]', 9)`);
    db.exec(SCHEMA_STEPS.find(step => step.version === NEXT_S1C)!.statements.join(';\n'));
    expect(db.query('SELECT machine_id, harness, position, state, action, since_at, trust_epoch, ran_at, hook_repair_at FROM machine_harness_reports ORDER BY machine_id, position').all()).toEqual([
      { machine_id: 'good', harness: 'codex', position: 0, state: 'trust_required', action: 'Do it.', since_at: 5, trust_epoch: 1, ran_at: null, hook_repair_at: 3 },
      { machine_id: 'good', harness: 'cursor', position: 1, state: 'ready', action: null, since_at: 6, trust_epoch: 0, ran_at: 7, hook_repair_at: null },
    ]);
    db.close();
  });
});

describe('credential activation', () => {
  const auth = (over: Partial<RunnerAuth> & { predecessorId: string }): RunnerAuth & { predecessorId: string } => ({
    runnerId: 'rn_a', credentialId: 'rc_s1', epoch: 1, state: 'enabled', name: 'a', issuedAt: NOW, expiresAt: NOW + 1_000_000, firstUsedAt: null, ...over,
  });

  async function runnerRig() {
    const r = await rig();
    r.e.sqlite.run(`INSERT INTO runners (id, name, created_at) VALUES ('rn_a', 'a', ?)`, [NOW]);
    const credential = (id: string, predecessor: string | null, hash: string) => r.e.sqlite.run(
      `INSERT INTO runner_credentials (id, runner_id, token_hash, epoch, issued_at, expires_at, predecessor_id, lineage_root) VALUES (?, 'rn_a', ?, 1, ?, ?, ?, 'rc_p')`, [id, hash, NOW, NOW + 1_000_000, predecessor]);
    credential('rc_p', null, 'p');
    credential('rc_s1', 'rc_p', 's1');
    return r;
  }
  const row = (r: Awaited<ReturnType<typeof runnerRig>>, id: string) => r.e.sqlite.query('SELECT revoked_at, first_used_at FROM runner_credentials WHERE id = ?').get(id);

  it('leaves the predecessor and the replaced successor alone when another refresh already revoked that successor', async () => {
    const r = await runnerRig();
    r.e.sqlite.run('UPDATE runner_credentials SET revoked_at = ? WHERE id = ?', [NOW + 1, 'rc_s1']);
    await activateRunnerSuccessor(r.e.db, auth({ predecessorId: 'rc_p' }), NOW + 2);
    expect(row(r, 'rc_p')).toEqual({ revoked_at: null, first_used_at: null });
    expect(row(r, 'rc_s1')).toEqual({ revoked_at: NOW + 1, first_used_at: null });
  });

  it('stamps a live successor and revokes its predecessor', async () => {
    const r = await runnerRig();
    await activateRunnerSuccessor(r.e.db, auth({ predecessorId: 'rc_p' }), NOW + 2);
    expect(row(r, 'rc_p')).toEqual({ revoked_at: NOW + 2, first_used_at: null });
    expect(row(r, 'rc_s1')).toEqual({ revoked_at: null, first_used_at: NOW + 2 });
  });
});

describe('the fleet page', () => {
  const runner = (name: string, id: string, over: Partial<RunnerFleetRecord> = {}): RunnerFleetRecord => ({
    id, name, state: 'enabled', connected: true, busy: null, readiness: { state: 'ready', code: 'ready', reason: '', observedAt: NOW }, ...over,
  } as RunnerFleetRecord);

  it('pages active runners by name across a stable cursor and totals the whole fleet', () => {
    const fleet = [runner('c', 'rn_3'), runner('a', 'rn_1', { state: 'paused', connected: false }), runner('b', 'rn_2', { busy: { runId: 'r' } as RunnerFleetRecord['busy'] })];
    const first = pageRunners(fleet, 2, null);
    expect(first.rows.map(row => row.id)).toEqual(['rn_1', 'rn_2']);
    expect(first.cursor).not.toBeNull();
    const parsed = parseFleetPage(new URL(`https://s/?cursor=${encodeURIComponent(first.cursor!)}`));
    if (typeof parsed === 'string') throw new Error(parsed);
    const next = pageRunners(fleet, 2, parsed.cursor);
    expect(next).toMatchObject({ rows: [{ id: 'rn_3' }], cursor: null });
    expect(fleetTotals(fleet)).toEqual({ active: 3, enabled: 2, paused: 1, connected: 2, busy: 1, ready: 2 });
    expect(parseFleetPage(new URL('https://s/?cursor=%25%25'))).toBe('invalid_cursor');
    expect(parseFleetPage(new URL('https://s/?limit=2.5'))).toBe('invalid_limit');
  });

  it('names the oldest queued run by when it was queued, not by its id', async () => {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    const queue = (id: string, at: number) => r.e.sqlite.run(`INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at) VALUES (?, 'proj_1', 'myco-agent', 'title-summary', 'queued', ?)`, [id, at]);
    queue('run_a', NOW + 5);
    queue('run_z', NOW);
    expect(r.e.sqlite.query('SELECT oldest_run_id, oldest_queued_at FROM task_runtime').all()).toEqual([{ oldest_run_id: 'run_z', oldest_queued_at: NOW }]);
  });
});

describe('queue presence while the queues build', () => {
  it('reports queued work from the source table, never as no work', async () => {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    r.e.sqlite.run(`INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at) VALUES ('run_a', 'proj_1', 'myco-agent', 'title-summary', 'queued', ?)`, [NOW]);
    await resetProjectionCatchup(r.e.db);
    expect(await unclaimedQueued(r.e.db)).toBe(true);
    expect(await hasQueuedRun(r.e.db, 'other')).toBe(true);
    expect(await hasQueuedRun(r.e.db, 'budget')).toBe(false);
    r.e.sqlite.run(`DELETE FROM agent_runs WHERE id = 'run_a'`);
    expect(await unclaimedQueued(r.e.db)).toBe(false);
    expect(await hasQueuedRun(r.e.db)).toBe(false);
  });
});
