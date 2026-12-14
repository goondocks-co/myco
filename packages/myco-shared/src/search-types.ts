import { defaultSearchPlan } from './member-protocol.js';
import type { Decoded, Refusal, UnknownValue } from './contract.js';
import type { searchContract } from './search-contract.js';

/** The kinds of record a search answers with. A card is one turn of a conversation. */
export const SEARCH_TYPES = ['session', 'spore', 'plan', 'card'] as const;
export type SearchType = typeof SEARCH_TYPES[number];
export const SEARCH_API_LIMIT = 20;
export const SEARCH_TOOL_LIMIT = 10;
export const SEARCH_PREVIEW_CHARS = 300;
export const SEARCH_MAX_LIMIT = 100;
/** The longest query a search accepts, in characters. */
export const SEARCH_QUERY_MAX_CHARS = 512;
/** The most words a search matches; words in `SEARCH_STOPWORDS` are not counted. */
export const SEARCH_MAX_TERMS = 16;
/** A word found in at most this many scoped documents brings all of them into the first ranking, however old. */
export const SEARCH_WORD_CEILING = 128;
/**
 * The newest matches one ranking reads, shared among kinds; less common words add their older matches to it.
 * When more may match, the answer is `partial`;
 * later pages finish the stored ranking then continue through the remaining matches in historical windows.
 */
export const SEARCH_WINDOW = 500;
/** Relative weights of word presence in the headline and body. */
export const SEARCH_RELEVANCE_WEIGHTS = { headline: 2, body: 1 } as const;
/** How long a search's later pages stay available after its ranking is stored. */
export const SEARCH_WINDOW_TTL_MS = 15 * 60_000;
/** Common English words a search ignores: they name nothing a record is about. */
export const SEARCH_STOPWORDS: readonly string[] = [
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'has', 'have', 'if', 'in', 'into', 'is', 'it', 'its',
  'of', 'on', 'or', 'that', 'the', 'their', 'then', 'there', 'these', 'this', 'to', 'was', 'were', 'will', 'with',
];

export const SEARCH_CURRENT_STATUSES = { spore: ['active'], plan: defaultSearchPlan.values } as const;

/** Sessions and cards remain browsable regardless of whether their conversation has ended. */
export const isCurrentSearchStatus = (type: SearchType, status: string): boolean =>
  type !== 'spore' && type !== 'plan' || (SEARCH_CURRENT_STATUSES[type] as readonly string[]).includes(status);

export const SEARCH_FILTER_TYPES = [...SEARCH_TYPES, 'all'] as const;
export const SEARCH_ACROSS_MODES = ['fts'] as const;
export const SEARCH_ANSWER_MODES = ['semantic', ...SEARCH_ACROSS_MODES] as const;
export const SEARCH_MODES = ['auto', ...SEARCH_ANSWER_MODES] as const;
export const SEARCH_PENDING_STATES = ['building'] as const;
export const SEARCH_COVERAGE_STATES = ['ready', ...SEARCH_PENDING_STATES] as const;
export const RELEASE_STATES = ['unreconciled', 'released', 'merged_unreleased', 'not_on_release_line', 'unknown'] as const;
export const RELEASE_CONFIDENCE = ['high', 'medium', 'low'] as const;
export const queryBounds = { maxLength: SEARCH_QUERY_MAX_CHARS, minLength: 1 } as const;
export const limitBounds = { minimum: 1, maximum: SEARCH_MAX_LIMIT } as const;
export const SEARCH_MATCHES = ['all', 'any'] as const;
export const SEARCH_ORDERS = ['relevance', 'time'] as const;
export const SEARCH_FALLBACKS = ['no_vectors', 'history', 'empty_semantic', 'provider_unavailable', 'filtered', 'match_all'] as const;
export const SEARCH_REFUSALS = ['invalid_query', 'stopwords_only', 'cursor_expired', 'cursor_foreign'] as const;
export const SEARCH_DOCUMENT_KINDS = [...SEARCH_TYPES, 'chunk', 'section'] as const;

/** Wire input before admission, including unrecognised filter text. */
export type SearchOptions = { [K in keyof SearchInput]: SearchInput[K] extends string | UnknownValue | undefined ? string : SearchInput[K] };
export type SearchInput = Decoded<typeof searchContract.options>;
export type SearchRefusal = Refusal<typeof SEARCH_REFUSALS[number]>;
export const SEARCH_REFUSAL_STATUS = {
  invalid_query: 400, stopwords_only: 400, cursor_expired: 410, cursor_foreign: 400,
} satisfies Record<SearchRefusal['code'], 400 | 410>;
export type SearchAnswer = Decoded<typeof searchContract.answer>;
export type SearchAcrossAnswer = Decoded<typeof searchContract.across>;
export type SearchResult = SearchAnswer['hits'][number];
export type SearchAcrossResult = SearchAcrossAnswer['hits'][number];
export type SearchCoverage = SearchAnswer['coverage'];
export type SearchTurn = NonNullable<SearchResult['turn']>;
export type ReleaseAnnotation = NonNullable<SearchResult['release']>;
