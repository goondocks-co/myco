import { label } from '@goondocks/myco-shared/contract';
import { searchContract } from '@goondocks/myco-shared/search-contract';
import {
  SEARCH_CURRENT_STATUSES, SEARCH_API_LIMIT, SEARCH_MAX_LIMIT, SEARCH_MAX_TERMS, SEARCH_QUERY_MAX_CHARS, SEARCH_STOPWORDS, SEARCH_TYPES, SEARCH_WINDOW,
  SEARCH_DOCUMENT_KINDS, type SearchAnswer, type SearchInput, type SearchOptions, type SearchRefusal, type SearchType,
} from '@goondocks/myco-shared/search-types';
import { DOC_IDS_PER_SECOND } from '../db/search/documents-schema.js';
import { sha256Hex } from '../hash.js';

export const refuseSearch = (code: SearchRefusal['code'], message: string): SearchRefusal => ({ kind: 'refused', code, message });

export type DocumentKind = typeof SEARCH_DOCUMENT_KINDS[number];
export type SearchFilters = Omit<SearchOptions, 'query' | 'type' | 'mode' | 'order' | 'match' | 'limit' | 'cursor'>;

/** A validated question and the word selection and ranking state for its page. */
export interface SearchRequest extends Required<Pick<SearchInput, 'query' | 'mode' | 'order' | 'match' | 'limit'>> {
  explicitMatchAll: boolean;
  /** Each word as a full-text phrase, stopwords removed. */
  terms: string[];
  wordTruncation?: SearchAnswer['wordTruncation'];
  /** All meaningful phrases bind the request independently of frequency-based selection. */
  sourceTerms: string[];
  wordMatches?: Partial<Record<DocumentKind, Map<string, { ids: Set<number>; headline: Set<number> }>>>;
  frequencies?: Partial<Record<DocumentKind, Map<string, number>>>;
  candidateWords?: SearchAnswer['candidateWords'];
  /** The words as typed, lowercased, for cutting snippets. */
  words: string[];
  types: SearchType[];
  sections: boolean;
  filters: SearchFilters;
  cursor: string | null;
  /** The candidates one ranking reads, shared among the kinds; `SEARCH_WINDOW` unless a caller inside the server asks for fewer. */
  window: number;
}

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const STOPWORDS = new Set(SEARCH_STOPWORDS);

const invalid = (message: string) => refuseSearch('invalid_query', message);

/** The full-text phrase one typed word searches for: its letters and digits, quoted, so punctuation and operators are literal. */
const phrase = (word: string) => `"${word.replace(/"/g, '""')}"`;

export function searchRequest(raw: Record<string, unknown>, reach: 'project' | 'across' = 'project'): SearchRequest | SearchRefusal {
  const parsed = searchContract.options.safeParse(raw.type === '' ? { ...raw, type: 'all' } : raw);
  const field = parsed.error?.issues[0]?.path[0];
  const query = typeof raw.query === 'string' ? raw.query : '';
  if (query.trim().length === 0 || field === 'query') {
    return invalid(`Search was not run: query has ${query.length} characters; limit ${SEARCH_QUERY_MAX_CHARS}. Next call: myco_search with query containing 1–${SEARCH_QUERY_MAX_CHARS} characters`);
  }
  if (CONTROL_CHARACTERS.test(query)) return invalid('query must not contain control characters; send the words alone');
  const typed = query.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word));
  const kept = [...new Set(typed.map((word) => word.toLowerCase()).filter((word) => !STOPWORDS.has(word)))];
  if (kept.length === 0) {
    return refuseSearch('stopwords_only', `query "${query}" holds only common words a search ignores (${SEARCH_STOPWORDS.slice(0, 6).join(', ')}, …); send a word naming what the record is about`);
  }

  if (!parsed.success) {
    switch (field) {
      case 'type':
        if (['prompt', 'response', 'prompts', 'responses', 'prompt_batches'].includes(String(raw.type))) {
          return invalid(`type "${raw.type}" is now "card": a conversation's turns are searched as cards; send type card`);
        }
        return invalid(`type "${raw.type}" is not one of ${SEARCH_TYPES.join(', ')} or all`);
      case 'mode': return invalid(`mode "${raw.mode}" is not one of auto, fts or semantic`);
      case 'match': return invalid(`match "${raw.match}" is not all or any`);
      case 'order': return invalid(`order "${raw.order}" is not relevance or time`);
      case 'limit': return invalid(`limit ${raw.limit} is outside 1–${SEARCH_MAX_LIMIT}; send a limit in that range`);
      case 'since': case 'until': return invalid('since and until are non-negative epoch seconds');
      case undefined:
      default: return invalid(`${String(field)} must be a string`);
    }
  }
  const options = parsed.data;
  const words = kept.slice(0, SEARCH_MAX_TERMS);
  const types = options.type === undefined || options.type === 'all' ? [...SEARCH_TYPES] : [options.type];
  const mode = options.mode ?? 'auto';
  const sections = reach === 'project' && options.order !== 'time'
    && (!options.status || SEARCH_CURRENT_STATUSES.plan.some(status => status === options.status));
  const match = options.match ?? (sections && mode !== 'fts' ? 'any' : 'all');
  const order = options.order ?? 'relevance';
  const limit = options.limit ?? SEARCH_API_LIMIT;
  if (options.since !== undefined && options.until !== undefined && options.since > options.until) return invalid('since must not exceed until');
  if (order === 'time') {
    const [only, ...others] = types;
    if (only === undefined || others.length > 0) return invalid('order=time lists the matches of one type; name it with type (spore, plan or card)');
    if (only === 'session') return invalid('order=time does not apply to sessions, whose time moves when their transcript is read; use type spore, plan or card');
    if (mode === 'semantic') return invalid('order=time lists word matches; send mode auto or fts');
  }
  const filters: SearchFilters = {};
  for (const key of ['status', 'session_id', 'observation_type', 'agent', 'branch', 'release_state', 'release_confidence'] as const) {
    const value = options[key];
    if (value !== undefined && label(value) !== '') filters[key] = label(value);
  }
  if (options.since !== undefined) filters.since = options.since;
  if (options.until !== undefined) filters.until = options.until;
  const terms = kept.map(phrase);
  return {
    query, explicitMatchAll: options.match === 'all', sourceTerms: terms, terms, words, types, mode, match, sections, order, limit, filters,
    ...(kept.length > words.length ? { wordTruncation: { actual: kept.length, searched: words.length } } : {}),
    cursor: options.cursor === undefined || options.cursor === '' ? null : options.cursor, window: SEARCH_WINDOW,
  };
}

/** The document kinds a request reads, each with the facets that bound its window; a kind no filter can match is left out. */
export function documentKinds(request: SearchRequest): DocumentKind[] {
  const { filters } = request;
  return request.types.flatMap((type): DocumentKind[] => {
    if (filters.observation_type !== undefined && type !== 'spore') return [];
    if (filters.status !== undefined && filters.status !== 'all' && type === 'card') return [];
    if (type !== 'plan') return [type];
    return request.sections ? ['plan', 'chunk', 'section'] : ['plan', 'chunk'];
  });
}

const hex = (value: string) => [...new TextEncoder().encode(value)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * The Project reach as search facets, shared by every kind and word.
 */
export const projectExpression = (projects: readonly string[]) => `facets:(${projects.map((project) => `p${hex(project)}`).join(' OR ')})`;

export function kindExpression(kind: DocumentKind, request: SearchRequest): string {
  const { filters } = request;
  const parts = [`facets:k${kind}`];
  if (filters.session_id !== undefined && kind !== 'chunk') parts.push(`facets:s${hex(filters.session_id)}`);
  if (filters.status !== 'all' && (kind === 'spore' || kind === 'plan' || kind === 'section')) {
    const statuses = filters.status === undefined ? SEARCH_CURRENT_STATUSES[kind === 'section' ? 'plan' : kind] : [filters.status];
    parts.push(`facets:(${statuses.map((status) => `st${hex(status)}`).join(' OR ')})`);
  }
  if (filters.observation_type !== undefined && kind === 'spore') parts.push(`facets:ty${hex(filters.observation_type)}`);
  return parts.join(' AND ');
}

function windowPrefix(kind: DocumentKind, projects: readonly string[], request: SearchRequest): string {
  return `${projectExpression(projects)} AND ${kindExpression(kind, request)}`;
}

export function windowExpression(kind: DocumentKind, projects: readonly string[], request: SearchRequest, terms: readonly string[] = request.terms): string {
  return `${windowPrefix(kind, projects, request)} AND {headline body}:(${terms.join(request.match === 'all' ? ' AND ' : ' OR ')})`;
}

/** One word's presence in a record's headline, or anywhere in its text. */
export const headlineExpression = (term: string) => `headline:(${term})`;
export const textExpression = (term: string) => `{headline body}:(${term})`;

/** The `doc_id` range `since` and `until` (epoch seconds) cover: a document's id orders it by its record's second. */
export function docIdRange(filters: SearchFilters): { low: number; high: number } {
  return {
    low: filters.since === undefined ? 0 : Math.floor(filters.since) * DOC_IDS_PER_SECOND,
    high: filters.until === undefined ? Number.MAX_SAFE_INTEGER : (Math.floor(filters.until) + 1) * DOC_IDS_PER_SECOND - 1,
  };
}

/** The start of the record second a `doc_id` orders by, in epoch milliseconds. */
export const recordMs = (docId: number) => Math.floor(docId / DOC_IDS_PER_SECOND) * 1000;

/**
 * What a cursor and a stored ranking belong to: a digest of the Projects covered, a dot, and a digest of the question, its
 * filters and the search it was put to, which lists plans and reads meaning its own way. The Projects themselves are the
 * key, not a revision number, which a rewind takes back.
 */
export async function searchBinding(surface: 'project' | 'across', projects: readonly string[], request: SearchRequest): Promise<string> {
  const asked = [surface, request.sections, request.types, request.sourceTerms, request.mode, request.match, request.order, request.filters];
  const digests = await Promise.all([[...projects].sort(), asked].map((part) => sha256Hex(JSON.stringify(part))));
  return digests.map((digest) => digest.slice(0, 32)).join('.');
}

/** A safe integer and its separator, written out. */
const ID_CHARS = String(Number.MAX_SAFE_INTEGER).length + 1;
/**
 * The longest cursor this search writes, base64url: a ranking cursor names at most a page of listed ids (one hit each at
 * most), one fence per kind, its position and its binding.
 */
const CURSOR_MAX_CHARS = Math.ceil(((2 * SEARCH_MAX_LIMIT + 8) * ID_CHARS + 256 + SEARCH_QUERY_MAX_CHARS * 2) * 4 / 3);

/** Where a page ends: after a document listed by time, after page one of a ranking, or at a place in a stored ranking. */
export type SearchCursor =
  | { o: 't'; b: string; a: number; k?: number; q?: string[] }
  | { o: 'r'; b: string; f: Partial<Record<DocumentKind, number>>; l: [number, number][]; q?: string[] }
  | { o: 'w'; b: string; s: string; r: number; n: number; q?: string[] };

export function encodeCursor(cursor: SearchCursor): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(cursor))) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const foreign = () => refuseSearch('cursor_foreign', 'cursor is not one this search returned: send the nextCursor of the previous page of the same search, or none for the first page');

const scopeChanged = () => refuseSearch('cursor_expired', 'the Projects this search covers changed since its first page: request the first page again, with no cursor, to start over');

const BINDING = /^[0-9a-f]{32}\.[0-9a-f]{32}$/;
const PLAN_HASH_MAX = 0xffffffff;

/**
 * A cursor is the caller's text, whoever wrote it: every field is held to a closed set or a range here, and nothing else
 * of it is read. `kinds` are the ones this request searches, so a cursor never names what its search would not.
 */
export function decodeCursor(value: string, binding: string, kinds: readonly DocumentKind[]): SearchCursor | SearchRefusal {
  if (value.length > CURSOR_MAX_CHARS || !/^[A-Za-z0-9_-]+$/.test(value)) return foreign();
  let parsed: unknown;
  try {
    const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return foreign(); }
  const c = parsed as Record<string, unknown>;
  if (typeof c !== 'object' || c === null || typeof c.b !== 'string' || !BINDING.test(c.b)) return foreign();
  if (c.b !== binding) return c.b.split('.')[1] === binding.split('.')[1] ? scopeChanged() : foreign();
  if (c.q !== undefined && (!Array.isArray(c.q) || c.q.length === 0 || c.q.length > SEARCH_MAX_TERMS || !c.q.every((term) => typeof term === 'string'))) return foreign();
  const selected = c.q === undefined ? {} : { q: c.q as string[] };
  const natural = (value: unknown, most = Number.MAX_SAFE_INTEGER): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= most;
  if (c.o === 't' && natural(c.a) && (c.k === undefined || natural(c.k, PLAN_HASH_MAX))) {
    return { o: 't', b: binding, a: c.a, ...selected, ...(c.k === undefined ? {} : { k: c.k }) };
  }
  const fences = (value: unknown): value is Partial<Record<DocumentKind, number>> => typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([kind, id]) => kinds.some((searched) => searched === kind) && natural(id));
  const keys = (value: unknown): value is [number, number][] => Array.isArray(value) && value.length <= SEARCH_MAX_LIMIT
    && value.every((key) => Array.isArray(key) && key.length === 2 && natural(key[0]) && natural(key[1], PLAN_HASH_MAX));
  if (c.o === 'r' && fences(c.f) && keys(c.l)) return { o: 'r', b: binding, f: c.f, l: c.l, ...selected };
  if (c.o === 'w' && typeof c.s === 'string' && natural(c.r) && natural(c.n)) return { o: 'w', b: binding, s: c.s, r: c.r, n: c.n, ...selected };
  return foreign();
}
