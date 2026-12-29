import * as z from 'zod/mini';
import { unknownValue, wordSchema, type Decoded } from './contract.js';
import { searchAnswerKind, searchCheckState, searchCheckTrend, searchQuestionStanding } from './search-check.js';

/** Sent objects refuse extra fields; a reader keeps unfamiliar words and fields. */
function searchCheckAnswers<Other extends z.ZodMiniType = never>(other?: Other) {
  const object = other ? z.object : z.strictObject;
  const member = wordSchema(other);
  const question = object({
    id: z.string(),
    question: z.string(),
    /** What should answer it now, after any replacement; null once nothing does. */
    answer: z.nullable(object({ kind: member(searchAnswerKind.values), id: z.string(), title: z.string(), section: z.nullable(z.string()) })),
    standing: member(searchQuestionStanding.values),
    /** From 1, counted among notes and plan sections; null unless it was found. */
    place: z.nullable(z.int()),
    checkedAt: z.nullable(z.number()),
  });
  /** Each count holds the ones before it. Questions whose answer is gone are in `gone` alone. */
  const totals = {
    day: z.string(), measuredAt: z.number(), asked: z.int(), first: z.int(), firstThree: z.int(), firstTwenty: z.int(), gone: z.int(),
  };
  return {
    check: object({
      /** Misses first, then what needs another answer, then what nothing has looked for, then what was found, furthest down first. */
      questions: z.array(question),
      /** The newest finished check; null before the first. */
      result: z.nullable(object(totals)),
      weekAgo: z.nullable(object({ ...totals, trend: member(searchCheckTrend.values) })),
      check: object({
        state: member(searchCheckState.values),
        /** How many of the questions the check under way has looked for. */
        done: z.int(),
        /** When it was asked for, started or began to wait. */
        since: z.nullable(z.number()),
        /** When it next goes on or starts; null where the project has no check to come. */
        next: z.nullable(z.number()),
      }),
    }),
    added: object({ id: z.string() }),
    removed: object({ id: z.string() }),
    /** `joined` where a check was already asked for or under way. */
    requested: object({ requested: z.literal(true), joined: z.boolean() }),
    /** A plan's sections, by heading; none for a plan that has no headings and is found whole. */
    sections: object({ sections: z.array(z.string()) }),
  };
}

const none = z.object({});
export const searchCheckContract = {
  ...searchCheckAnswers(),
  options: {
    check: none,
    request: none,
    add: z.object({ question: z.string(), answer_type: z.enum(searchAnswerKind.values), answer_id: z.string(), answer_section: z.optional(z.string()) }),
    remove: z.object({ question_id: z.string() }),
  },
};
export const receivedSearchCheck = searchCheckAnswers(unknownValue).check;
export type SearchCheckAnswer = Decoded<typeof searchCheckContract.check>;
export type SearchCheckTotals = NonNullable<SearchCheckAnswer['result']>;
export type SearchCheckQuestion = SearchCheckAnswer['questions'][number];
