import { decisionContract } from '@goondocks/myco-shared/decision-contract';
import { readDecisionState } from '../core/decision/decisions.js';
import { ownerOperation } from './operation.js';

/** `GET /api/decision-models`: which decision model answers and why, for an admin. */
export const decisionStateOperation = ownerOperation(decisionContract.answer, {})(
  async () => ({}),
  (env, ctx) => readDecisionState(env, ctx.now),
);
