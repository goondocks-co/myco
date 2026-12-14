import * as z from 'zod/mini';
import { unknownValue, wordSchema } from './contract.js';
import {
  limitBounds, queryBounds, RELEASE_CONFIDENCE, RELEASE_STATES, SEARCH_ACROSS_MODES, SEARCH_ANSWER_MODES,
  SEARCH_COVERAGE_STATES, SEARCH_DOCUMENT_KINDS, SEARCH_FALLBACKS, SEARCH_FILTER_TYPES, SEARCH_MATCHES,
  SEARCH_MODES, SEARCH_ORDERS, SEARCH_PENDING_STATES, SEARCH_TYPES,
} from './search-types.js';

const query = z.string().check(z.minLength(queryBounds.minLength), z.maxLength(queryBounds.maxLength));
const limit = z.int().check(z.minimum(limitBounds.minimum), z.maximum(limitBounds.maximum));
const epoch = z.number().check(z.nonnegative());

const releaseFilter = wordSchema(unknownValue);
const options = z.object({
  query,
  type: z.optional(z.enum(SEARCH_FILTER_TYPES)),
  mode: z.optional(z.enum(SEARCH_MODES)),
  match: z.optional(z.enum(SEARCH_MATCHES)),
  order: z.optional(z.enum(SEARCH_ORDERS)),
  limit: z.optional(limit),
  status: z.optional(z.string()),
  session_id: z.optional(z.string()),
  observation_type: z.optional(z.string()),
  release_state: z.optional(releaseFilter(RELEASE_STATES)),
  release_confidence: z.optional(releaseFilter(RELEASE_CONFIDENCE)),
  since: z.optional(epoch),
  until: z.optional(epoch),
  agent: z.optional(z.string()),
  branch: z.optional(z.string()),
  cursor: z.optional(z.string()),
});

/** Sent objects reject extra fields in contract checks. Readers tolerate new fields and retain unfamiliar text. */
function searchAnswers<Other extends z.ZodMiniType = never>(other?: Other) {
  const object = other ? z.object : z.strictObject;
  const member = wordSchema(other);
  /** A card opens its top-level turn. Text stored apart has no inline preview or character count. */
  const turn = object({
    prompt_id: z.string(), preview: z.nullable(z.string()), text_chars: z.nullable(z.number()), stored: z.boolean(),
  });
  const release = object({
    state: member(RELEASE_STATES), confidence: member(RELEASE_CONFIDENCE), ref: z.nullable(z.string()), checked_at: z.number(), propagating: z.optional(z.literal(true)),
  });
  const section = object({ id: z.string(), heading: z.string() });
  const hit = object({
    id: z.string(),
    type: member(SEARCH_TYPES),
    title: z.string(),
    preview: z.string(),
    /** Relative to this ranking, with 1 for the best hit. Time order ignores it. */
    score: z.number(),
    created_at: z.number(),
    status: z.string(),
    /** ISO timestamp of the first occurrence, falling back to record creation. */
    learned_at: z.string(),
    successor_id: z.optional(z.string()),
    successor_ids: z.optional(z.array(z.string())),
    observation_type: z.optional(z.string()),
    session_id: z.optional(z.string()),
    prompt_id: z.optional(z.string()),
    turn: z.optional(z.nullable(turn)),
    retrieve: z.optional(object({
      tool: z.string(), input: object({ op: z.string(), id: z.string(), prompt_id: z.optional(z.string()) }),
    })),
    release: z.optional(release),
    section: z.optional(section),
  });
  const coverage = object({
    state: member(SEARCH_COVERAGE_STATES),
    pendingBlobs: z.union([z.number(), member(SEARCH_PENDING_STATES)]),
    /** Historical time edge in epoch milliseconds, null for a global or exhausted window. */
    horizon: z.nullable(z.number()),
  });
  const answer = object({
    hits: z.array(hit),
    mode: member(SEARCH_ANSWER_MODES),
    provider_unavailable: z.boolean(),
    wordTruncation: z.optional(object({ actual: z.number(), searched: z.number(), words: z.optional(z.array(z.string())) })),
    candidateWords: z.optional(z.array(object({ kind: member(SEARCH_DOCUMENT_KINDS), omitted: z.array(z.string()) }))),
    fallback_reason: z.optional(member(SEARCH_FALLBACKS)),
    note: z.optional(z.string()),
    coverage,
    /** Matches remain outside this ranking window. A cursor can also continue within the window. */
    partial: z.boolean(),
    asOf: z.number(),
    nextCursor: z.nullable(z.string()),
  });
  const across = z.extend(answer, {
    hits: z.array(z.extend(hit, { projectId: z.string() })),
    mode: member(SEARCH_ACROSS_MODES),
    provider_unavailable: z.literal(false),
  });
  return { answer, across, hit, coverage, section, release };
}

const sent = searchAnswers();
export const searchContract = {
  options, ...sent,
  fields: {
    options: z.keyof(options).def.entries,
    answer: z.keyof(sent.answer).def.entries,
    hit: z.keyof(sent.hit).def.entries,
    coverage: z.keyof(sent.coverage).def.entries,
  },
};
export const receivedSearch = searchAnswers(unknownValue);
