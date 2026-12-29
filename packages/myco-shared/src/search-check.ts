import { vocabulary } from './member-protocol.js';
import type { Refusal } from './contract.js';

/** The most questions one Project keeps for its search check. */
export const SEARCH_QUESTION_LIMIT = 200;
/** The places a search check counts to: an answer after the last one was not found. */
export const SEARCH_CHECK_PLACES = 20;
/** How many of the first results count as near the top. */
export const SEARCH_CHECK_NEAR = 3;

/** What can answer a question: a note, or a plan or one section of it. */
export const searchAnswerKind = vocabulary('spore', 'plan');
export type SearchAnswerKind = typeof searchAnswerKind.values[number];

/** Where a question stands: its answer was found, was not, no longer exists, or nothing has looked for it yet. */
export const searchQuestionStanding = vocabulary('missed', 'gone', 'unchecked', 'found');
export type SearchQuestionStanding = typeof searchQuestionStanding.values[number];

/** What the check itself does: nothing, about to start, under way, or waiting for search by meaning. */
export const searchCheckState = vocabulary('idle', 'asked', 'running', 'waiting');
export type SearchCheckState = typeof searchCheckState.values[number];

/** How the newest result compares with the one a week before it. */
export const searchCheckTrend = vocabulary('better', 'worse', 'same');
export type SearchCheckTrend = typeof searchCheckTrend.values[number];

export const searchCheckRefusal = vocabulary(
  'invalid_question', 'question_too_long', 'too_many_questions', 'answer_required', 'answer_not_found', 'section_required', 'question_not_found', 'no_questions',
  'secrets_unreadable',
);
export type SearchCheckRefusal = Refusal<typeof searchCheckRefusal.values[number]>;
export const SEARCH_CHECK_REFUSAL_STATUS = {
  invalid_question: 400, question_too_long: 400, too_many_questions: 409, answer_required: 400, answer_not_found: 404, section_required: 400,
  question_not_found: 404, no_questions: 409, secrets_unreadable: 503,
} satisfies Record<SearchCheckRefusal['code'], 400 | 404 | 409 | 503>;
