import { CAPABILITY_HOLDS, loginHoldFailure } from '@goondocks/myco-shared/run-holds';
import type { QueueReason } from '@goondocks/myco-shared/runner-fleet';
import { activeProjects } from '../../../db/runs/now.js';
import { untakenWork } from '../../../read/untaken-work.js';
import { capabilityHolds } from '../../../read/work.js';
import { lastWorkerContactAt } from '../../worker-contacts.js';
import { REPAIR_CHANCE_MS, type Declared } from '../contract.js';

/** How long a run may wait for a worker capability no worker reports before it needs someone. */
export const CAPABILITY_HOLD_MS = 30 * 60_000;

/** A machine that is busy, starting or updating, and a limit of the server's own, end by themselves. */
const PASSES_BY_ITSELF: ReadonlySet<QueueReason> = new Set(['capacity', 'settling', 'updating', 'dispatch_ceiling', 'admission_building', 'queue_building']);
/** Nothing is known to keep a machine from the work, so its next check should take it. */
const SHOULD_BE_TAKEN: ReadonlySet<QueueReason> = new Set(['ready', 'unavailable']);
/** What only a machine that is there, running and approved ends; any other reason lies with the agents and logins on it. */
const NEEDS_A_RUNNER: ReadonlySet<QueueReason> = new Set(['no_runner', 'paused', 'registration']);

const limitReached = (reason: string): boolean => loginHoldFailure(reason) === 'usage_limit';

/** Machines that run Myco's work, and the agents they run it with. */
export const RUNNER_SIGNALS: Declared<'runs_held_for_capability' | 'work_untaken' | 'agent_work_stopped' | 'agent_took_over'> = {
  runs_held_for_capability: {
    about: ['capability'],
    check: async ({ env, now }) => (await capabilityHolds(env.db, CAPABILITY_HOLDS, now - CAPABILITY_HOLD_MS))
      .map(({ capability, runs, since }) => ({ capability, runs, since })),
    affects: 'runners', tone: 'warn',
    step: 'provide_runner',
  },
  /** Work that is due and no machine takes, queued or not. Where no agent can run it, that signal says so instead. */
  work_untaken: {
    about: ['reason'],
    async check({ env, work, agents }) {
      const stopped = new Set((await agents()).stopped.flatMap(({ tasks }) => tasks));
      const waiting = (await untakenWork(env, await activeProjects(env.db), work)).filter(({ task, reason }) => !PASSES_BY_ITSELF.has(reason) && !stopped.has(task));
      if (waiting.length === 0) return [];
      const lastContactAt = await lastWorkerContactAt(env.db);
      return [...new Set(waiting.map(({ reason }) => reason))].map((reason) => {
        const held = waiting.filter((due) => due.reason === reason);
        return { reason, tasks: [...new Set(held.map(({ task }) => task))], projects: new Set(held.map(({ projectId }) => projectId)).size, since: Math.min(...held.map(({ since }) => since)), lastContactAt };
      });
    },
    affects: 'runners', tone: ({ reason }) => reason === 'no_runner' ? 'bad' : 'warn', stops: ({ reason }) => reason === 'no_runner',
    repair: { since: ({ reason, since }) => SHOULD_BE_TAKEN.has(reason) ? since : null, lastsMs: REPAIR_CHANCE_MS },
    step: ({ reason }) => SHOULD_BE_TAKEN.has(reason) ? 'report_fault' : NEEDS_A_RUNNER.has(reason) ? 'provide_runner' : reason === 'server_behind' ? 'match_versions' : 'choose_agents',
  },
  agent_work_stopped: {
    about: ['tasks'],
    check: async ({ agents }) => (await agents()).stopped,
    affects: 'runners', tone: 'bad',
    step: 'choose_agents',
  },
  /** Work goes on with a later agent. A usage limit ends by itself and the work moves back; any other reason stays until a person has fixed it. */
  agent_took_over: {
    about: ['runnerId', 'fromEntry', 'toEntry', 'reason'], keeps: ['from', 'to', 'since'],
    check: async ({ agents }) => (await agents()).tookOver,
    affects: 'runners', tone: ({ reason }) => limitReached(reason) ? 'info' : 'warn',
    step: ({ reason }) => limitReached(reason) ? null : 'choose_agents',
    leave: { worse: ({ since }, was) => since !== null && (was.since == null || since > was.since) },
  },
};
