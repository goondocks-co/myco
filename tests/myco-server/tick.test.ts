/**
 * The tick: what one wake does, and that a second wake on the same clock does
 * nothing more. The jobs it runs converge on a state; these hold each job's
 * bound in place — what it never touches — as much as what it removes.
 */
import { describe, expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import {
  DEFAULT_DISPATCH_TIMEOUT_SECONDS,
  RUN_OVERRUN_MARGIN_MS,
} from '@myco-server-worker/core/run-deadline.js';
import {
  RUN_RETENTION_DAYS_DEFAULT,
} from '@myco-server-worker/core/jobs-run.js';
import { STALE_RUN_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { SERVER_JOBS, SESSION_PACK_JOB, TELEMETRY_JOB } from '@myco-server-worker/core/jobs.js';
import { HOUSEKEEPING_REST_MS, POWER_THRESHOLDS, runTick, tickPacer, WAKE_INTERVALS } from '@myco-server-worker/core/tick.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { JOB_FAILING_MS } from '@myco-server-worker/core/signals/declared/server.js';
import { seedCredential } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';

const NOW = 4_000_000_000_000;
const DAY = 86_400_000;
const conditionalJobs = new Set<string>([SESSION_PACK_JOB, TELEMETRY_JOB]);
const AGENT = 'myco-agent';

function fixture() {
  const e = sqliteEnv();
  e.sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, NOW);
  const env: ServerEnv = e.serverEnv;
  const seedRun = (over: { id: string; status?: string; startedAt?: number | null; completedAt?: number | null; resumable?: number; runContext?: string | null; dispatchedBy?: string | null; project?: string }) => {
    e.sqlite.query(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, resumable, run_context, dispatched_by)
      VALUES (?, ?, ?, 'digest', ?, ?, ?, ?, ?, ?)`)
      .run(over.project ?? 'proj_1', over.id, AGENT, over.status ?? 'completed', over.startedAt === undefined ? NOW - 2 * DAY : over.startedAt, over.completedAt === undefined ? NOW - DAY : over.completedAt, over.resumable ?? 0, over.runContext ?? null, over.dispatchedBy ?? null);
  };
  const seedChild = (runId: string) => {
    e.sqlite.query(`INSERT INTO agent_turns (project_id, run_id, agent_id, turn_number, tool_name) VALUES ('proj_1', ?, ?, 0, 'read')`).run(runId, AGENT);
    e.sqlite.query(`INSERT INTO agent_reports (project_id, run_id, agent_id, action, summary, created_at) VALUES ('proj_1', ?, ?, 'noted', 'x', ?)`).run(runId, AGENT, NOW);
  };
  const seedToken = seedCredential(e.sqlite, { id: 'mt_seed' });
  const seedSession = (id: string, lastReceivedAt: number) => {
    e.sqlite.query(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent) VALUES ('proj_1', ?, 'machine_1', ?, ?, ?, 'claude-code')`).run(id, seedToken, lastReceivedAt, lastReceivedAt);
  };
  const runRow = (id: string) => e.sqlite.query(`SELECT status, error, completed_at AS completedAt FROM agent_runs WHERE id = ?`).get(id) as { status: string; error: string | null; completedAt: number | null } | null;
  const count = (table: string) => (e.sqlite.query(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c;
  const setting = (leaf: string, value: unknown) => e.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, ?, 'mem_1')`).run(leaf, JSON.stringify(value), NOW);
  return { ...e, env, seedRun, seedChild, seedSession, runRow, count, setting };
}

describe('agent-run-retention', () => {
  it('removes terminal, non-resumable runs past the window with their turns and reports, and nothing else', async () => {
    const f = fixture();
    const old = NOW - (RUN_RETENTION_DAYS_DEFAULT + 1) * DAY;
    f.seedRun({ id: 'gone', completedAt: old, startedAt: old - 1000 }); f.seedChild('gone');
    f.seedRun({ id: 'gone-by-start', completedAt: null, startedAt: old }); f.seedChild('gone-by-start');
    f.seedRun({ id: 'gone-failed', status: 'failed', completedAt: old });
    f.seedRun({ id: 'kept-fresh', completedAt: NOW - DAY });
    f.seedRun({ id: 'kept-resumable', status: 'failed', completedAt: old, resumable: 1 });
    f.seedRun({ id: 'kept-live', status: 'running', startedAt: old, completedAt: null });
    f.seedRun({ id: 'kept-pending', status: 'pending', startedAt: old, completedAt: null });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const report = await runTick(f.env, NOW);
    expect(report.state).toBe('sleep');
    expect(report.jobs.find((j) => j.name === 'agent-run-retention')).toEqual({ name: 'agent-run-retention', changed: 3, failed: null, more: false });
    expect(f.sqlite.query(`SELECT id FROM agent_runs ORDER BY id`).all().map((r) => (r as { id: string }).id)).toEqual(['kept-fresh', 'kept-live', 'kept-pending', 'kept-resumable']);
    expect(f.count('agent_turns')).toBe(0);
    expect(f.count('agent_reports')).toBe(0);
    // The second wake on the same clock finds nothing left to do.
    expect((await runTick(f.env, NOW)).jobs.find((j) => j.name === 'agent-run-retention')).toEqual({ name: 'agent-run-retention', changed: 0, failed: null, more: false });
  });
});

describe('run-stale-sweep', () => {
  it('fails a live run past its bound plus the margin by name, revokes its credential, and leaves a run inside its bound', async () => {
    const f = fixture();
    const credential = seedCredential(f.sqlite, { id: 'mt_run', memberId: 'mem_harness', machineId: 'harness' });
    const bound = JSON.stringify({ session_id: 's', timeoutSeconds: 300 });
    f.seedRun({ id: 'stale', status: 'running', startedAt: NOW - 300_000 - RUN_OVERRUN_MARGIN_MS - 1, completedAt: null, runContext: bound, dispatchedBy: credential });
    f.seedRun({ id: 'stale-pending', status: 'pending', startedAt: NOW - 400_000 - RUN_OVERRUN_MARGIN_MS, completedAt: null, runContext: null });
    f.seedRun({ id: 'inside', status: 'running', startedAt: NOW - 300_000, completedAt: null, runContext: bound });
    f.seedRun({ id: 'default-bound', status: 'running', startedAt: NOW - DEFAULT_DISPATCH_TIMEOUT_SECONDS * 1000 - RUN_OVERRUN_MARGIN_MS + 1_000, completedAt: null, runContext: null });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const report = await runTick(f.env, NOW);
    expect(report.jobs.find((j) => j.name === 'run-stale-sweep')).toEqual({ name: 'run-stale-sweep', changed: 2, failed: null, more: false });
    expect(f.runRow('stale')).toEqual({ status: 'failed', error: STALE_RUN_ERROR, completedAt: NOW });
    expect(f.runRow('stale-pending')).toEqual({ status: 'failed', error: STALE_RUN_ERROR, completedAt: NOW });
    expect(f.runRow('inside')?.status).toBe('running');
    expect(f.runRow('default-bound')?.status).toBe('running');
    expect((f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(credential) as { revoked_at: number | null }).revoked_at).toBe(NOW);
    expect((await runTick(f.env, NOW)).jobs.find((j) => j.name === 'run-stale-sweep')).toEqual({ name: 'run-stale-sweep', changed: 0, failed: null, more: false });
  });

  it('never ends a credential that is a person\'s own: a run claimed under it is failed, the credential stays live', async () => {
    const f = fixture();
    const own = seedCredential(f.sqlite, { id: 'mt_person', memberId: 'mem_machine_2', machineId: 'machine_2' });
    f.seedRun({ id: 'stale-own', status: 'running', startedAt: NOW - 10 * DAY, completedAt: null, dispatchedBy: own });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    expect((await runTick(f.env, NOW)).jobs.find((j) => j.name === 'run-stale-sweep')).toEqual({ name: 'run-stale-sweep', changed: 1, failed: null, more: false });
    expect(f.runRow('stale-own')?.status).toBe('failed');
    expect((f.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(own) as { revoked_at: number | null }).revoked_at).toBeNull();
  });

  it('leaves a run that landed terminal between its read and its write exactly as it landed', async () => {
    const f = fixture();
    f.seedRun({ id: 'racing', status: 'running', startedAt: NOW - 10 * DAY, completedAt: null });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const raced = changingAtStatement(f.env.db, 'runs.failStale', () => {
      f.sqlite.query(`UPDATE agent_runs SET status = 'completed', completed_at = ? WHERE id = 'racing'`).run(NOW - 1);
    });
    const racing: ServerEnv = { ...f.env, db: raced.store };
    expect((await runTick(racing, NOW)).jobs.find((j) => j.name === 'run-stale-sweep')).toEqual({ name: 'run-stale-sweep', changed: 0, failed: null, more: false });
    expect(raced.landed()).toBe(true);
    expect(f.runRow('racing')).toEqual({ status: 'completed', error: null, completedAt: NOW - 1 });
  });

  it('is reported by its failure class and does not stop the jobs after it', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const retire = failingStatement(f.env.db, 'runs.retireEligible', { error: () => new Error('D1_ERROR: nope') });
    const broken: ServerEnv = { ...f.env, db: retire.store };
    const report = await runTick(broken, NOW);
    expect(retire.failures()).toBeGreaterThan(0);
    expect(report.jobs.map((j) => j.name).sort()).toEqual(SERVER_JOBS.filter((j) => j.runsThrough !== 'idle' && j.wake === undefined && !conditionalJobs.has(j.name)).map((j) => j.name).sort());
    expect(report.jobs.find((j) => j.name === 'agent-run-retention')).toMatchObject({ name: 'agent-run-retention', failed: expect.any(String) });
    expect(report.jobs.find((j) => j.name === 'run-stale-sweep')).toEqual({ name: 'run-stale-sweep', changed: 0, failed: null, more: false });
  });

  it('keeps its last failure without the error\'s own words, needs someone once it goes on, and is forgotten when it works', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const broken: ServerEnv = { ...f.env, db: failingStatement(f.env.db, 'runs.retireEligible', { error: () => new Error('nope: the words of a session') }).store };
    const kept = () => f.sqlite.query('SELECT * FROM job_failures').all();
    const items = async (now: number) => (await readSignals(f.env, now)).items.filter((item) => item.kind === 'job_failing');
    const last = NOW + JOB_FAILING_MS;
    for (const at of [NOW, NOW + 60_000, NOW + 120_000]) await runTick(broken, at);
    expect(await items(NOW + 120_000)).toEqual([]);
    await runTick(broken, last);
    expect(kept()).toEqual([{ job: 'agent-run-retention', failures: 4, first_failed_at: NOW, last_failed_at: last, reason: 'Error:unknown' }]);
    expect(await items(last)).toEqual([{ kind: 'job_failing', key: '["cleanup"]', tone: 'warn', affects: 'database', standing: 'repairing', area: 'cleanup', jobs: [{ job: 'agent-run-retention', reason: 'Error:unknown', failures: 4, since: NOW, latestAt: last }] }]);
    await runTick(f.env, last + 60_000);
    expect({ kept: kept(), items: await items(last + 60_000) }).toEqual({ kept: [], items: [] });
  });
});

describe('a clock\'s chained wakes (#1510)', () => {
  /** A pacer as a clock holds it `sinceFull` after a full wake at `state` that left `draining` with work. */
  const paced = (sinceFull: number, draining: string[], state: 'active' | 'idle' = 'active') =>
    ({ ...tickPacer(), fullAt: NOW - sinceFull, state, heldBy: null, idleMs: 0, draining });

  /** A live run past its bound, which the stale sweep fails whenever it runs. */
  const staleRun = (f: ReturnType<typeof fixture>) => f.seedRun({ id: 'run_stale', status: 'running', startedAt: NOW - DAY, completedAt: null, runContext: JSON.stringify({ timeoutSeconds: 60 }) });

  it('runs every job due once the cadence of the last full wake has passed, so nothing time-sensitive waits past its cadence', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - 60_000);
    staleRun(f);
    const pacer = paced(WAKE_INTERVALS.activeMs, ['search-index']);
    const report = await runTick(f.env, NOW, { wake: 'clock', pacer });
    expect(report.drainOnly).toBe(false);
    expect(report.jobs.length).toBeGreaterThan(SERVER_JOBS.length / 2);
    expect(report.jobs.map((j) => j.name)).toContain('run-stale-sweep');
    expect(f.runRow('run_stale')!.status).toBe('failed');
    expect(pacer.fullAt).toBe(NOW);
  });

  it('lets go of unfinished work that an earlier release left under a job this one no longer has', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - 60_000);
    const pacer = paced(1_000, ['search-index', 'a-job-of-an-earlier-release']);
    const report = await runTick(f.env, NOW, { wake: 'clock', pacer });
    expect([report.drainOnly, report.jobs.map((j) => j.name), pacer.draining]).toEqual([true, ['search-index'], []]);
  });

  it('goes to rest while a deleted session still says that it is due', async () => {
    const f = fixture();
    f.seedSession('gone', NOW - DAY);
    f.sqlite.run("INSERT INTO session_documents(project_id,session_id,state,generation,updated_at,due_at) VALUES('proj_1','gone','live',1,1,0)");
    f.sqlite.run("INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES('proj_1','gone',1,'mem_1')");
    await runTick(f.env, NOW, { wake: 'clock' });
    expect(await runTick(f.env, NOW + WAKE_INTERVALS.activeMs, { wake: 'clock' })).toMatchObject({ state: 'deep_sleep', heldBy: null });
  });

  it('comes back from rest within a minute of work arriving, however lately it last ran every job', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const pacer = tickPacer();
    expect((await runTick(f.env, NOW, { wake: 'clock', pacer })).nextWakeMs).toBe(WAKE_INTERVALS.sleepMs);
    const arrived = NOW + 5_000;
    f.seedSession('s2', arrived);
    const { nextWakeMs } = await runTick(f.env, arrived, { wake: 'clock', pacer, workRequested: true });
    expect(arrived + nextWakeMs!).toBeLessThanOrEqual(NOW + WAKE_INTERVALS.activeMs);
    expect(await runTick(f.env, NOW + WAKE_INTERVALS.activeMs, { wake: 'clock', pacer })).toMatchObject({ drainOnly: false, state: 'active' });
  });

  it('leaves housekeeping that found nothing to do out for a while, and runs it on every full wake while it changes something', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - 60_000);
    f.seedRun({ id: 'run_old', completedAt: NOW - 400 * DAY });
    const pacer = tickPacer();
    const ran = async (now: number) => {
      const names = (await runTick(f.env, now, { wake: 'clock', pacer })).jobs.map((job) => job.name);
      return { retention: names.includes('agent-run-retention'), sweep: names.includes('run-stale-sweep') };
    };
    const minute = WAKE_INTERVALS.activeMs;
    expect(await ran(NOW)).toEqual({ retention: true, sweep: true });
    expect(f.runRow('run_old')).toBeNull();
    expect(await ran(NOW + minute)).toEqual({ retention: true, sweep: true });
    expect(await ran(NOW + 2 * minute)).toEqual({ retention: false, sweep: true });
    expect(await ran(NOW + minute + HOUSEKEEPING_REST_MS)).toEqual({ retention: true, sweep: true });
  });
});
