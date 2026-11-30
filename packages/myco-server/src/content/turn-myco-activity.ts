import { mycoToolFields } from '@goondocks/myco-shared/member-protocol';
import {
  SEARCH_MAX_LIMIT, SEARCH_QUERY_MAX_CHARS, SEARCH_TOOL_LIMIT, SEARCH_TYPES,
  type SearchResult,
} from '@goondocks/myco-shared/search-types';

export type MycoActivity = {
  tool: 'myco_search'; query: string; modeAsked: 'auto' | 'semantic' | 'fts'; modeAnswered: 'semantic' | 'fts';
  fallbackReason: string | null; match: 'all' | 'any'; type: SearchResult['type'] | 'all'; status: string | null;
  limit: number; hits: Pick<SearchResult, 'id' | 'type'>[];
} | { tool: 'myco_spores' | 'myco_plans' | 'myco_sessions'; op: 'get'; id: string };

export interface TurnMycoActivity {
  calls: (MycoActivity & { ordinal: number })[];
  overflow: number;
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

/** A captured MCP answer can be the tool's JSON, its text block, or the protocol response. */
function answer(output: unknown): Record<string, unknown> | undefined {
  const parsed = decoded(output);
  const envelope = object(parsed);
  const packet = envelope?.jsonrpc === '2.0' ? object(envelope.result) : envelope;
  if (packet?.isError === true || packet?.is_error === true) return undefined;
  const structured = object(packet?.structuredContent ?? packet?.structured_content);
  const blocks: unknown = packet?.content ?? parsed;
  const block = Array.isArray(blocks) && blocks.length === 1 ? object(blocks[0]) : undefined;
  const result = structured !== undefined ? object(structured.result)
    : block?.type === 'text' || block?.type === 'output_text' ? object(decoded(block.text)) : packet;
  return result?.ok === false ? undefined : result;
}

function searchType(value: unknown): value is SearchResult['type'] {
  return SEARCH_TYPES.some(type => type === value);
}

/** Selects the bounded evidence from a complete successful tool result before its preview is made. */
export function capturedMycoActivity(toolName: string, rawInput: unknown, output: unknown): MycoActivity | undefined {
  const request = object(decoded(rawInput));
  const { mycoTool: tool, mycoOp: op } = mycoToolFields(toolName, request);
  const input = toolName === 'call_mcp_tool' ? object(request?.Arguments) : request;
  if (input === undefined) return;
  if (tool === 'myco_search') {
    const { query, mode = 'auto', match = 'all', type = 'all', status, limit = SEARCH_TOOL_LIMIT } = input;
    if (typeof query !== 'string' || query.length === 0 || query.length > SEARCH_QUERY_MAX_CHARS
      || (mode !== 'auto' && mode !== 'semantic' && mode !== 'fts') || (match !== 'all' && match !== 'any')
      || (type !== 'all' && !searchType(type)) || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) return;
    const result = answer(output);
    if ((result?.mode !== 'fts' && result?.mode !== 'semantic') || !Array.isArray(result.hits) || result.hits.length > limit) return;
    const hits: Pick<SearchResult, 'id' | 'type'>[] = [];
    for (const value of result.hits) {
      const hit = object(value);
      if (typeof hit?.id !== 'string' || hit.id.length === 0 || !searchType(hit.type)) return;
      hits.push({ id: hit.id, type: hit.type });
    }
    return { tool, query, modeAsked: mode, modeAnswered: result.mode,
      fallbackReason: typeof result.fallback_reason === 'string' ? result.fallback_reason : null,
      match, type, status: typeof status === 'string' ? status : null, limit, hits };
  }
  if (op === 'get' && (tool === 'myco_spores' || tool === 'myco_plans' || tool === 'myco_sessions') && typeof input.id === 'string' && input.id.length > 0) {
    const result = answer(output);
    if (result?.id === input.id || (tool === 'myco_sessions' && typeof input.prompt_id === 'string'
      && (object(result?.prompt)?.promptId === input.prompt_id || (typeof input.collection === 'string' && Array.isArray(result?.rows))))) {
      return { tool, op, id: input.id };
    }
  }
}
