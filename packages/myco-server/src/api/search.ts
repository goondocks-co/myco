import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead, projectSetRead } from '../auth/operation-handler.js';
import { isRefusal, type Refusal } from '@goondocks/myco-shared/contract';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import { refusalResponse } from './operation.js';
import { type SearchOptions, SEARCH_REFUSAL_STATUS } from '@goondocks/myco-shared/search-types';
import { searchRequest } from '../core/search-query.js';
import { badRequest } from './scope.js';

/** The search options a query string names, shared by a Project's search and the search across Projects. */
function searchOptions(searchParams: URLSearchParams): SearchOptions | Response {
  if (searchParams.has('language')) return badRequest('language filtering belongs to retired Canopy entries');
  const options: SearchOptions = { query: searchParams.get('q') ?? '' };
  for (const key of ['type', 'mode', 'status', 'session_id', 'observation_type', 'release_state', 'release_confidence', 'order', 'agent', 'branch', 'match'] as const) {
    if (searchParams.has(key)) options[key] = searchParams.get(key)!;
  }
  if (searchParams.has('cursor')) options.cursor = searchParams.get('cursor')!;
  for (const key of ['limit', 'since', 'until'] as const) if (searchParams.has(key)) options[key] = Number(searchParams.get(key));
  return options;
}

const searchInput = (reach: 'project' | 'across') => (searchParams: URLSearchParams) => {
  const options = searchOptions(searchParams);
  if (options instanceof Response) return options;
  const request = searchRequest(options, reach);
  return isRefusal(request) ? refusalResponse(SEARCH_REFUSAL_STATUS, request) : request;
};

const searchAnswer = (result: object | Refusal<keyof typeof SEARCH_REFUSAL_STATUS>): Response =>
  isRefusal(result) ? refusalResponse(SEARCH_REFUSAL_STATUS, result) : Response.json(result);

const projectInput = searchInput('project');
export const projectSearchOperation = projectRead(dashboardPolicies.processed, ({ searchParams }) => projectInput(searchParams), ({ search }) => search, searchAnswer, searchContract.answer);
export const acrossSearchOperation = projectSetRead(dashboardPolicies.processedAcross, searchInput('across'), ({ search }) => search, searchAnswer, searchContract.across);
