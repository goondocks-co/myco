import { DecisionUnavailable } from '../../core/decision/provider.js';
import { DECISION_MODELS, type DecisionRequest } from '../../core/decision/questions.js';
import { workersAiFailure } from '../../core/embedding/provider.js';
import type { ServerEnv } from '../../core/adapters.js';

const CLEF = '@cf/cloudflare/clef';

export interface DecisionBinding {
  run(model: string, input: DecisionRequest & { model: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
}

/** The Workers AI binding asking Clef one request. */
export function cloudflareDecisionModel(ai: DecisionBinding): NonNullable<ServerEnv['includedDecisionModel']> {
  return async (request, signal) => {
    try { return await ai.run(CLEF, { model: DECISION_MODELS.clef.model, ...request.body }, { signal }); }
    catch (error) { throw new DecisionUnavailable(workersAiFailure(error, signal.aborted, Date.now())); }
  };
}
