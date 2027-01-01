import { callArguments } from './activity/calls.js';
import {
  SEARCH_MAX_LIMIT, SEARCH_QUERY_MAX_CHARS, SEARCH_TOOL_LIMIT, SEARCH_TYPES,
  type SearchResult,
} from './search-types.js';

/** Encoded JSON bytes allowed for the result evidence alongside the separate output preview. */
export const MYCO_TOOL_RESULT_MAX_BYTES = 8192;

type SearchHit = Pick<SearchResult, 'id' | 'type'>;
interface CapturedSearchResult {
  modeAnswered: 'semantic' | 'fts';
  fallbackReason: string | null;
  hits: SearchHit[];
  droppedHits?: number;
}

type GetTool = 'myco_spores' | 'myco_plans' | 'myco_sessions';
export type MycoActivity = (CapturedSearchResult & {
  tool: 'myco_search'; query: string; modeAsked: 'auto' | 'semantic' | 'fts';
  match: 'all' | 'any'; type: SearchResult['type'] | 'all'; status: string | null; limit: number;
}) | { tool: GetTool; op: 'get'; id: string };

type CapturedMycoToolResult = CapturedSearchResult | { id: string };
type Evidence = { output: unknown } | { captured: unknown };

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
}

const saysFailed = (body: Record<string, unknown> | undefined): boolean => body?.isError === true || body?.is_error === true || body?.ok === false;

/** No answer, or a text that begins as JSON and is not. */
const unreadable = (value: unknown): boolean => value === undefined || value === null
  || typeof value === 'string' && (value.trim() === '' || /^\s*[{[]/.test(value) && decoded(value) === undefined);

/**
 * What a call was answered: the MCP packet, the tool's JSON text, or the harness's text block carrying that JSON, each
 * unwrapped to the object the tool gave; null where it answered something else. Undefined where the answer is none, says
 * it failed, or is JSON that was cut, which could have said so.
 */
export function callAnswer(output: unknown): Record<string, unknown> | null | undefined {
  if (unreadable(output)) return;
  const decodedOutput = decoded(output);
  const hook = object(decodedOutput);
  if (hook?.result_type !== undefined && hook.result_type !== 'success') return;
  if (hook?.result_type === 'success' && unreadable(hook.text_result_for_llm)) return;
  const parsed = hook?.result_type === 'success' ? decoded(hook.text_result_for_llm) : decodedOutput;
  const envelope = object(parsed);
  if (envelope?.jsonrpc === '2.0' && envelope.error !== undefined) return;
  const packet = envelope?.jsonrpc === '2.0' ? object(envelope.result) : envelope;
  if (saysFailed(packet)) return;
  const structured = object(packet?.structuredContent ?? packet?.structured_content);
  const blocks: unknown = packet?.content ?? parsed;
  const texts = Array.isArray(blocks) ? blocks.map(object).filter((block) => block?.type === 'text' || block?.type === 'output_text') : [];
  if (structured === undefined && texts.some((block) => unreadable(block!.text))) return;
  const said = texts.map((block) => object(decoded(block!.text))).filter((held) => held !== undefined);
  if ([structured, ...said].some(saysFailed)) return;
  return structured ?? (texts.length > 0 ? said[0] : packet) ?? null;
}

/** What a tool of Myco's own answered, which stands under `result` where its packet carries more. */
function answer(output: unknown): Record<string, unknown> | undefined {
  const body = callAnswer(output);
  const result = body && Object.hasOwn(body, 'result') ? object(body.result) : body;
  return result?.ok === false ? undefined : result ?? undefined;
}

function searchType(value: unknown): value is SearchResult['type'] {
  return SEARCH_TYPES.some(type => type === value);
}

function searchHit(value: unknown): SearchHit | undefined {
  const hit = object(value);
  if (typeof hit?.id !== 'string' || hit.id.length === 0 || !searchType(hit.type)) return;
  return { id: hit.id, type: hit.type };
}

export function isCapturedMycoToolResult(value: unknown): value is CapturedMycoToolResult {
  const result = object(value);
  if (result === undefined) return false;
  if (typeof result.id === 'string') return result.id !== '' && Object.keys(result).length === 1;
  const { modeAnswered, fallbackReason, hits, droppedHits } = result;
  if ((modeAnswered !== 'fts' && modeAnswered !== 'semantic') || (fallbackReason !== null && typeof fallbackReason !== 'string')
    || !Array.isArray(hits) || hits.length > SEARCH_MAX_LIMIT) return false;
  if (droppedHits !== undefined && (typeof droppedHits !== 'number' || !Number.isSafeInteger(droppedHits)
    || droppedHits <= 0 || hits.length + droppedHits > SEARCH_MAX_LIMIT)) return false;
  return Object.keys(result).length === (droppedHits === undefined ? 3 : 4)
    && hits.every(hit => searchHit(hit) !== undefined && Object.keys(hit).length === 2);
}

const encoder = new TextEncoder();
const encodedBytes = (value: object): number => encoder.encode(JSON.stringify(value)).byteLength;

function searchResult(answer: Record<string, unknown>, limit: number): CapturedSearchResult | undefined {
  const { mode: modeAnswered, fallback_reason: fallback, hits: rawHits } = answer;
  if ((modeAnswered !== 'fts' && modeAnswered !== 'semantic') || !Array.isArray(rawHits) || rawHits.length > limit) return;

  const hits: SearchHit[] = [];
  const result: CapturedSearchResult = { modeAnswered, fallbackReason: typeof fallback === 'string' ? fallback : null, hits };
  let bytes = encodedBytes(result);
  const hitBytes: number[] = [];
  for (const value of rawHits) {
    const entry = searchHit(value);
    if (entry === undefined) return;
    const size = encodedBytes(entry) + (hits.length === 0 ? 0 : 1);
    hitBytes.push(size);
    hits.push(entry);
    bytes += size;
  }

  let droppedHits = 0;
  while (droppedHits > 0 || bytes > MYCO_TOOL_RESULT_MAX_BYTES) {
    const dropFieldBytes = encodedBytes({ droppedHits }) - 1;
    if (droppedHits > 0 && bytes + dropFieldBytes <= MYCO_TOOL_RESULT_MAX_BYTES) {
      result.droppedHits = droppedHits;
      break;
    }
    const size = hitBytes.pop();
    if (size === undefined) return;
    hits.pop();
    bytes -= size;
    droppedHits += 1;
  }
  return result;
}

/** Projects successful evidence of a call to Myco's `tool` to the bounded wire result and the turn's activity record. */
export function extractMycoActivity(tool: string | undefined, rawInput: unknown, evidence: Evidence):
  { result: CapturedMycoToolResult; activity: MycoActivity } | undefined {
  if (tool !== 'myco_search' && tool !== 'myco_spores' && tool !== 'myco_plans' && tool !== 'myco_sessions') return;

  const input = callArguments(rawInput);
  if (input === null || (tool !== 'myco_search' && input.op !== 'get')) return;
  const response = 'output' in evidence ? answer(evidence.output) : undefined;
  const captured = 'captured' in evidence && isCapturedMycoToolResult(evidence.captured) ? evidence.captured : undefined;
  if (response === undefined && captured === undefined) return;

  if (tool === 'myco_search') {
    const { query, mode = 'auto', match = 'all', type = 'all', status, limit = SEARCH_TOOL_LIMIT } = input;
    if (typeof query !== 'string' || query.length === 0 || query.length > SEARCH_QUERY_MAX_CHARS
      || (mode !== 'auto' && mode !== 'semantic' && mode !== 'fts') || (match !== 'all' && match !== 'any')
      || (type !== 'all' && !searchType(type)) || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) return;
    const result = captured !== undefined && 'modeAnswered' in captured ? captured
      : response === undefined ? undefined : searchResult(response, limit);
    if (result === undefined || result.hits.length + (result.droppedHits ?? 0) > limit) return;
    return { result, activity: { tool, query, modeAsked: mode, match, type, status: typeof status === 'string' ? status : null, limit, ...result } };
  }

  if (typeof input.id !== 'string' || input.id.length === 0) return;
  const result = { id: input.id };
  const responseId = captured !== undefined && 'id' in captured ? captured.id : response?.id;
  const sessionDetail = response !== undefined && tool === 'myco_sessions' && typeof input.prompt_id === 'string'
    && (object(response.prompt)?.promptId === input.prompt_id || (typeof input.collection === 'string' && Array.isArray(response.rows)));
  if ((responseId === input.id || sessionDetail) && encodedBytes(result) <= MYCO_TOOL_RESULT_MAX_BYTES) {
    return { result, activity: { tool, op: 'get', ...result } };
  }
}
