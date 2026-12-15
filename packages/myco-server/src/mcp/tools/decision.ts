import { decisionContract } from '@goondocks/myco-shared/decision-contract';
import { readDecisionState } from '../../core/decision/decisions.js';
import { toolOperation } from '../operation.js';

/** `myco_cortex` op "decision_models", for an administrator: the state Settings shows. */
export const decisionStateTool = toolOperation(decisionContract.options, decisionContract.answer, {})(async () => ({ input: {} }), (_input, { env, now }) => readDecisionState(env, now));
