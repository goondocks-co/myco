import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { isRefusal } from '@goondocks/myco-shared/contract';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import { ownerOperation } from './operation.js';
import { type SearchOptions, SEARCH_REFUSAL_STATUS } from '@goondocks/myco-shared/search-types';
import { searchAcross, searchDeployment } from '../core/search.js';
import { searchRequest, type SearchRequest } from '../core/search-query.js';
import { badRequest, notFound, projectSetParam, resolveProjectScope, resolveProjectSet } from './scope.js';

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

async function projectSearchInput(env: ServerEnv, ctx: OwnerContext) {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const options = searchOptions(ctx.url.searchParams);
  return options instanceof Response ? options : admit(scope, options, 'project');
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

export const projectSearchOperation = ownerOperation(searchContract.answer, SEARCH_REFUSAL_STATUS)(projectSearchInput, memberSearch(searchDeployment));
export const acrossSearchOperation = ownerOperation(searchContract.across, SEARCH_REFUSAL_STATUS)(acrossSearchInput, memberSearch(searchAcross));
