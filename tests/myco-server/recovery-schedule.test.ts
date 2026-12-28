/**
 * What "Back up every" actually drives, and what an owner is told about it.
 *
 * The interval is the only input: unset schedules nothing, and a Deployment with no producer schedules nothing
 * whatever the setting says. What decides due is the last attempt's own start, so these tests move the clock
 * rather than any schedule state, and assert that a duplicate wake in the same window admits nothing twice.
 *
 * The producer is a stand-in; its own behaviour is proven in its own suites. What is under test here is the
 * scheduling decision, the no-overlap guarantee, and whether the status a dashboard reads is true.
 */
import { expect, it } from 'bun:test';
import { runTick } from '@myco-server-worker/core/tick.js';
import { SCHEDULE_JOB } from '@myco-server-worker/core/jobs.js';
import { recoveryAttemptDue } from '@myco-server-worker/core/recovery-schedule.js';

import { recoveryScheduleOf } from '@myco-server-worker/core/recovery-schedule.js';

import { settlementOf, type AttemptStage, type RecoveryAdmission, type RecoveryAdmissionReadiness, type RecoveryProducerStatus } from '@myco-server-worker/core/recovery-producer.js';
import { stampRequest } from '@myco-server-worker/core/activity.js';
import { acquireRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { holdSettlementDue } from '@myco-server-worker/core/recovery-hold.js';
import { sqliteEnv } from './helpers/fixtures.js';

const HOUR = 60 * 60 * 1000;

const idle: RecoveryProducerStatus = {
  attempt: null, stage: 'idle', form: 'staging', startedAt: null, recoverable: false, staged: null, export: null, error: null,
  transientSpent: 0, stagedSchema: null,
};

/** A producer that records each admission and answers the status a test puts in front of it. */
function producer(now: number) {
  const seen: RecoveryAdmission[] = [];
  let status: RecoveryProducerStatus = idle;
  const carried = new Map<string, { id: number; stage: AttemptStage }>();
  const reads = { status: 0 };
  const asked = { resume: 0 };
  return {
    seen, reads, asked,
    /** Put an attempt behind a hold token, as an admission that opened it would have. */
    carry: (token: string, attempt: { id: number; stage: AttemptStage }) => { carried.set(token, attempt); },
    set: (next: Partial<RecoveryProducerStatus>) => { status = { ...idle, ...next }; },
    port: {
      admission: { ready: true } as RecoveryAdmissionReadiness,
      admit: async (admission: RecoveryAdmission) => {
        seen.push(admission);
        // An admitted attempt starts now and holds the hold, exactly as the real producer records it.
        status = { ...idle, attempt: seen.length, stage: 'export' as const, startedAt: now };
        carried.set(admission.holdToken, { id: seen.length, stage: 'export' });
        return status;
      },
      settleHold: async (token: string) => settlementOf(carried.get(token) ?? null),
      status: async () => { reads.status += 1; return status; },
      noteSchemaDrift: async () => status,
    },
  };
}

/**
 * A Deployment with a producer and a clock this test controls.
 *
 * Its activity is stamped at each instant a tick runs: a Deployment nobody has touched for hours is in deep
 * sleep, where no job of any kind runs. Sleep is where this job runs; deep sleep is where nothing does.
 */
async function deployment(options: { intervalHours?: number | string; now?: number } = {}) {
  const fixture = sqliteEnv();
  const now = options.now ?? 10 * HOUR;
  const held = producer(now);
  if (options.intervalHours !== undefined) {
    fixture.sqlite.query('INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, \'mem_machine_1\')')
      .run('backup.auto_interval_hours', JSON.stringify(options.intervalHours));
  }
  const env = { ...fixture.serverEnv, recovery: held.port, wake: async () => { wakes += 1; } } as never as Parameters<typeof recoveryScheduleOf>[0];
  let wakes = 0;
  return { fixture, env, held, now, wakes: () => wakes, close: () => fixture.sqlite.close() };
}

/** Keeps the Deployment out of deep sleep at `now`, where no job of any kind runs. */
const awake = async (env: never, now: number): Promise<void> => {
  await stampRequest((env as unknown as { db: Parameters<typeof stampRequest>[0] }).db, now);
};

/**
 * The scheduled job alone, through the canonical tick on a clock wake.
 *
 * The job is declared `wake: 'clock'`, so ordinary request traffic never reaches it: a Deployment does not start
 * a 389 MB export off someone loading a page. The first test below holds that.
 */
const runSchedule = async (env: never, now: number): Promise<number> => {
  await awake(env, now);
  const report = await runTick(env, now, { wake: 'clock' });
  const job = report.jobs.find((entry) => entry.name === SCHEDULE_JOB);
  expect(job?.failed ?? null).toBe(null);
  return job?.changed ?? 0;
};

/** Whether a request-driven tick runs the schedule at all. */
const ranOnRequestWake = async (env: never, now: number): Promise<boolean> => {
  await awake(env, now);
  return (await runTick(env, now)).jobs.some((entry) => entry.name === SCHEDULE_JOB);
};

it('never runs on a request wake, so ordinary traffic starts no export', async () => {
  const d = await deployment({ intervalHours: 6 });
  try {
    expect(await ranOnRequestWake(d.env as never, d.now)).toBe(false);
    expect(d.held.seen).toEqual([]);
    // The same instant on a clock wake does admit one, so the difference is the wake and nothing else.
    expect(await runSchedule(d.env as never, d.now)).toBe(1);
  } finally { d.close(); }
});

it('admits nothing again in the same window, and nothing while that attempt still advances', async () => {
  const d = await deployment({ intervalHours: 6 });
  try {
    expect(await runSchedule(d.env as never, d.now)).toBe(1);
    // An ordinary duplicate wake, moments later.
    expect(await runSchedule(d.env as never, d.now + 1_000)).toBe(0);
    // And again much later, while the attempt is still exporting: it holds the hold, so nothing is due.
    const during = await recoveryScheduleOf(d.env as never, d.now + 48 * HOUR);
    expect([during.due, during.dueAt]).toEqual([false, null]);
    expect(await runSchedule(d.env as never, d.now + 48 * HOUR)).toBe(0);
    expect(d.held.seen.length).toBe(1);
  } finally { d.close(); }
});

it('waits the same interval after a failure, and keeps the failure visible', async () => {
  const d = await deployment({ intervalHours: 6 });
  try {
    d.held.set({ attempt: 4, stage: 'failed', startedAt: d.now, error: 'provider_refused' });

    const soon = await recoveryScheduleOf(d.env as never, d.now + HOUR);
    expect(soon.due).toBe(false);
    expect(soon.latest).toEqual({ attempt: 4, stage: 'failed', startedAt: d.now, failure: 'provider_refused', waiting: null, waitingSince: null });
    // A failure is not retried at every wake: the interval bounds it.
    expect(await runSchedule(d.env as never, d.now + HOUR)).toBe(0);
    expect(await runSchedule(d.env as never, d.now + 6 * HOUR)).toBe(1);
  } finally { d.close(); }
});

it('never calls a staging recoverable, at any stage', async () => {
  const d = await deployment({ intervalHours: 6 });
  try {
    expect((await recoveryScheduleOf(d.env as never, d.now)).available).toEqual({ state: 'none' });

    d.held.set({ attempt: 2, stage: 'copy', startedAt: d.now, staged: { prefix: 'staging/2', sqlBytes: 1, downloadedBytes: 1, parts: 1, objects: { registered: 2, staged: 1 } } });
    expect((await recoveryScheduleOf(d.env as never, d.now)).available).toEqual({ state: 'incomplete', attempt: 2, stage: 'copy' });

    d.held.set({ attempt: 2, stage: 'complete', startedAt: d.now, staged: { prefix: 'staging/2', sqlBytes: 1, downloadedBytes: 1, parts: 1, objects: { registered: 2, staged: 2 } } });
    const staged = (await recoveryScheduleOf(d.env as never, d.now)).available;
    expect(staged.state).toBe('staged');
    if (staged.state !== 'staged') throw new Error('unreachable');
    expect(staged.prefix).toBe('staging/2');
  } finally { d.close(); }
});

/**
 * A producer whose work runs in a process this one does not host has to be asked to carry on, and the schedule
 * job is where it is asked. A producer driven by its own clock implements none of this and is never asked.
 */
it('carries on an attempt in flight for a producer that must be asked, and admits nothing while it is going', async () => {
  const d = await deployment({ intervalHours: 6 });
  const asked = { resume: 0 };
  try {
    // The same fixture, plus the hook a producer whose child runs elsewhere implements.
    const env = { ...(d.env as unknown as Record<string, unknown>) } as Record<string, unknown>;
    env.recovery = { ...d.held.port, resumeAttempt: async () => { asked.resume += 1; } };
    d.held.set({ attempt: 4, stage: 'copy', startedAt: d.now });

    // An attempt in flight keeps the Deployment where the job that asks runs, even with nothing due.
    expect(await recoveryAttemptDue(env as never, d.now + 60_000)).toBe(true);
    const report = await runTick(env as never, d.now + 60_000, { wake: 'clock' });
    expect([report.state, report.heldBy]).toEqual(['sleep', 'recovery:due']);
    const job = report.jobs.find((entry) => entry.name === SCHEDULE_JOB);
    expect([job?.changed ?? null, job?.failed ?? null]).toEqual([0, null]);
    // The producer is asked to carry on, and nothing new is admitted.
    expect([asked.resume, d.held.seen.length]).toEqual([1, 0]);
  } finally { d.close(); }
});

/**
 * A producer hold defers deletion until something settles it, and only the Deployment's own job does.
 *
 * An inactive Deployment whose attempt has settled is held at sleep by that hold alone, where the job that
 * settles it runs, so its deletion fence is released on the Deployment's own clock rather than on its traffic.
 */
it('holds an inactive Deployment at sleep while a producer hold is unsettled, and settles it there', async () => {
  const d = await deployment({ intervalHours: 24 });
  try {
    const db = (d.env as unknown as { db: Parameters<typeof acquireRecoveryHold>[0] }).db;
    await acquireRecoveryHold(db, 'hold-settled', d.now);
    // The attempt carrying that hold has finished, so the producer answers that it advances no further.
    d.held.set({ attempt: 4, stage: 'complete', startedAt: d.now });
    d.held.carry('hold-settled', { id: 4, stage: 'complete' });
    expect(await holdSettlementDue(d.env as never)).toBe(true);

    // No activity is stamped: inactivity alone would put this Deployment in deep sleep, where nothing runs.
    const report = await runTick(d.env as never, d.now + 60_000, { wake: 'clock' });
    expect(report.state).toBe('sleep');
    const settling = report.jobs.find((entry) => entry.name === 'recovery-hold-release');
    expect([settling?.changed ?? null, settling?.failed ?? null]).toEqual([1, null]);
    expect(await holdSettlementDue(d.env as never)).toBe(false);

    // With it settled and nothing else owing, the Deployment is free to sleep as deeply as it likes.
    expect((await runTick(d.env as never, d.now + 120_000, { wake: 'clock' })).state).toBe('deep_sleep');
  } finally { d.close(); }
});
