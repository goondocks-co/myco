import { isRefusal } from '@goondocks/myco-shared/contract';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import { SEARCH_REFUSAL_STATUS, SEARCH_TOOL_LIMIT } from '@goondocks/myco-shared/search-types';
import { toolOperation } from '../operation.js';
import { searchRequest, type SearchRequest } from '../../core/search-query.js';
import type { ToolReader } from '../../auth/operation-handler.js';

/** A later page continues only for the member, the access key or the run whose search it continues. */
export const searchToolOperation = toolOperation(searchContract.options, searchContract.answer, SEARCH_REFUSAL_STATUS)(
  async (input) => {
    const request = searchRequest({ ...input, limit: input.limit ?? SEARCH_TOOL_LIMIT });
    return isRefusal(request) ? request : { input: request };
  },
  (request: SearchRequest, { search }: Pick<ToolReader, 'search'>) => search(request),
);
