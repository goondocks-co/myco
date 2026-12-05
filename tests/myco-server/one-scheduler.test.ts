import { describe, expect, it } from 'bun:test';
import { declaredScheduleFor, TASK_SCHEDULE, WAKE_CONTINUATIONS } from '@myco-server-worker/core/jobs.js';
import {
  ACCELERATORS,
  PRE_CONDITIONS,
  scheduledTasks,
} from '@myco-server-worker/core/schedule-rules.js';
import { admissionForTask, runTimeoutForTask, taskTools } from '@myco-server-worker/core/task-catalogue.js';
import { prepareDispatch } from '@myco-server-worker/core/harness.js';
import { CONTINUATION_IMPLEMENTATIONS } from '@myco-server-worker/platform/cloudflare/deployment-clock.js';
import { sqliteEnv, withHarness } from './helpers/fixtures.js';

describe('the registry of scheduled work', () => {

  it('registers every precondition and accelerator a declared schedule names, so a misspelling is refused rather than skipped every wake', () => {
    for (const [task, schedule] of Object.entries(TASK_SCHEDULE)) {
      if (schedule === null) continue;
      if (schedule.preCondition !== undefined) {
        expect({ task, condition: schedule.preCondition, registered: Object.hasOwn(PRE_CONDITIONS, schedule.preCondition) })
          .toEqual({ task, condition: schedule.preCondition, registered: true });
      }
      if (schedule.accelerator !== undefined) {
        expect({ task, accelerator: schedule.accelerator.name, registered: Object.hasOwn(ACCELERATORS, schedule.accelerator.name) })
          .toEqual({ task, accelerator: schedule.accelerator.name, registered: true });
      }
    }
  });

  it('answers no schedule for a name inherited from Object.prototype, so a settings string cannot read as a declaration', () => {
    for (const name of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']) {
      expect({ name, schedule: declaredScheduleFor(name) }).toEqual({ name, schedule: null });
    }
  });

  it('names every task in a grammar the ceiling episode id can join on', () => {
    // The skipped row's id joins the Project, the task and the instant that
    // filled the window with `_`; a task name carrying one would make that join
    // ambiguous to read back.
    for (const task of Object.keys(TASK_SCHEDULE)) expect({ task, named: /^[a-z][a-z0-9-]*$/.test(task) }).toEqual({ task, named: true });
  });

  it('gives every scheduled task a cadence and a depth, and a ceiling to every task an owner can ask for again', () => {
    for (const { task, schedule } of scheduledTasks(Object.fromEntries(Object.keys(TASK_SCHEDULE).map((t) => [t, { schedule: { enabled: true } }])))) {
      expect({ task, cadence: schedule.intervalSeconds > 0, depth: schedule.runIn.length > 0, ceiling: typeof schedule.maxRunsPerDay })
        .toEqual({ task, cadence: true, depth: true, ceiling: 'number' });
    }
  });
});

describe('the continuations a wake runs before it reads storage', () => {
  it('declares each one, and implements exactly what it declares', () => {
    const declared = WAKE_CONTINUATIONS.map((continuation) => continuation.name).sort();
    expect(declared).toEqual(Object.keys(CONTINUATION_IMPLEMENTATIONS).sort());
    expect(declared.length).toBeGreaterThan(0);
  });

  it('states for each what it advances and what it may never do', () => {
    for (const continuation of WAKE_CONTINUATIONS) {
      expect(continuation.advances.length).toBeGreaterThan(20);
      for (const forbidden of ['admit', 'cadence', 'tick', 'dispatch']) expect(continuation.never).toContain(forbidden);
    }
  });
});

describe('a task name the Deployment does not serve', () => {
  // Inherited property names are valid strings in a dispatch body.
  const inherited = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf'];

  it('refuses a dispatch named after an inherited member at the unknown-task guard', async () => {
    const e = sqliteEnv();
    const env = withHarness(() => e.serverEnv, { launch: async () => {} });
    e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'p', ?)`, [Date.now()]);
    for (const name of inherited) {
      const outcome = await prepareDispatch(env, name, 'proj_1');
      expect({ name, ok: outcome.ok, refusal: outcome.ok ? null : outcome.refusal }).toEqual({ name, ok: false, refusal: 'unknown_task' });
    }
    // Declared tasks pass the unknown-task guard.
    const served = await prepareDispatch(env, 'extract-curate', 'proj_1');
    expect(served.ok ? 'admitted' : served.refusal).not.toBe('unknown_task');
  });

  it('serves no gate, no tools and no budget for one', () => {
    for (const name of inherited) {
      expect({ name, gate: admissionForTask(name), tools: taskTools(name), budget: runTimeoutForTask(name) })
        .toEqual({ name, gate: null, tools: [], budget: null });
    }
  });
});
