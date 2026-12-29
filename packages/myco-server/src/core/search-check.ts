/**
 * A Project's search check: it asks the Project's own search each question it keeps and counts where the answer comes.
 * This module is the one read and the one set of changes behind the dashboard's page and the agent's tool, and the step the
 * upkeep registry runs. Each question goes through the search every reader uses; the check keeps places and no ranking.
 */
import { isRefusal } from '@goondocks/myco-shared/contract';
import {
  SEARCH_CHECK_PLACES, SEARCH_QUESTION_LIMIT, searchAnswerKind, type SearchAnswerKind, type SearchCheckRefusal, type SearchCheckTrend, type SearchQuestionStanding,
} from '@goondocks/myco-shared/search-check';
import type { SearchCheckAnswer, SearchCheckQuestion, SearchCheckTotals } from '@goondocks/myco-shared/search-check-contract';
import { SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { modelReadiness } from '../db/embeddings/status.js';
import {
  askSearchCheck, claimSearchCheck, continueSearchCheck, dueSearchCheck, finishSearchCheck, readSearchCheck, recordSearchPlace, removeSearchQuestion, saveSearchQuestion,
  unaskedQuestions, waitSearchCheck, type CheckDay, type StoredCheck, type StoredQuestion,
} from '../db/search/questions.js';
import type { ProjectKey } from '../read/scope.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { openCaptureMask, UNREADABLE_SECRETS_REFUSAL } from './capture-mask.js';
import { CONTENT_WAKE_JOB_RESERVE, remainingInvocationBudget } from './content-budget.js';
import { chosenAnswer, currentAnswers, placeOf, planHeadings, type CurrentAnswer } from './search-answers.js';
import { searchRequest } from './search-query.js';
import { searchDeployment } from './search.js';
import { resolveSemanticSearch } from './semantic-search.js';
import { dayOf } from './storage-day.js';

const DAY_MS = 24 * 3_600_000;
/** The questions one step looks for. Each can ask a decision model ten times, and Cloudflare's free plan allows fifty outside calls a wake. */
const QUESTIONS_PER_STEP = 2;
/** How long a check waits before it tries again, for search by meaning or past a fault. */
export const SEARCH_CHECK_RETRY_MS = 10 * 60_000;
/** How long after a question is added the next check comes, so questions added together are asked together. */
const ADDED_DELAY_MS = 2 * 60_000;

const refuse = (code: SearchCheckRefusal['code'], message: string): SearchCheckRefusal => ({ kind: 'refused', code, message });

const totalsOf = (day: CheckDay): SearchCheckTotals =>
  ({ day: day.day, measuredAt: day.measured_at, asked: day.asked, first: day.in_first, firstThree: day.in_three, firstTwenty: day.in_twenty, gone: day.gone });

/** Compares the shares found, then the shares found first: the two numbers a person is shown. */
function trendOf(now: SearchCheckTotals, before: SearchCheckTotals): SearchCheckTrend {
  for (const count of ['firstTwenty', 'first'] as const) {
    const difference = now[count] * before.asked - before[count] * now.asked;
    if (difference !== 0) return difference > 0 ? 'better' : 'worse';
  }
  return 'same';
}

/** An answer that came back after its question was measured without one has not been looked for. */
function standingOf(question: StoredQuestion, answer: CurrentAnswer | null): SearchQuestionStanding {
  if (answer === null) return 'gone';
  return question.outcome === null || question.outcome === 'gone' ? 'unchecked' : question.outcome;
}

const ORDER = { missed: 0, gone: 1, unchecked: 2, found: 3 } as const satisfies Record<SearchQuestionStanding, number>;

function checkStanding(check: StoredCheck | null, questions: readonly StoredQuestion[]): SearchCheckAnswer['check'] {
  const next = check?.due_at ?? null;
  if (check === null) return { state: 'idle', done: 0, since: null, next };
  const done = check.check_id === null ? 0 : questions.filter((question) => question.check_id === check.check_id).length;
  if (check.waiting_since !== null) return { state: 'waiting', done, since: check.waiting_since, next };
  if (check.check_id !== null) return { state: 'running', done, since: check.started_at, next };
  return check.asked_at === null ? { state: 'idle', done, since: null, next } : { state: 'asked', done, since: check.asked_at, next };
}

export async function searchCheck(db: RelationalStore, key: ProjectKey): Promise<SearchCheckAnswer> {
  const held = await readSearchCheck(db, key);
  const answers = await currentAnswers(db, key, held.questions);
  const questions = held.questions.map((question, at): SearchCheckQuestion => {
    const answer = answers[at]!;
    const standing = standingOf(question, answer);
    return { id: question.id, question: question.question, answer, standing, place: standing === 'found' ? question.place : null, checkedAt: question.checked_at };
  }).sort((a, b) => ORDER[a.standing] - ORDER[b.standing] || (b.place ?? 0) - (a.place ?? 0));
  const result = held.newest === null ? null : totalsOf(held.newest);
  const week = held.week === null ? null : totalsOf(held.week);
  return {
    questions, result,
    weekAgo: result === null || week === null || result.asked === 0 || week.asked === 0 ? null : { ...week, trend: trendOf(result, week) },
    check: checkStanding(held.check, held.questions),
  };
}

export interface QuestionAsk { question: string; answer: { kind: SearchAnswerKind; id: string; section: string | null } }
/** The question and answer a request names, before anything is read. */
export function questionAsk({ question, kind, id, section }: Readonly<Record<'question' | 'kind' | 'id' | 'section', unknown>>): { input: QuestionAsk } | SearchCheckRefusal {
  if (typeof question !== 'string' || question.trim() === '') return refuse('invalid_question', 'The question was not saved: it is empty. Write it as a person would ask it.');
  if (!searchAnswerKind.has(kind) || typeof id !== 'string' || id === '')
    return refuse('answer_required', `The question was not saved: it names no answer. Name one ${searchAnswerKind.values.join(' or ')} by its id.`);
  if (section !== undefined && section !== null && typeof section !== 'string') return refuse('answer_required', 'The question was not saved: the section is not text. Send the heading as the plan has it.');
  return { input: { question: question.trim(), answer: { kind, id, section: section ?? null } } };
}

/** Keeps a question with what should answer it. One already kept, word for word, takes the new answer. */
export async function addSearchQuestion(env: ServerEnv, key: ProjectKey, { question, answer }: QuestionAsk, now: number): Promise<{ id: string } | SearchCheckRefusal> {
  const mask = await openCaptureMask(env);
  if (mask === null) return refuse('secrets_unreadable', `The question was not saved. ${UNREADABLE_SECRETS_REFUSAL}`);
  const masked = mask(question);
  if (masked.length > SEARCH_QUERY_MAX_CHARS)
    return refuse('question_too_long', `The question was not saved: it has ${masked.length} characters and a search takes at most ${SEARCH_QUERY_MAX_CHARS}. Shorten it.`);
  if (isRefusal(searchRequest({ query: masked }))) return refuse('invalid_question', 'The question was not saved: a search cannot be made from it. Use at least one word that names what the answer is about, and no line breaks.');
  const chosen = await chosenAnswer(env.db, key, answer);
  if (chosen === 'absent') return refuse('answer_not_found', `The question was not saved: this project has no current ${answer.kind === 'spore' ? 'spore' : 'plan or section'} by that name. Search for the answer and pick a result.`);
  if (chosen === 'section_required') return refuse('section_required', 'The question was not saved: that plan has sections, and search finds each on its own. Name the heading of the one that answers.');
  const id = await saveSearchQuestion(env.db, key, { id: crypto.randomUUID(), question: masked, answer: chosen.answer, now, due: now + ADDED_DELAY_MS });
  return id === null ? refuse('too_many_questions', `The question was not saved: this project keeps ${SEARCH_QUESTION_LIMIT} questions, the most it can. Remove one first.`) : { id };
}

export const removeQuestion = async (env: ServerEnv, key: ProjectKey, id: string): Promise<{ id: string } | SearchCheckRefusal> =>
  await removeSearchQuestion(env.db, key, id) ? { id } : refuse('question_not_found', 'Nothing was removed: this project has no question by that id.');

/** Asks for a check now and wakes the server; the check runs in the upkeep registry. */
export async function requestSearchCheck(env: ServerEnv, key: ProjectKey, now: number): Promise<{ requested: true; joined: boolean } | SearchCheckRefusal> {
  const asked = await askSearchCheck(env.db, key, now);
  if (asked === null) return refuse('no_questions', 'Nothing was checked: this project is archived or has no questions yet. Add one first.');
  await env.wake?.().catch(() => undefined);
  return { requested: true, joined: asked.joined };
}

export async function planAnswerSections(db: RelationalStore, key: ProjectKey, id: string): Promise<{ sections: string[] } | SearchCheckRefusal> {
  const sections = await planHeadings(db, key, id);
  return sections === null ? refuse('answer_not_found', 'Search does not list this plan, so it cannot answer a question.') : { sections };
}

/** Whether the Project can be searched by meaning now: the server has a model, and its vectors for the Project are whole. */
async function searchesByMeaning(env: ServerEnv, projectId: string, now: number): Promise<boolean> {
  const semantic = await resolveSemanticSearch(env);
  if (semantic === null) return false;
  const { state, ready } = await modelReadiness(env.db, projectId, semantic.provider.modelKey, now);
  return state === 'ready' && ready > 0;
}

type Found = Parameters<typeof recordSearchPlace>[4];
/** Where the Project's search lists the answer now; null where it could not search by meaning. */
async function lookFor(env: ServerEnv, key: ProjectKey, question: string, answer: CurrentAnswer, now: number): Promise<Found | null> {
  const request = searchRequest({ query: question, limit: SEARCH_CHECK_PLACES });
  const found = isRefusal(request) ? request : await searchDeployment(env, key, request, null, now);
  if (isRefusal(found)) return { outcome: 'missed', place: null };
  if (found.provider_unavailable) return null;
  const place = placeOf(found.hits, answer);
  return place === null ? { outcome: 'missed', place } : { outcome: 'found', place };
}

/**
 * One step of the check that has been due longest: it looks for a few of its questions and keeps each place as it is
 * found, so a wake that ends part-way loses none. It waits, keeping what it has, while the Project cannot be searched by
 * meaning. A check left over from an earlier day starts over, so one day's totals never mix two days' places.
 */
export async function runSearchCheck(env: ServerEnv, now: number): Promise<{ changed: number; more: boolean }> {
  const due = await dueSearchCheck(env.db, now);
  if (due === null) return { changed: 0, more: false };
  const projectId = due.project_id, key = { projectId };
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const checkId = await claimSearchCheck(env.db, projectId, { id: crypto.randomUUID(), now, day: today, until: now + SEARCH_CHECK_RETRY_MS });
  if (checkId === null) return { changed: 0, more: true };
  let changed = 0;
  const wait = async () => {
    await waitSearchCheck(env.db, projectId, checkId, now);
    return { changed, more: true };
  };
  if (!await searchesByMeaning(env, projectId, now)) return wait();
  const questions = await unaskedQuestions(env.db, projectId, checkId, QUESTIONS_PER_STEP);
  const answers = await currentAnswers(env.db, key, questions);
  for (const [at, question] of questions.entries()) {
    const held = remainingInvocationBudget(env.db);
    if (changed > 0 && held !== null && held.statements < CONTENT_WAKE_JOB_RESERVE) break;
    const answer = answers[at]!;
    let found: Found | null;
    try {
      found = answer === null ? { outcome: 'gone', place: null } : await lookFor(env, key, question.question, answer, now);
    } catch (error) {
      // The check goes on without a question that cannot be asked. A wake with nothing left to write with leaves it to the next.
      await recordSearchPlace(env.db, projectId, checkId, question, { outcome: null, place: null }, now).catch(() => undefined);
      throw error;
    }
    if (found === null) return wait();
    await recordSearchPlace(env.db, projectId, checkId, question, found, now);
    changed += 1;
  }
  if (!await finishSearchCheck(env.db, projectId, checkId, { day: dayOf(now), now, next: today + DAY_MS })) await continueSearchCheck(env.db, projectId, checkId, now);
  return { changed, more: true };
}
