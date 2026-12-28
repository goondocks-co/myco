/**
 * Wake policy: the state resolution and the jobs each depth admits.
 */
import { describe, expect, it } from 'bun:test';
import { resolvePowerState, type PowerAssertion } from '@myco-server-worker/core/power.js';
import { jobsDueAt, SCHEDULE_JOB, SERVER_JOBS, STAGING_RETENTION_JOB } from '@myco-server-worker/core/jobs.js';

const THRESHOLDS = { idleMs: 60_000, sleepMs: 300_000, deepSleepMs: 3_600_000 };
const hold = (name: string, over: Partial<PowerAssertion> = {}): PowerAssertion =>
  ({ name, maxDepth: 'deep_sleep', ...over });

describe('stay-awake wins a conflict', () => {

  // The shallowest cap is declared FIRST, so a resolver that simply kept the
  // last one it saw would answer `sleep` and name the wrong holder.
  it('takes the shallowest cap when several apply, whatever order they arrive in', () => {
    const r = resolvePowerState(3_600_000, THRESHOLDS, [
      hold('shallowest', { maxDepth: 'idle' }),
      hold('deeper', { maxDepth: 'sleep' }),
    ]);
    expect(r).toEqual({ state: 'idle', heldBy: 'shallowest' });
  });
});

describe('what runs at each depth', () => {

  it('runs nothing at all in deep sleep', () => {
    expect(jobsDueAt('deep_sleep', 'clock')).toEqual([]);
    expect(jobsDueAt('deep_sleep', 'request')).toEqual([]);
  });

  it('runs a clock-owned job on the target\'s own clock alone: a tick an owner requests never drains stored objects or starts a backup', () => {
    const owned = SERVER_JOBS.filter((j) => j.wake === 'clock').map((j) => j.name);
    expect(owned).toEqual([SCHEDULE_JOB, STAGING_RETENTION_JOB, 'object-release-drain', 'database-optimize', 'database-integrity-check']);
    for (const state of ['active', 'idle', 'sleep'] as const) {
      expect(jobsDueAt(state, 'request').map((j) => j.name).filter((name) => owned.includes(name))).toEqual([]);
      expect(jobsDueAt(state, 'clock').map((j) => j.name)).toEqual(expect.arrayContaining(owned));
    }
  });
});
