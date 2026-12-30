import { budgetHeld } from '@goondocks/myco-shared/budget-status';
import { readBudgetStatus } from '../../../db/runs/budget.js';
import type { Declared } from '../contract.js';

/** What the daily budget for Myco's own work holds back. */
export const BUDGET_SIGNALS: Declared<'budget_reached' | 'budget_holds_work'> = {
  /** People chose the limit, and work goes on by itself as earlier spending leaves the window. */
  budget_reached: {
    about: [],
    async check({ env, now, work }) {
      const { active, state, automaticUsd, manualUsd, dailyUsd } = await readBudgetStatus(env.db, now, await work.budget());
      if (!active || state === 'building' || automaticUsd === null) return [];
      const spentUsd = automaticUsd + (manualUsd ?? 0);
      return spentUsd >= dailyUsd ? [{ spentUsd, dailyUsd }] : [];
    },
    affects: 'budget', tone: 'warn',
  },
  budget_holds_work: {
    about: ['task', 'reason'], keeps: ['dailyUsd', 'requiredUsd'],
    async check({ work }) {
      const { active, dailyUsd, ...holds } = await work.budget();
      const held = active ? budgetHeld(holds) : [];
      // One for each task and reason, with the most any of its runs needs, so a budget raised to it lets them all go.
      const most = new Map<string, typeof held[number]>();
      for (const hold of held) {
        const key = `${hold.task}:${hold.reason}`, known = most.get(key);
        if (known === undefined || (hold.requiredUsd ?? 0) > (known.requiredUsd ?? 0)) most.set(key, hold);
      }
      return [...most.values()].map(({ task, reason, requiredUsd }) => ({ task, reason, requiredUsd, dailyUsd }));
    },
    affects: 'budget', tone: ({ reason }) => reason === 'budget_too_small' ? 'warn' : 'info',
    step: ({ reason }) => reason === 'budget_too_small' ? 'raise_budget' : null,
    leave: { worse: ({ dailyUsd, requiredUsd }, was) => dailyUsd < was.dailyUsd! || (requiredUsd ?? 0) > (was.requiredUsd ?? 0) },
  },
};
