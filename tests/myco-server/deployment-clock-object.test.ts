/**
 * The clock's own object, in process: a tick never waits on work it launched.
 *
 * The clock holds one gate for every wake. Work a tick launched (an embedding run) that the wake awaited would hold
 * every later tick behind the whole run, so parsing, live capture and every job would slow to the run's length. Here
 * the launch never settles, and the next wake must still run on time and arm the chained wake.
 */
import { expect, it } from 'bun:test';
import { DeploymentClock } from '@myco-server-worker/platform/cloudflare/deployment-clock.js';
import { POWER_THRESHOLDS, WAKE_INTERVALS, type TickReport } from '@myco-server-worker/core/tick.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { sqliteEnv } from './helpers/fixtures.js';

/** The alarm and waitUntil a Durable Object is given, held where a test can read them. */
function state() {
  let alarm: number | null = null;
  const stored = new Map<string, unknown>();
  const kept: Promise<unknown>[] = [];
  return {
    kept,
    alarm: () => alarm,
    ctx: {
      storage: {
        get: async <T,>(key: string) => stored.get(key) as T | undefined,
        put: async (key: string, value: unknown) => { stored.set(key, structuredClone(value)); },
        delete: async (key: string) => stored.delete(key),
        getAlarm: async () => alarm,
        setAlarm: async (at: number) => { alarm = at; },
        deleteAlarm: async () => { alarm = null; },
      },
      waitUntil: (work: Promise<unknown>) => { kept.push(work); },
    },
  };
}

it('retains retry deadlines and escalation across object resets and an interrupted tick', async () => {
  const held = state();
  const env = {};
  class FaultClock extends DeploymentClock {
    protected override async tick(): Promise<TickReport> { throw new Error('fixture tick failure'); }
  }
  const fresh = () => {
    const clock = new FaultClock(held.ctx as never, env as never);
    Object.assign(clock, { ctx: held.ctx, env });
    return clock;
  };
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await fresh().alarm();
    const first = held.alarm()!;
    now += 1_000;
    await fresh().ensure();
    expect(held.alarm()).toBe(first);
    expect(await fresh().wake()).toMatchObject({ ticked: false, heldBy: 'tick_backoff' });
    now = first;
    await fresh().alarm();
    expect(held.alarm()).toBe(now + 60_000);
    now = held.alarm()!;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    class InterruptedClock extends DeploymentClock {
      protected override async tick(): Promise<TickReport> { began(); return new Promise(() => {}); }
    }
    const interrupted = new InterruptedClock(held.ctx as never, env as never);
    Object.assign(interrupted, { ctx: held.ctx, env });
    void interrupted.wake();
    await started;
    const retry = held.alarm()!;
    expect(retry).toBe(now + 120_000);
    now += 1_000;
    await fresh().ensure();
    expect(held.alarm()).toBe(retry);
  } finally { Date.now = realNow; }
});

it('holds a tick during an export without reading the database, then resumes once the export ends', async () => {
  let ticks = 0;
  let reads = 0;
  let exporting = true;
  const held = state();
  const env = { MYCO_DB: { prepare: () => {
    reads++;
    throw new Error('the clock must not query the exporting database');
  } }, CLOCK_MODE: 'manual', RECOVERY: {
    idFromName: () => 'recovery', get: () => ({ continue: async () => ({
      attempt: exporting ? 3 : null, stage: exporting ? 'export' : 'idle', nextInMs: exporting ? 0 : null, sourcePaused: exporting,
    }) }),
  } };
  class FixtureClock extends DeploymentClock {
    protected override async tick(): Promise<TickReport> {
      ticks++;
      return { nextWakeMs: null, jobs: [] } as unknown as TickReport;
    }
  }
  const clock = new FixtureClock(held.ctx as never, env as never);
  Object.assign(clock, { ctx: held.ctx, env });
  expect(await clock.wake()).toMatchObject({ ticked: false, heldBy: 'recovery_export' });
  expect({ ticks, reads }).toEqual({ ticks: 0, reads: 0 });
  exporting = false;
  expect(await clock.wake()).toMatchObject({ ticked: true });
  expect({ ticks, reads }).toEqual({ ticks: 1, reads: 0 });
});

it('keeps its cadence while the platform discards the object between wakes, and runs everything after a failure or an update', async () => {
  const held = state(), f = sqliteEnv(), realNow = Date.now, minute = WAKE_INTERVALS.activeMs;
  let now = realNow(), fails = false, runs = 0;
  class Clock extends DeploymentClock {
    protected override clockEnv() { return f.serverEnv; }
    protected override async tick(at: number): Promise<TickReport> {
      if (fails) throw new Error('fixture tick failure');
      return super.tick(at);
    }
  }
  const built = (): Clock => Object.assign(new Clock(held.ctx as never, {} as never), { ctx: held.ctx, env: {} });
  /** Whether an alarm closes a run that stopped answering, which only a wake that runs every job due does. */
  const closesRun = async (clock = built()) => {
    const id = `run_${runs += 1}`;
    f.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,run_context) VALUES('proj_1',?,'myco-agent','digest','running',?,'{\"timeoutSeconds\":60}')", [id, now - 86_400_000]);
    await clock.alarm();
    return (f.sqlite.query('SELECT status FROM agent_runs WHERE id=?').get(id) as { status: string }).status === 'failed';
  };
  Date.now = () => now;
  try {
    f.sqlite.run("INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','a','built-in',1,1)");
    f.sqlite.run("INSERT OR REPLACE INTO schema_meta(key,value) VALUES('last_request_at',?)", [String(now)]);
    const start = now;
    expect(await closesRun()).toBe(true);
    now += minute / 2;
    expect([await closesRun(), held.alarm()]).toEqual([false, start + minute]);
    now = held.alarm()!;
    expect([await closesRun(), held.alarm()]).toEqual([true, now + minute]);

    // The retry comes within the minute, on an object built again and on one that stayed.
    for (const retried of [() => built(), (failed: Clock) => failed]) {
      const clock = built();
      now += 1_000;
      fails = true;
      expect(await closesRun(clock)).toBe(false);
      fails = false;
      now = held.alarm()!;
      expect(await closesRun(retried(clock))).toBe(true);
    }

    now += 1_000;
    await held.ctx.storage.put('tick-pacer', { ...await held.ctx.storage.get<object>('tick-pacer'), release: 'another' });
    expect(await closesRun()).toBe(true);

    // The cron floor also runs housekeeping that rests because it found nothing to do.
    f.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at) VALUES('proj_1','run_old','myco-agent','digest','completed',1,1)");
    const oldRunKept = () => f.sqlite.query("SELECT 1 FROM agent_runs WHERE id='run_old'").get() !== null;
    now += minute;
    await built().alarm();
    expect(oldRunKept()).toBe(true);
    await built().wake();
    expect(oldRunKept()).toBe(false);

    // Work asked for while the server sleeps is taken by the alarm it set, also on an object built since.
    f.sqlite.run("UPDATE schema_meta SET value=? WHERE key='last_request_at'", [String(now - POWER_THRESHOLDS.sleepMs)]);
    f.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','unwanted','m','t',1,1)");
    await built().wake();
    const asleep = now;
    expect(held.alarm()).toBe(asleep + WAKE_INTERVALS.sleepMs);
    now += 1_000;
    await tombstoneSession(f.serverEnv, { projectId: 'proj_1' }, 'unwanted', 'mem_machine_1', now);
    await built().ensure();
    while (f.sqlite.query("SELECT 1 FROM session_deletion_jobs WHERE state='running'").get() !== null && now < asleep + WAKE_INTERVALS.sleepMs) {
      now = held.alarm()!;
      await built().alarm();
    }
    expect(now - asleep).toBeLessThan(minute);
  } finally { Date.now = realNow; f.sqlite.close(); }
});
