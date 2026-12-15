import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead } from '../auth/operation-handler.js';
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { isRefusal } from '@goondocks/myco-shared/contract';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import { ownerOperation, refusalResponse } from './operation.js';
import { type SearchOptions, SEARCH_REFUSAL_STATUS } from '@goondocks/myco-shared/search-types';
import { searchAcross } from '../core/search.js';
import { searchRequest, type SearchRequest } from '../core/search-query.js';
import { badRequest, notFound, projectSetParam, resolveProjectSet } from './scope.js';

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

function admit<Scope>(scope: Scope, options: SearchOptions, reach: 'project' | 'across') {
  const request = searchRequest(options, reach);
  return isRefusal(request) ? request : { scope, request };
}

async function acrossSearchInput(env: ServerEnv, ctx: OwnerContext) {
  const named = projectSetParam(ctx.url);
  if (named instanceof Response) return named;
  const options = searchOptions(ctx.url.searchParams);
  if (options instanceof Response) return options;
  const set = await resolveProjectSet(env.db, ctx.member, named);
  return set === null ? notFound() : admit(set, options, 'across');
}

function memberSearch<Scope, Result>(search: (env: ServerEnv, scope: Scope, request: SearchRequest, reader: string, now: number) => Promise<Result>) {
  return (env: ServerEnv, ctx: OwnerContext, input: { scope: Scope; request: SearchRequest }) =>
    search(env, input.scope, input.request, `member:${ctx.member.id}`, ctx.now);
}

export const projectSearchOperation = projectRead(dashboardPolicies.processed, ({ searchParams }) => {
  const options = searchOptions(searchParams);
  if (options instanceof Response) return options;
  const request = searchRequest(options, 'project');
  return isRefusal(request) ? refusalResponse(SEARCH_REFUSAL_STATUS, request) : request;
}, ({ search }) => search,
  result => isRefusal(result) ? refusalResponse(SEARCH_REFUSAL_STATUS, result) : Response.json(result), searchContract.answer);
export const acrossSearchOperation = ownerOperation(searchContract.across, SEARCH_REFUSAL_STATUS)(acrossSearchInput, memberSearch(searchAcross));
