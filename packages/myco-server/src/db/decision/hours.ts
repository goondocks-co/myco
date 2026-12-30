import type { DecisionProvider, DecisionUse } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { pickedRows, read, rows, write } from '../index.js';

const addHour = write<[hour: number, use: DecisionUse, provider: DecisionProvider, model: string, requests: number, items: number, inputTokens: number, costUsd: number, unmeasured: number]>({
  name: 'decision.addHour',
  sql: `INSERT INTO decision_hour(hour,decision_use,provider,model,requests,items,input_tokens,cost_usd,unmeasured) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
    ON CONFLICT(hour,decision_use,provider,model) DO UPDATE SET requests=requests+excluded.requests,items=items+excluded.items,
      input_tokens=input_tokens+excluded.input_tokens,cost_usd=cost_usd+excluded.cost_usd,unmeasured=unmeasured+excluded.unmeasured`,
});

export interface DecisionSpend { requests: number; items: number; inputTokens: number; costUsd: number; unmeasured: number }

/** Adds what one question's answered requests used to its hour. */
export const addDecisionSpend = (hour: number, use: DecisionUse, provider: DecisionProvider, model: string, spent: DecisionSpend) =>
  addHour.bind(hour, use, provider, model, spent.requests, spent.items, spent.inputTokens, spent.costUsd, spent.unmeasured);

const spendSince = read<[since: number], { use: DecisionUse; provider: DecisionProvider; model: string } & DecisionSpend>({
  name: 'decision.spendSince',
  sql: `SELECT decision_use AS use,provider,model,SUM(requests) AS requests,SUM(items) AS items,SUM(input_tokens) AS inputTokens,
    SUM(cost_usd) AS costUsd,SUM(unmeasured) AS unmeasured FROM decision_hour WHERE hour>=?1 GROUP BY decision_use,provider,model ORDER BY decision_use,provider,model`,
});
export const decisionSpendSince = (db: RelationalStore, since: number) => rows(db, spendSince.bind(since));

const unanswered = read<[hour: number, provider: DecisionProvider, model: string], { requests: number }>({
  name: 'decision.unansweredThroughout',
  sql: 'SELECT SUM(requests) AS requests FROM decision_hour WHERE hour=?1 AND provider=?2 AND model=?3 HAVING SUM(requests)=SUM(unmeasured)',
});
/** How many requests this model was sent in the hour, where it answered none of them; 0 where it answered any. */
export const requestsNeverAnswered = async (db: RelationalStore, hour: number, provider: DecisionProvider, model: string): Promise<number> =>
  (await rows(db, unanswered.bind(hour, provider, model)))[0]?.requests ?? 0;

const expired = write<[before: number, limit: number], { gone: number }>({ name: 'decision.pruneHours', sql: `DELETE FROM decision_hour WHERE ${pickedRows('decision_hour', ['hour', 'decision_use', 'provider', 'model'],
  'SELECT hour,decision_use,provider,model FROM decision_hour WHERE hour<?1 ORDER BY hour LIMIT ?2')} RETURNING 1 AS gone` });

/** Up to `limit` hour rows from before the whole hour `boundary`, oldest first. */
export const pruneDecisionHours = (boundary: number, limit: number) => expired.bind(boundary, limit);
