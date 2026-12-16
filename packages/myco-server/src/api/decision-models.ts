import { decisionContract } from '@goondocks/myco-shared/decision-contract';
import { deploymentOperation } from '../auth/operation-handler.js';
import { ok } from './scope.js';

/** `GET /api/decision-models`: which decision model answers and why, for an admin. */
export const decisionStateOperation = deploymentOperation('decisionState', () => undefined, ok, { answerSchema: decisionContract.answer });
