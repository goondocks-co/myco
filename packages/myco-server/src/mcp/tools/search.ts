import { isRefusal } from '@goondocks/myco-shared/contract';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import { SEARCH_REFUSAL_STATUS, SEARCH_TOOL_LIMIT } from '@goondocks/myco-shared/search-types';
import { toolOperation } from '../operation.js';
import { searchDeployment } from '../../core/search.js';
import { searchRequest, type SearchRequest } from '../../core/search-query.js';
import type { ProjectKey } from '../../read/scope.js';
import { failure, scopeOf, type ToolContext } from '../context.js';

/** Who continues a search's later pages: the member, the grant or the run that asked. */
function readerOf(ctx: ToolContext): string {
  const principal = ctx.principal;
  return principal.kind === 'member' ? `member:${principal.memberId}` : principal.kind === 'grant' ? `grant:${principal.grantId}` : `run:${principal.runId}`;
}

type ToolSearch = { scope: ProjectKey; request: SearchRequest };

export const searchToolOperation = toolOperation(searchContract.options, searchContract.answer, SEARCH_REFUSAL_STATUS)(
  async (input, ctx) => {
    const scope = await scopeOf(ctx, input);
    if (scope === null) return failure('Project not found');
    const request = searchRequest({ ...input, limit: input.limit ?? SEARCH_TOOL_LIMIT });
    return isRefusal(request) ? request : { input: { scope, request } };
  },
  ({ scope, request }: ToolSearch, ctx) => searchDeployment(ctx.env, scope, request, readerOf(ctx), ctx.now),
);
