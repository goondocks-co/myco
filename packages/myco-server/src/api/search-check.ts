import { isRefusal, type Refusal } from '@goondocks/myco-shared/contract';
import { SEARCH_CHECK_REFUSAL_STATUS, type SearchCheckRefusal } from '@goondocks/myco-shared/search-check';
import { searchCheckContract } from '@goondocks/myco-shared/search-check-contract';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectCommand, projectRead } from '../auth/operation-handler.js';
import { planAnswerSections, questionAsk, searchCheck } from '../core/search-check.js';
import { refusalResponse } from './operation.js';

const answer = (result: object | Refusal<SearchCheckRefusal['code']>): Response =>
  isRefusal(result) ? refusalResponse(SEARCH_CHECK_REFUSAL_STATUS, result) : Response.json(result);

export const handleSearchCheck = projectRead(dashboardPolicies.processed, () => undefined, ({ db, key }) => () => searchCheck(db, key), answer, searchCheckContract.check);
export const handlePlanAnswerSections = projectRead(dashboardPolicies.plan, ({ params }) => params.planKey, ({ db, key }) => (planKey: string) => planAnswerSections(db, key, planKey), answer, searchCheckContract.sections);

export const handleRequestSearchCheck = projectCommand('requestSearchCheck', () => undefined, answer, { answerSchema: searchCheckContract.requested });
export const handleAddSearchQuestion = projectCommand('addSearchQuestion', ({ fields: { question, answer: named } }) => {
  const { kind, id, section } = (typeof named === 'object' && named !== null ? named : {}) as Record<string, unknown>;
  const ask = questionAsk({ question, kind, id, section });
  return isRefusal(ask) ? answer(ask) : ask.input;
}, answer, { answerSchema: searchCheckContract.added });
export const handleRemoveSearchQuestion = projectCommand('removeSearchQuestion', ({ params }) => params.id, answer, { answerSchema: searchCheckContract.removed });
