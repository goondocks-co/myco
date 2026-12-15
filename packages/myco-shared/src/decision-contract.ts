import * as z from 'zod/mini';
import { unknownValue, wordSchema, type Decoded } from './contract.js';
import { decisionHold, decisionProvider, decisionStanding, decisionUse } from './vocabulary.js';

/** A received object keeps unfamiliar words and fields; a sent one refuses them. */
function decisionState<Other extends z.ZodMiniType = never>(other?: Other) {
  const object = other ? z.object : z.strictObject;
  const member = wordSchema(other);
  const provider = object({
    id: member(decisionProvider.values),
    label: z.string(),
    /** The exact model asked, with its version where the provider publishes one. */
    model: z.string(),
    standing: member(decisionStanding.values),
    /** `retryAt` is when the next question asks this provider again; null where only a changed key ends the hold. */
    hold: z.nullable(object({ reason: member(decisionHold.values), since: z.nullable(z.number()), retryAt: z.nullable(z.number()) })),
    sends: z.string(),
  });
  const threshold = object({
    use: member(decisionUse.values), provider: member(decisionProvider.values), model: z.string(),
    itemsPerRequest: z.number(), threshold: z.number(),
    /** Whether anything in this release acts on it. */
    inUse: z.boolean(),
  });
  const spend = object({
    use: member(decisionUse.values), provider: member(decisionProvider.values), model: z.string(),
    requests: z.number(), items: z.number(), inputTokens: z.number(), costUsd: z.number(),
    /** Requests whose answer named no usage, so their cost is not in `costUsd`. */
    unmeasured: z.number(),
  });
  return object({
    /** The provider the next question goes to, or null where none answers. */
    answering: z.nullable(member(decisionProvider.values)),
    why: z.string(),
    providers: z.array(provider),
    thresholds: z.array(threshold),
    spend: object({ since: z.number(), rows: z.array(spend) }),
  });
}

export const decisionContract = { options: z.object({}), answer: decisionState() };
export const receivedDecisionState = decisionState(unknownValue);
export type DecisionState = Decoded<typeof decisionContract.answer>;
export type ReceivedDecisionState = Decoded<typeof receivedDecisionState>;
