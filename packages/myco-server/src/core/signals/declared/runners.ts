import { CAPABILITY_HOLDS, loginHoldFailure } from '@goondocks/myco-shared/run-holds';
import { capabilityHolds, runsAwaitingWorker } from '../../../read/work.js';
import { CONTACT_RECENT_MS, lastWorkerContactAt } from '../../worker-contacts.js';
import { RUNTIME_SERVED_TASKS } from '../../worker-selection.js';
import type { Declared } from '../contract.js';

/** How long a run may wait for a worker capability no worker reports before it needs someone. */
export const CAPABILITY_HOLD_MS = 30 * 60_000;

const limitReached = (reason: string): boolean => loginHoldFailure(reason) === 'usage_limit';

/** Machines that run Myco's work, and the agents they run it with. */
export const RUNNER_SIGNALS: Declared<'runs_held_for_capability' | 'no_worker' | 'agent_work_stopped' | 'agent_took_over'> = {
  runs_held_for_capability: {
    check: async ({ env, now }) => (await capabilityHolds(env.db, CAPABILITY_HOLDS, now - CAPABILITY_HOLD_MS))
      .map(({ capability, runs, since }) => ({ capability, runs, since })),
    affects: 'runners', tone: 'warn',
    step: 'provide_runner',
  },
  /** Runs are queued for a worker and none has been heard from lately. */
  no_worker: {
    async check({ env, now }) {
      const waiting = await runsAwaitingWorker(env.db, RUNTIME_SERVED_TASKS);
      if (waiting.runs === 0) return [];
      const lastContactAt = await lastWorkerContactAt(env.db);
      const heard = lastContactAt !== null && now - lastContactAt <= CONTACT_RECENT_MS;
      return heard ? [] : [{ runs: waiting.runs, since: waiting.since, lastContactAt }];
    },
    affects: 'runners', tone: 'bad',
    step: 'provide_runner',
  },
  agent_work_stopped: {
    check: async ({ agents }) => (await agents()).stopped,
    affects: 'runners', tone: 'bad',
    step: 'choose_agents',
  },
  /** Work goes on with a later agent. A usage limit ends by itself and the work moves back; any other reason stays until a person has fixed it. */
  agent_took_over: {
    check: async ({ agents }) => (await agents()).tookOver,
    affects: 'runners', tone: ({ reason }) => limitReached(reason) ? 'info' : 'warn',
    step: ({ reason }) => limitReached(reason) ? null : 'choose_agents',
  },
};
