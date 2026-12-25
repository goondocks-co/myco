import { decisionComparisonContract, decisionContract, savedDecisionsContract } from '@goondocks/myco-shared/decision-contract';
import { decisionProvider, decisionUse, decisionVerdict } from '@goondocks/myco-shared/vocabulary';
import { administerSettings } from '../auth/operation-handler.js';
import { badRequest, notFound, ok } from './scope.js';

/** `GET /api/decision-models`: which decision model answers and why, for an admin. */
export const decisionStateOperation = administerSettings('decisionState', () => undefined, ok, decisionContract.answer);

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined => values.find((known) => known === value);

/** Where a page starts, null for the first; undefined for a value no page answered. */
const startOf = (before: unknown): { at: number; id: string } | null | undefined => {
  if (before === null || before === undefined) return null;
  const cursor = typeof before === 'string' ? /^(\d{1,15}):([0-9a-f-]{36})$/.exec(before) : null;
  return cursor === null ? undefined : { at: Number(cursor[1]), id: cursor[2]! };
};
const BAD_START = 'before must be the value the previous page answered';

/** `GET /api/decisions`: what Myco decided, newest first; `use` narrows it and `before` continues it. */
export const decisionsOperation = administerSettings('decisions', ({ searchParams }) => {
  const asked = searchParams.get('use'), use = asked === null ? null : oneOf(decisionUse.values, asked);
  if (use === undefined) return badRequest(`use must be one of ${decisionUse.values.join(', ')}`);
  const before = startOf(searchParams.get('before'));
  return before === undefined ? badRequest(BAD_START) : { use, before };
}, ok, savedDecisionsContract);

/** `PUT /api/decisions/{decisionId}/answer`: call one decision right or wrong, or take that back with a null verdict. */
export const answerDecisionOperation = administerSettings('answerDecision', ({ params: { decisionId }, fields: { verdict: said, pick = null } }) => {
  const verdict = said === null ? null : oneOf(decisionVerdict.values, said);
  if (verdict === undefined) return badRequest('verdict must be right, wrong or null');
  if (pick !== null && (verdict !== 'wrong' || !Number.isSafeInteger(pick) || Number(pick) < -1 || pick === 0)) return badRequest('pick goes with wrong: the place of the result that should have come before the first, from 1, or -1 for none of them');
  return { id: decisionId, verdict, pick: pick as number | null };
}, (answered) => answered ? ok({ answered: true }) : notFound());

/** `POST /api/decisions/compare`: ask one provider some of the answered decisions again; `before` continues them. */
export const compareDecisionsOperation = administerSettings('compareDecisions', ({ fields }) => {
  const provider = oneOf(decisionProvider.values, fields.provider), before = startOf(fields.before);
  if (provider === undefined) return badRequest(`provider must be one of ${decisionProvider.values.join(', ')}`);
  return before === undefined ? badRequest(BAD_START) : { provider, before };
}, ok, decisionComparisonContract);
