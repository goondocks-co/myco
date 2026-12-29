import { SEARCH_CHECK_PLACES, searchCheckRefusal } from '@goondocks/myco-shared/search-check';
import type { SearchCheckAnswer, SearchCheckQuestion, SearchCheckTotals } from '@goondocks/myco-shared/search-check-contract';
import { agoWords, dayWords } from '@goondocks/myco-shared/time-words';
import type { Tone } from '../../design';
import { ApiError, refusedWords } from '../../lib/api';

const all = (n: number) => n === 2 ? 'both' : `all ${n}`;

/** How many of the answers search finds, and how many of those first, in one sentence. */
export function resultWords({ asked, first, firstTwenty: found }: SearchCheckTotals): string {
  if (asked === 0) return 'No question has an answer left to find.';
  if (found === 0) return asked === 1 ? 'Search does not find the one answer.' : `Search finds none of ${asked} answers.`;
  const answers = asked === 1 ? 'the one answer' : found === asked ? `${all(asked)} answers` : `${found} of ${asked} answers`;
  if (found === 1) return `Search finds ${answers}, ${first === 1 ? 'and puts it first' : 'but not first'}.`;
  return `Search finds ${answers}, ${first === found ? 'each' : first === 0 ? 'none' : first} of them first.`;
}

/** When it was measured, and what it left out. */
export function measuredWords({ measuredAt, gone }: SearchCheckTotals, now: number): string {
  const measured = `Checked ${agoWords(measuredAt, now)}.`;
  if (gone === 0) return measured;
  return `${measured} ${gone === 1 ? '1 question is left out: its answer is gone.' : `${gone} questions are left out: their answers are gone.`}`;
}

const TREND: Readonly<Record<string, string>> = { better: 'Better than on', worse: 'Worse than on', same: 'The same as on' };
/** How the result compares with the one a week before, and what that one was. */
export function weekWords({ asked, first, firstTwenty: found, measuredAt, trend }: NonNullable<SearchCheckAnswer['weekAgo']>, now: number): string {
  const before = `${TREND[trend] ?? 'Compare'} ${dayWords(measuredAt, now)}`;
  if (found === 0) return `${before}: ${asked === 1 ? 'the one answer was not found' : `none of ${asked} found`}.`;
  const answers = asked === 1 ? 'the one answer' : found === asked ? all(asked) : `${found} of ${asked}`;
  const ahead = found === 1 ? (first === 1 ? 'and first' : 'but not first') : `${first === found ? found === 2 ? 'both' : 'all' : first === 0 ? 'none' : first} first`;
  return `${before}: ${answers} found, ${ahead}.`;
}

/** Where a question's answer was found. */
export function placeWords(question: Pick<SearchCheckQuestion, 'standing' | 'place'>): { text: string; tone: Tone } {
  switch (question.standing) {
    case 'found': return question.place === 1 ? { text: 'First result', tone: 'ok' } : { text: `Result ${question.place}`, tone: 'neutral' };
    case 'missed': return { text: 'Not in the first twenty', tone: 'bad' };
    case 'gone': return { text: 'Its answer is gone', tone: 'warn' };
    case 'unchecked': return { text: 'Not checked yet', tone: 'neutral' };
  }
}

/** Where a live search lists an answer now. */
export const nowWords = (place: number | null): string => place === null ? `Search does not list it in the first ${SEARCH_CHECK_PLACES} now.` : place === 1 ? 'Search lists it first now.' : `Search lists it at place ${place} now.`;

/** Why a change was refused: the server's own sentence where it is about the question, else the dashboard's. */
export function searchCheckRefusedWords(error: Error | null): string | null {
  if (error === null) return null;
  if (!(error instanceof ApiError)) return 'The server could not be reached. Try again.';
  const reason: unknown = searchCheckRefusal.has(error.reasonCode) ? Reflect.get(Object(error.body), 'reason') : undefined;
  return typeof reason === 'string' ? reason : refusedWords(error);
}
