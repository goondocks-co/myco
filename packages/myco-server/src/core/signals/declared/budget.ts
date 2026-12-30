import { budgetHeld } from '@goondocks/myco-shared/budget-status';
import { readBudgetStatus } from '../../../db/runs/budget.js';
import type { Declared } from '../contract.js';

/** What the daily budget for Myco's own work holds back. */
export const BUDGET_SIGNALS: Declared<'budget_reached' | 'budget_holds_work'> = {
  /** People chose the limit, and work goes on by itself as earlier spending leaves the window. */
  budget_reached: {
    async check({ env, now, work }) {
      const { active, state, automaticUsd, manualUsd, dailyUsd } = await readBudgetStatus(env.db, now, await work.budget());
      if (!active || state === 'building' || automaticUsd === null) return [];
      const spentUsd = automaticUsd + (manualUsd ?? 0);
      return spentUsd >= dailyUsd ? [{ spentUsd, dailyUsd }] : [];
    },
    affects: 'budget', tone: 'warn',
  },
  budget_holds_work: {
    async check({ work }) {
      const { active, dailyUsd, ...holds } = await work.budget();
      const held = active ? budgetHeld(holds) : [];
      return [...new Map(held.map(({ task, reason, requiredUsd }) => [`${task}:${reason}`, { task, reason, requiredUsd, dailyUsd }])).values()];
    },
    affects: 'budget', tone: ({ reason }) => reason === 'budget_too_small' ? 'warn' : 'info',
    step: ({ reason }) => reason === 'budget_too_small' ? 'raise_budget' : null,
  },
};
