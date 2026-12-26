import { insertTelemetryKey } from '@myco-server-worker/db/telemetry/keys.js';
import { storeTelemetrySpans } from '@myco-server-worker/db/telemetry/ingest.js';
import { parseTraces } from '@myco-server-worker/core/otlp.js';
import { telemetrySpan, telemetryBatch } from './helpers/telemetry.js';
/**
 * The tick: what one wake does, and that a second wake on the same clock does
 * nothing more. The jobs it runs converge on a state; these hold each job's
 * bound in place — what it never touches — as much as what it removes.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { armNextWake, armSoon, CLOCK_MANUAL, clockArmsAlarms } from '@myco-server-worker/platform/cloudflare/deployment-clock.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import type { PreparedStatement, ServerEnv } from '@myco-server-worker/core/adapters.js';
import {
  DEFAULT_DISPATCH_TIMEOUT_SECONDS,
  RUN_OVERRUN_MARGIN_MS,
  staleAfter,
  timeoutSecondsOf,
} from '@myco-server-worker/core/run-deadline.js';
import {
  JOB_IMPLEMENTATIONS,
  JOB_BATCH,
  RUN_RETENTION_DAYS_DEFAULT,
} from '@myco-server-worker/core/jobs-run.js';
import { JobFailure } from '@myco-server-worker/core/job-failure.js';
import { STALE_RUN_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { SERVER_JOBS, SESSION_PACK_JOB, TELEMETRY_JOB } from '@myco-server-worker/core/jobs.js';
import { lastActivityAt, REQUEST_STAMP_INTERVAL_MS, stampRequest } from '@myco-server-worker/core/activity.js';
import { CHAINED_WAKE_MS, POWER_THRESHOLDS, runTick, tickPacer, WAKE_INTERVALS } from '@myco-server-worker/core/tick.js';
import { JOB_FAILING_MS, readAttention } from '@myco-server-worker/core/attention.js';
import { seedCredential } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';
import { ENROLLMENT_RETENTION_MS } from '@myco-server-worker/db/identity/authority-retention.js';
import { enrollmentOperations } from '@myco-server-worker/auth/device.js';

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

describe('the run bound the sweep reads', () => {
  it('rides the run context beside the task parameters, and is the dispatcher default when absent', () => {
    expect(timeoutSecondsOf(JSON.stringify({ session_id: 's', timeoutSeconds: 240 }))).toBe(240);
    expect(timeoutSecondsOf(JSON.stringify({ session_id: 's' }))).toBe(DEFAULT_DISPATCH_TIMEOUT_SECONDS);
    expect(timeoutSecondsOf(null)).toBe(DEFAULT_DISPATCH_TIMEOUT_SECONDS);
    expect(timeoutSecondsOf('not json')).toBe(DEFAULT_DISPATCH_TIMEOUT_SECONDS);
    expect(staleAfter(NOW, JSON.stringify({ timeoutSeconds: 300 }))).toBe(NOW + 300_000 + RUN_OVERRUN_MARGIN_MS);
  });
});

describe('when the Deployment last saw activity', () => {
  it('undecided device requests hold housekeeping through expiry even without authenticated activity', async () => {
    const f = fixture();
    try {
      expect((await runTick(f.env, NOW)).state).toBe('deep_sleep');
      expect(await enrollmentOperations.startDevice({ db: f.env.db, now: NOW, source: '192.0.2.10', origin: 'https://s' }, { machineId: 'sleep_device', machineName: 'Laptop', os: 'linux' })).toHaveProperty('device_code');
      expect(await runTick(f.env, NOW)).toMatchObject({ state: 'sleep', heldBy: 'device:pending' });
      expect(await runTick(f.env, NOW + 10 * 60_000)).toMatchObject({ state: 'sleep', heldBy: 'device:pending' });
      expect(f.count('device_requests')).toBe(0);
      expect((await runTick(f.env, NOW + 10 * 60_000)).state).toBe('deep_sleep');
    } finally { f.sqlite.close(); }
  });
  it('due decided device rows hold housekeeping on an inactive Deployment while their durable audits remain', async () => {
    const f = fixture();
    try {
      await enrollmentOperations.startDevice({ db: f.env.db, now: NOW, source: '192.0.2.10', origin: 'https://s' }, { machineId: 'decided_device', machineName: 'Laptop', os: 'linux' });
      f.sqlite.run("UPDATE device_requests SET decision = 'denied', decided_by = 'mem_machine_1', decided_at = ?", [NOW]);
      f.sqlite.run("INSERT INTO device_decision_audit(request_id,member_id,machine_id,machine_name,os,source_hash,decision,decided_at) SELECT id,decided_by,machine_id,machine_name,os,'source-digest',decision,decided_at FROM device_requests");
      expect((await runTick(f.env, NOW)).state).toBe('deep_sleep');
      expect(f.count('device_requests')).toBe(1);
      const due = NOW + ENROLLMENT_RETENTION_MS + 10 * 60_000;
      expect(await runTick(f.env, due)).toMatchObject({ state: 'sleep', heldBy: 'device:pending' });
      expect(f.count('device_requests')).toBe(0);
      expect(f.count('device_decision_audit')).toBe(1);
      expect((await runTick(f.env, due)).state).toBe('deep_sleep');
    } finally { f.sqlite.close(); }
  });

  it('is the latest of a capture receipt, a run start and an owner request, or null when nothing ever happened', async () => {
    const f = fixture();
    expect(await lastActivityAt(f.env.db)).toBeNull();
    f.seedSession('s1', NOW - 3 * DAY);
    expect(await lastActivityAt(f.env.db)).toBe(NOW - 3 * DAY);
    f.seedRun({ id: 'r1', startedAt: NOW - 2 * DAY });
    expect(await lastActivityAt(f.env.db)).toBe(NOW - 2 * DAY);
    await stampRequest(f.env.db, NOW - DAY);
    expect(await lastActivityAt(f.env.db)).toBe(NOW - DAY);
  });

  it('stamps an owner request once per interval, not once per request', async () => {
    const f = fixture();
    await stampRequest(f.env.db, NOW);
    await stampRequest(f.env.db, NOW + REQUEST_STAMP_INTERVAL_MS - 1);
    expect(await lastActivityAt(f.env.db)).toBe(NOW);
    await stampRequest(f.env.db, NOW + REQUEST_STAMP_INTERVAL_MS + 1);
    expect(await lastActivityAt(f.env.db)).toBe(NOW + REQUEST_STAMP_INTERVAL_MS + 1);
  });
});

describe('the power state a tick resolves', () => {
  it('follows inactivity, is held to idle by a live run, and answers the next wake for its depth', async () => {
    const f = fixture();
    f.seedSession('s1', NOW);
    expect(await runTick(f.env, NOW + 1_000)).toMatchObject({ state: 'active', heldBy: null, nextWakeMs: WAKE_INTERVALS.activeMs });
    expect(await runTick(f.env, NOW + POWER_THRESHOLDS.sleepMs)).toMatchObject({ state: 'sleep', nextWakeMs: WAKE_INTERVALS.sleepMs });
    expect(await runTick(f.env, NOW + POWER_THRESHOLDS.deepSleepMs)).toMatchObject({ state: 'deep_sleep', nextWakeMs: null, jobs: [] });
    // A run that started long enough ago for inactivity alone to mean sleep, still inside a long bound, holds the Deployment at idle.
    const later = NOW + POWER_THRESHOLDS.deepSleepMs;
    f.seedRun({ id: 'live', status: 'running', startedAt: later - POWER_THRESHOLDS.sleepMs - 60_000, completedAt: null, runContext: JSON.stringify({ timeoutSeconds: 3_600 }) });
    expect(await runTick(f.env, later)).toMatchObject({ state: 'idle', heldBy: 'run:live', nextWakeMs: WAKE_INTERVALS.activeMs });
    // A run past its bound holds nothing: its runtime is gone, and only the sweep can help it.
    expect(await runTick(f.env, later + 3_600_000 + RUN_OVERRUN_MARGIN_MS)).toMatchObject({ state: 'deep_sleep', heldBy: null });
  });

  it('runs housekeeping at every depth but deep sleep: a Deployment in use is swept too', async () => {
    const f = fixture();
    f.seedSession('s1', NOW);
    const ran = (await runTick(f.env, NOW)).jobs.map((j) => j.name);
    expect(ran).not.toContain(TELEMETRY_JOB);
    expect(ran).not.toContain(SESSION_PACK_JOB);
    // Clock-owned jobs require the target's clock. Conditional jobs require pending work.
    expect([...ran].sort()).toEqual(SERVER_JOBS.filter((j) => j.wake === undefined && !conditionalJobs.has(j.name)).map((j) => j.name).sort());
    expect(ran[0]).toBe('transcript-parse');
    expect(ran.indexOf('storage-content-cleanup')).toBeGreaterThan(ran.indexOf('raw-provenance-backfill'));
    expect((await runTick(f.env, NOW, { wake: 'clock' })).jobs.map((j) => j.name).sort()).toEqual(SERVER_JOBS.filter(j => !conditionalJobs.has(j.name)).map((j) => j.name).sort());
    expect(ran).toEqual(expect.arrayContaining(['agent-run-retention', 'run-stale-sweep', 'search-index', 'embedding-reconcile']));
  });

  it('settles telemetry without recording interactive activity and leaves an idle Deployment asleep', async () => {
    const f = fixture();
    expect(await runTick(f.env, NOW)).toMatchObject({ state: 'deep_sleep', idleMs: null, jobs: [], nextWakeMs: null });
    await insertTelemetryKey(f.env.db,{id:'tick-key',hash:'tick-hash',label:'Tick sender',actor:'member',now:NOW});
    await storeTelemetrySpans(f.env.db,{key:'tick-key',spans:parseTraces(telemetryBatch([telemetrySpan(1)]),String,NOW).spans,now:NOW});
    const working=await runTick(f.env,NOW);
    expect(working).toMatchObject({state:'sleep',idleMs:null});
    expect(working.jobs).toContainEqual(expect.objectContaining({name:'telemetry-reconcile',more:false}));
    expect(await runTick(f.env,NOW+WAKE_INTERVALS.sleepMs)).toMatchObject({state:'deep_sleep',idleMs:null,jobs:[],nextWakeMs:null});

  });
});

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

  it('reads the window from the Deployment leaf', async () => {
    const f = fixture();
    f.setting('agent.run_retention_days', 7);
    f.seedRun({ id: 'eight-days', completedAt: NOW - 8 * DAY });
    f.seedRun({ id: 'six-days', completedAt: NOW - 6 * DAY });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    await runTick(f.env, NOW);
    expect(f.sqlite.query(`SELECT id FROM agent_runs`).all().map((r) => (r as { id: string }).id)).toEqual(['six-days']);
    f.setting('agent.run_retention_days', 1);
    f.seedRun({ id: 'one-day', completedAt: NOW - DAY - 1 });
    f.seedRun({ id: 'hours', completedAt: NOW - 3_600_000 });
    await runTick(f.env, NOW);
    expect(f.sqlite.query(`SELECT id FROM agent_runs ORDER BY id`).all().map((r) => (r as { id: string }).id)).toEqual(['hours']);
  });

  it('touches at most one batch per wake and continues on the next', async () => {
    const f = fixture();
    for (let i = 0; i < JOB_BATCH + 5; i++) f.seedRun({ id: `r${String(i).padStart(4, '0')}`, completedAt: NOW - 40 * DAY });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    expect((await runTick(f.env, NOW)).jobs.find((job) => job.name === 'agent-run-retention')).toEqual({ name: 'agent-run-retention', changed: JOB_BATCH, failed: null, more: false });
    expect((await runTick(f.env, NOW)).jobs.find((job) => job.name === 'agent-run-retention')).toEqual({ name: 'agent-run-retention', changed: 5, failed: null, more: false });
    expect(f.count('agent_runs')).toBe(0);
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

  it('holds the Deployment at idle for one run inside its bound however many stale runs sit ahead of it', async () => {
    const f = fixture();
    for (let i = 0; i < JOB_BATCH + 1; i++) f.seedRun({ id: `stale-${String(i).padStart(4, '0')}`, status: 'running', startedAt: NOW - 10 * DAY - i, completedAt: null });
    f.seedRun({ id: 'inside', status: 'running', startedAt: NOW - POWER_THRESHOLDS.deepSleepMs, completedAt: null, runContext: JSON.stringify({ timeoutSeconds: 7_200 }) });
    f.seedSession('s1', NOW - POWER_THRESHOLDS.deepSleepMs);
    expect(await runTick(f.env, NOW)).toMatchObject({ state: 'idle', heldBy: 'run:live' });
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
    const items = async (now: number) => (await readAttention(f.env, now)).items.filter((item) => item.kind === 'job_failing');
    const last = NOW + JOB_FAILING_MS;
    for (const at of [NOW, NOW + 60_000, NOW + 120_000]) await runTick(broken, at);
    expect(await items(NOW + 120_000)).toEqual([]);
    await runTick(broken, last);
    expect(kept()).toEqual([{ job: 'agent-run-retention', failures: 4, first_failed_at: NOW, last_failed_at: last, reason: 'Error:unknown' }]);
    expect(await items(last)).toEqual([{ kind: 'job_failing', tone: 'warn', affects: 'cleanup', jobs: ['agent-run-retention'], reason: 'Error:unknown', failures: 4, since: NOW, latestAt: last }]);
    await runTick(f.env, last + 60_000);
    expect({ kept: kept(), items: await items(last + 60_000) }).toEqual({ kept: [], items: [] });
  });

  it('counts a pass that failed in part and still asks for the rest of its work', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const job = spyOn(JOB_IMPLEMENTATIONS as Record<string, (typeof JOB_IMPLEMENTATIONS)[string]>, 'spend-expiry')
      .mockResolvedValue({ changed: 2, more: true, failure: new JobFailure('projection_catchup_failed') });
    try {
      for (const at of [NOW, NOW + 60_000]) {
        const report = await runTick(f.env, at);
        expect(report.jobs.find(({ name }) => name === 'spend-expiry')).toEqual({ name: 'spend-expiry', changed: 2, failed: 'unknown', more: true });
        expect(report.nextWakeMs).toBe(CHAINED_WAKE_MS);
      }
    } finally { job.mockRestore(); }
    expect(f.sqlite.query('SELECT job, failures, reason FROM job_failures').all()).toEqual([{ job: 'spend-expiry', failures: 2, reason: 'projection_catchup_failed' }]);
  });

  it('keeps a failure a later wake counted while an earlier one worked, and never dates it back', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const broken: ServerEnv = { ...f.env, db: failingStatement(f.env.db, 'runs.retireEligible').store };
    const kept = () => f.sqlite.query('SELECT failures, last_failed_at AS at FROM job_failures').all();
    await runTick(broken, NOW);
    const during = changingAtStatement(f.env.db, 'maintenance.clearJobFailures', () => runTick(broken, NOW + 120_000));
    await runTick({ ...f.env, db: during.store }, NOW + 60_000);
    expect({ landed: during.landed(), kept: kept() }).toEqual({ landed: true, kept: [{ failures: 2, at: NOW + 120_000 }] });
    await runTick(broken, NOW + 60_000);
    expect(kept()).toEqual([{ failures: 3, at: NOW + 120_000 }]);
    await runTick(f.env, NOW + 180_000);
    expect(kept()).toEqual([]);
  });

  it('ends its wake as it would when the record of failures cannot be read', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - POWER_THRESHOLDS.sleepMs);
    const unwritable = failingStatement(f.env.db, 'maintenance.jobFailures');
    expect((await runTick({ ...f.env, db: unwritable.store }, NOW)).jobs.every((job) => job.failed === null)).toBe(true);
    expect(unwritable.failures()).toBe(1);
  });
});

/**
 * The clock's alarm, and the mode that keeps none.
 *
 * A Deployment's clock arms the next alarm from each tick's answer, so one wake
 * produces the next. A target driving ticks by route needs its ticks to be
 * exactly the wakes it posts: an alarm firing between two assertions is a tick
 * nobody asked for, and the scenario reads its effects as its own.
 */
describe('what a clock arms', () => {
  const store = () => {
    const calls: string[] = [];
    let alarm: number | null = null;
    return {
      calls,
      get alarm() { return alarm; },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => { calls.push(`set ${at}`); alarm = at; },
      deleteAlarm: async () => { calls.push('delete'); alarm = null; },
    };
  };

  it('holds the instant the tick asked for, and none for deep sleep', async () => {
    const automatic = store();
    await armNextWake(automatic, {}, 1_000, 60_000);
    expect(automatic.calls).toEqual(['set 61000']);

    const sleeping = store();
    await armNextWake(sleeping, {}, 1_000, null);
    expect(sleeping.calls).toEqual(['delete']);
  });

  it('arms nothing at all when the clock is the caller\'s to drive', async () => {
    expect(clockArmsAlarms({ CLOCK_MODE: CLOCK_MANUAL })).toBe(false);
    expect(clockArmsAlarms({})).toBe(true);

    const manual = store();
    await armNextWake(manual, { CLOCK_MODE: CLOCK_MANUAL }, 1_000, 60_000);
    // No alarm is set, and any alarm left behind goes.
    expect(manual.calls).toEqual(['delete']);
    expect(manual.alarm).toBeNull();

    await armSoon(manual, { CLOCK_MODE: CLOCK_MANUAL }, 1_000);
    expect(manual.calls).toEqual(['delete']);
  });

  it('wakes soon on a clock holding no alarm, and leaves one that is already set', async () => {
    const empty = store();
    await armSoon(empty, {}, 1_000);
    expect(empty.calls).toEqual(['set 2000']);

    await armSoon(empty, {}, 5_000);
    expect(empty.calls).toEqual(['set 2000']);
  });

  it('accepts a manual clock only beside a recording runtime, and refuses it otherwise', () => {
    expect(() => serverEnvFromBindings({ ...sqliteEnv().env, CLOCK_MODE: CLOCK_MANUAL } as never))
      .toThrow(/CLOCK_MODE=manual is accepted only beside HARNESS_LAUNCH_MODE=record/);
    expect(() => serverEnvFromBindings({ ...sqliteEnv().env, CLOCK_MODE: CLOCK_MANUAL, HARNESS_LAUNCH_MODE: 'record' } as never))
      .not.toThrow();
  });
});

describe('a clock\'s chained wakes (#1510)', () => {
  /** A pacer as a clock holds it `sinceFull` after a full wake at `state` that left `draining` with work. */
  const paced = (sinceFull: number, draining: string[], state: 'active' | 'idle' = 'active') =>
    ({ ...tickPacer(), fullAt: NOW - sinceFull, state, heldBy: null, idleMs: 0, draining });

  /** A live run past its bound, which the stale sweep fails whenever it runs. */
  const staleRun = (f: ReturnType<typeof fixture>) => f.seedRun({ id: 'run_stale', status: 'running', startedAt: NOW - DAY, completedAt: null, runContext: JSON.stringify({ timeoutSeconds: 60 }) });

  it('runs only the jobs that left work while inside the cadence of the last full wake, and nothing else', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - 60_000);
    staleRun(f);
    const pacer = paced(5_000, ['search-index']);
    const report = await runTick(f.env, NOW, { wake: 'clock', pacer });
    expect({ drainOnly: report.drainOnly, jobs: report.jobs.map((j) => j.name), scheduled: report.scheduled }).toEqual({ drainOnly: true, jobs: ['search-index'], scheduled: { dispatched: 0, skipped: 0 } });
    // The sweep waits for the full wake; nothing about the run moved.
    expect(f.runRow('run_stale')!.status).toBe('running');
    // No job left work: the next wake is the full one, at the cadence of the last.
    expect({ draining: pacer.draining, next: report.nextWakeMs }).toEqual({ draining: [], next: WAKE_INTERVALS.activeMs - 5_000 });
  });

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

  it('runs every job on a clock\'s first wake and on every wake an owner requests', async () => {
    for (const [label, pacer] of [['first', tickPacer()], ['requested', undefined]] as const) {
      const f = fixture();
      f.seedSession('s1', NOW - 60_000);
      staleRun(f);
      const report = await runTick(f.env, NOW, pacer === undefined ? {} : { wake: 'clock', pacer });
      expect({ label, drainOnly: report.drainOnly, swept: f.runRow('run_stale')!.status }).toEqual({ label, drainOnly: false, swept: 'failed' });
    }
  });

  it('serves capture nudges inside the cadence without repeating maintenance or schedules', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - 60_000);
    staleRun(f);
    const pacer = paced(5_000, []);
    const report = await runTick(f.env, NOW, { wake: 'clock', pacer, workRequested: true });
    expect(report.drainOnly).toBe(true);
    expect(report.jobs.map(job => job.name).sort()).toEqual(['learning-deadlines', 'learning-source-repair', 'publication-dependency-inspection', 'search-index', 'session-deletion', 'session-titling', 'transcript-parse', 'transcript-reread']);
    expect(report.scheduled).toEqual({ dispatched: 0, skipped: 0 });
    expect(f.runRow('run_stale')!.status).toBe('running');
    const full = await runTick(f.env, NOW + WAKE_INTERVALS.activeMs, { wake: 'clock', pacer });
    expect(full.drainOnly).toBe(false);
    expect(f.runRow('run_stale')!.status).toBe('failed');
    f.sqlite.close();
  });

  it('reads the store a handful of times on a draining wake, whatever the full wake reads', async () => {
    const f = fixture();
    f.seedSession('s1', NOW - 60_000);
    let trips = 0;
    const statement = (inner: PreparedStatement): PreparedStatement => ({
      ...inner,
      bind: (...values: unknown[]) => statement(inner.bind(...values)),
      first: <T,>() => { trips += 1; return inner.first<T>(); },
      all: <T,>() => { trips += 1; return inner.all<T>(); },
      run: () => { trips += 1; return inner.run(); },
    });
    const env: ServerEnv = { ...f.env, db: { prepare: (sql) => statement(f.db.prepare(sql)), batch: (s) => { trips += 1; return f.db.batch(s); } } };
    const pacer = tickPacer();
    await runTick(env, NOW, { wake: 'clock', pacer });
    const full = trips;
    Object.assign(pacer, { draining: ['search-index'] });
    trips = 0;
    const report = await runTick(env, NOW + CHAINED_WAKE_MS, { wake: 'clock', pacer });
    expect(report.drainOnly).toBe(true);
    expect(trips).toBeLessThanOrEqual(DRAINING_WAKE_STORE_CALLS);
    expect(full).toBeGreaterThan(DRAINING_WAKE_STORE_CALLS * 3);
  });
});

/** The store calls a draining wake may make beyond its jobs' own: the queue's drain and the backlog count. */
const DRAINING_WAKE_STORE_CALLS = 8;

it('keeps later non-archive jobs running after the first job spends the advisory content wall', async () => {
  const f = fixture();
  const original = JOB_IMPLEMENTATIONS['transcript-parse'];
  const job = spyOn(JOB_IMPLEMENTATIONS, 'transcript-parse').mockImplementation(async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 2100));
    return original(...args);
  });
  try {
    await stampRequest(f.env.db, NOW);
    const pacer = tickPacer();
    const report = await runTick(f.env, NOW, { wake: 'clock', pacer });
    expect(report.jobs.length).toBeGreaterThan(2);
    expect(report.jobs.filter((job) => job.failed)).toEqual([]);
    expect(report.jobs.some((job) => job.name === 'session-titling')).toBe(true);
    expect(report.jobs.find(job => job.name === 'transcript-retention')).toMatchObject({ changed: 0, more: true });
    const dedicated = await runTick(f.env, NOW + report.nextWakeMs!, { wake: 'clock', pacer });
    expect(dedicated.jobs).toMatchObject([{ name: 'transcript-retention', changed: 0, failed: null, more: false }]);
  } finally {
    job.mockRestore();
    f.sqlite.close();
  }
}, 30000);
