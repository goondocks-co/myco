/**
 * Gate: one scheduler, and it is the wake tick.
 *
 * Two halves, both read from the source rather than asserted in prose:
 *
 *   REGISTRY — every scheduled Deployment task is declared in `core/jobs.ts`.
 *   The tick's own jobs and the tasks the clock dispatches are two tables in
 *   one file, and the clock can dispatch nothing the file does not declare.
 *
 *   NO SECOND SCHEDULER — a timer, an alarm, or a cron handler appears only in
 *   the wake path, and the tick is the only caller of the clock. A module that
 *   armed its own timer would be a second scheduler nobody reads the registry
 *   for, and the failure would be silent: work would simply happen twice, or at
 *   a cadence no ledger row names.
 *
 * Static source scan over `packages/myco-server/src` plus the registry's own
 * exports — no wake, no boot.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { codeOf, filesUnder } from '../../helpers/import-closure.ts';
import { SERVER_JOBS, DEFERRED_JOBS, TASK_SCHEDULE } from '@myco-server-worker/core/jobs.js';
import { scheduledTasks } from '@myco-server-worker/core/schedule-rules.js';

const WORKER = join(import.meta.dir, '../../../packages/myco-server/');

const SRC = join(WORKER, 'src');

const REGISTRY = join(SRC, 'core', 'jobs.ts');

const WAKE_MECHANISMS: ReadonlyArray<{ what: string; pattern: RegExp; allowed: readonly string[] }> = [
  // Shared server code uses no globalThis access or sleep outside the wake loop. A deadline's timer starts nothing and ends with its work.
  { what: 'a process timer', pattern: /\b(setInterval|setTimeout|setImmediate|globalThis)\b|Bun\.sleep|scheduler\.wait/, allowed: ['core/deadline.ts', 'platform/bun/wake-loop.ts'] },
  { what: 'a deadline its work cannot end', pattern: /AbortSignal\.timeout/, allowed: [] },
  { what: 'a hosted alarm', pattern: /\b(setAlarm|getAlarm|deleteAlarm)\b/, allowed: ['platform/cloudflare/deployment-clock.ts'] },
  { what: 'a cron handler', pattern: /\bexport async function scheduled\b/, allowed: ['entry/cloudflare.ts'] },
  { what: 'the tick itself', pattern: /\brunTick\s*\(/, allowed: ['core/tick.ts', 'core/server-administration.ts', 'platform/bun/wake.ts', 'platform/cloudflare/deployment-clock.ts'] },
  { what: "the clock's pass over every Project", pattern: /\brunScheduledTasks\s*\(/, allowed: ['core/tick.ts', 'core/scheduled-tasks.ts'] },
  { what: 'a dispatch attributed to the clock', pattern: /\bactor:\s*CLOCK_ACTOR\b/, allowed: ['core/scheduled-tasks.ts'] },
];

describe('the registry of scheduled work', () => {
  it('declares every task the clock can dispatch, and every tick job, in one file', () => {
    const registry = readFileSync(REGISTRY, 'utf8');
    expect(registry).toContain('export const TASK_SCHEDULE');
    expect(registry).toContain('export const SERVER_JOBS');

    // Every name the clock could reach this wake — under any owner override —
    // is a key of the declared table, and the table lives in the registry.
    const declared = Object.keys(TASK_SCHEDULE);
    const every = new Set([
      ...scheduledTasks().map((t) => t.task),
      ...scheduledTasks(Object.fromEntries(declared.map((task) => [task, { schedule: { enabled: true } }]))).map((t) => t.task),
    ]);
    for (const task of every) expect({ task, declared: declared.includes(task) }).toEqual({ task, declared: true });
    for (const task of declared) {
      const line = new RegExp(`^\\s+(\\[MAP_TASK\\]|'${task}'):`, 'm');
      expect({ task, inRegistry: line.test(registry) }).toEqual({ task, inRegistry: true });
    }
    for (const job of [...SERVER_JOBS, ...DEFERRED_JOBS]) {
      expect({ job: job.name, inRegistry: registry.includes(`'${job.name}'`) }).toEqual({ job: job.name, inRegistry: true });
    }
  });
});

describe('nothing schedules Deployment work outside the wake', () => {
  const sources = filesUnder(SRC).filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file: relative(SRC, file).split('\\').join('/'), text: codeOf(readFileSync(file, 'utf8'), file) }));

  for (const mechanism of WAKE_MECHANISMS) {
    it(`names ${mechanism.what} only in ${mechanism.allowed.join(', ') || 'no file'}`, () => {
      const found = sources.filter((s) => mechanism.pattern.test(s.text)).map((s) => s.file);
      expect(found.filter((f) => !mechanism.allowed.includes(f))).toEqual([]);
      // Each allowance is load-bearing: an allowed file that stopped expressing
      // the mechanism means the wake path moved and the gate is reading nothing.
      expect(found.sort()).toEqual([...mechanism.allowed].sort());
    });
  }

  it('keeps one cron floor, declared once, delegating to the clock', () => {
    const wrangler = readFileSync(join(WORKER, 'wrangler.toml'), 'utf8');
    const declarations = [...wrangler.matchAll(/^crons = \[(.*)\]$/gm)].map((m) => m[1]);
    expect(declarations).toHaveLength(1);
    // One expression, not a second cadence beside it: the floor recovers a
    // Deployment holding no alarm, and the alarm is what sets the cadence.
    expect(declarations[0].split(',').map((s) => s.trim()).filter((s) => s.length > 0)).toHaveLength(1);
    expect(readFileSync(join(SRC, 'entry', 'cloudflare.ts'), 'utf8')).toContain('return wakeClock(bindings);');
  });
});
