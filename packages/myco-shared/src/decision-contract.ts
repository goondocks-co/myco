import * as z from 'zod/mini';
import { unknownValue, wordSchema, type Decoded } from './contract.js';
import { decisionHold, decisionProvider, decisionStanding, decisionUnanswered, decisionUse, decisionVerdict } from './vocabulary.js';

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
    /** `retryAt` is the time after which one question asks this provider again; null where only a changed key ends the hold. */
    hold: z.nullable(object({ reason: member(decisionHold.values), since: z.nullable(z.number()), retryAt: z.nullable(z.number()) })),
    sends: z.string(),
  });
  const threshold = object({
    use: member(decisionUse.values), provider: member(decisionProvider.values), model: z.string(),
    itemsPerRequest: z.number(),
    /** How many requests were open at once when it was measured. */
    requestsAtOnce: z.number(),
    threshold: z.number(),
    /** Whether anything in this release acts on it. */
    inUse: z.boolean(),
  });
  const spend = object({
    use: member(decisionUse.values), provider: member(decisionProvider.values), model: z.string(),
    /** Every request sent and the items it asked about, whatever came back. */
    requests: z.number(), items: z.number(), inputTokens: z.number(), costUsd: z.number(),
    /** Requests whose answer named no usage, so their cost is not in `costUsd`. */
    unmeasured: z.number(),
  });
  return object({
    /** The provider that answers questions now, or null where none does. */
    answering: z.nullable(member(decisionProvider.values)),
    /** The held provider whose retry time has come: the next question asks it once, and `answering` stays until it answers. */
    askedAgain: z.nullable(member(decisionProvider.values)),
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

/** The decisions Myco made, newest first, with what a person said of each. */
function savedDecisions(object: typeof z.object | typeof z.strictObject) {
  const item = object({
    kind: z.enum(['session', 'plan', 'spore', 'card', 'chunk']), id: z.string(), title: z.nullable(z.string()),
    /** Its place before the decision, from 0. */
    was: z.int(), likely: z.number(),
    /** A prompt's note: whether the prompt was given it. */
    attached: z.optional(z.boolean()),
  });
  const decision = object({
    id: z.string(), projectId: z.string(), at: z.number(), use: z.enum(decisionUse.values), provider: z.enum(decisionProvider.values), model: z.string(),
    /** Whether it changed what came first, found a spore already there, or gave a prompt a note. */
    acted: z.boolean(),
    /** A search's question, the spore being saved and its line now, or how a prompt opens and the turn it is in, while that is held. */
    about: object({ spore: z.nullable(z.string()), turn: z.optional(object({ session: z.string(), prompt: z.string() })), text: z.nullable(z.string()) }),
    items: z.array(item),
    verdict: z.nullable(z.enum(decisionVerdict.values)),
    /** For a wrong one, the place in `items` that should have come first, or -1 for none of them. */
    pick: z.nullable(z.int()),
  });
  return object({
    decisions: z.array(decision),
    /** What to send as `before` for the next page, or null at the end. */
    before: z.nullable(z.string()),
    /** What was decided in the last 24 hours. */
    today: z.array(object({ use: z.enum(decisionUse.values), made: z.int(), acted: z.int() })),
    /** How often each model's own decisions were called right. */
    agreement: z.array(object({ provider: z.enum(decisionProvider.values), model: z.string(), right: z.int(), answered: z.int() })),
  });
}

export const savedDecisionsContract = savedDecisions(z.strictObject);
export const savedDecisionsReader = savedDecisions(z.object);
export type SavedDecisions = Decoded<typeof savedDecisionsContract>;
export type SavedDecision = SavedDecisions['decisions'][number];
export const DECISION_PAGE = 20;

/** Some of the answered decisions asked again of one provider; `before` continues them, and `unanswered` says why it stopped. */
export const decisionComparisonContract = z.strictObject({
  model: z.string(), asked: z.int(),
  /** How many of those it got as the person said, and how many the model that made them did. */
  right: z.int(), wasRight: z.int(),
  unanswered: z.nullable(z.enum(decisionUnanswered.values)), before: z.nullable(z.string()),
});
export type DecisionComparison = Decoded<typeof decisionComparisonContract>;
