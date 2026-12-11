import {
  isCurrentSearchStatus, SEARCH_STOPWORDS, SEARCH_WINDOW, SEARCH_WINDOW_TTL_MS, type SearchAcrossAnswer, type SearchAcrossResult, type SearchAnswer, type SearchCoverage, type SearchOptions,
  type SearchResult,
} from '@goondocks/myco-shared/search-types';
import { classify, emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import type { ProjectSet, ReadScope } from '../read/scope.js';
import { embedding_semanticSearch as semanticSearch, type embedding_SemanticSearch as SemanticSearch } from '../read/catalog/embedding.js';
import { EmbeddingUnavailable } from './embedding/provider.js';
import { pendingSearchBlobs } from '../db/search/blob-index.js';
import { plansOfDocuments, reachProjects, readWindows, searchIndexReadiness } from '../db/search/documents.js';
import { heldWindow, storeWindow } from '../db/search/result-windows.js';
import {
  decodeCursor, docIdRange, documentKinds, encodeCursor, recordMs, searchBinding, searchRequest, SearchRefused, windowExpression,
  type DocumentKind, type SearchCursor, type SearchRequest,
} from './search-query.js';
import { entryKey, matchingPlanDocuments, rankWindow, type KindWindow, type RankedEntry, type RankedWindow } from './search-ranking.js';
import { pageOfHits, SEARCH_PAGE_BATCH, type PageInput } from './search-hits.js';
import { selectSearchWords } from './search-words.js';
import { sessionQuietBefore } from './session-quiet.js';

/**
 * Shared search for HTTP, MCP, curation and near-match. The first window admits relevance by capped word frequency and writes nothing. Its first continuation stores
 * the re-read order without the listed entries; remaining matches continue in ranked historical windows,
 * excluding the global candidates. Time order walks one type oldest first. Answers never count their matches.
 */

export async function resolveSemanticSearch(env: ServerEnv): Promise<SemanticSearch | null> {
  if (env.vectors === undefined) return null;
  const provider = await env.embeddingProvider?.();
  return provider == null ? null : { provider, vectors: env.vectors };
}

/** Who continues a search: a stored ranking answers only the reader that stored it. */
type SearchReader = string;

/**
 * One Project's search: words, or meaning where the Deployment has a provider and the request allows it. A first page by
 * meaning also reads a word window beside it, and lists first the records it finds holding every searched word.
 */
export async function searchDeployment(env: ServerEnv, scope: ReadScope, options: SearchOptions, reader: SearchReader, now = Date.now()): Promise<SearchAnswer> {
  const request = searchRequest(options);
  const coverage = await coverageOf(env, scope.projectId);
  let fallback: SearchAnswer['fallback_reason'];
  if (request.mode !== 'fts' && request.order === 'relevance' && request.cursor === null && request.match === 'all') {
    if (request.types.every(type => type === 'card')) fallback = 'no_vectors';
    else if (request.filters.status !== undefined && !isCurrentSearchStatus('plan', request.filters.status)
      && request.types.some(type => type === 'spore')) fallback = 'history';
    else {
      const semantic = await resolveSemanticSearch(env);
      if (semantic !== null) {
        const quietBefore = await sessionQuietBefore(env, now);
        const search: WordSearch = { env, projects: [scope.projectId], reach: `project:${scope.projectId}`, request: { ...request }, reader, now, coverage };
        const [meaning, words] = await Promise.allSettled([semanticSearch(env.db, scope, semantic, documentKinds(request).filter(kind => kind !== 'chunk'),
          { ...request.filters, query: options.query }, request.limit, quietBefore), placementWindow(search, quietBefore)]);
        if (meaning.status === 'rejected') {
          if (!(meaning.reason instanceof EmbeddingUnavailable)) throw meaning.reason;
          fallback = 'provider_unavailable';
        } else if (!meaning.value.filtered && meaning.value.hits.length > 0) {
          const answer: SearchAnswer = { hits: meaning.value.hits, mode: 'semantic', provider_unavailable: false, coverage, partial: false, asOf: now, nextCursor: null };
          // The word window only places hits: when it or the read of its hits fails, meaning answers as it would alone.
          try {
            if (words.status === 'rejected') throw words.reason;
            return await placedByWords(search, words.value, answer);
          } catch (error) {
            emit({ kind: 'search_placement_failed', projectId: scope.projectId, error_class: classify(error) });
            return answer;
          }
        } else fallback = meaning.value.filtered ? 'filtered' : 'empty_semantic';
      } else fallback = 'provider_unavailable';
    }
  }
  const answer = await wordSearch({ env, projects: [scope.projectId], reach: `project:${scope.projectId}`, request, reader, now, coverage });
  return {
    ...answer, hits: answer.hits.map(({ projectId: _projectId, ...hit }) => hit), mode: 'fts',
    provider_unavailable: fallback === 'provider_unavailable', ...(fallback === undefined ? {} : { fallback_reason: fallback }),
  };
}

/** The word window a first page by meaning places hits from: ranked as page one of a word search, plan body passages left out. Writes nothing. */
interface PlacementWindow { window: RankedWindow | null; input: (scores: ReadonlyMap<number, number>) => PageInput }

async function placementWindow(search: WordSearch, quietBefore: number): Promise<PlacementWindow> {
  const { env, projects, request } = search;
  // A passage of a stored body is shared by every plan holding it: placement reads a plan's own document alone, as meaning does.
  const kinds = documentKinds(request).filter((kind) => kind !== 'chunk');
  const input = (scores: ReadonlyMap<number, number>): PageInput => ({ db: env.db, projects, request, scores, quietBefore });
  if (kinds.length === 0) return { window: null, input };
  await selectSearchWords(env.db, projects, request, { probe: true, kinds });
  const { high } = docIdRange(request.filters);
  return { window: await rankWindow(env.db, projects, request, { highs: Object.fromEntries(kinds.map((kind) => [kind, high])) }), input };
}

/** A hit's identity across the two orders: a card's turn key names a turn only within its session. */
const placedKey = (hit: SearchResult) => JSON.stringify([hit.type, hit.type === 'card' ? hit.session_id ?? null : null, hit.id]);

/**
 * The meaning answer with the word window's hits a selective word admitted placed first, each holding every searched
 * word and marked `placed_by: "words"` with its word score: those meaning also found, in meaning order, then the rest in
 * word order, then the meaning hits not placed. With none to place, the meaning answer as it came.
 */
async function placedByWords(search: WordSearch, placement: PlacementWindow, answer: SearchAnswer): Promise<SearchAnswer> {
  const { window } = placement;
  if (window === null) return answer;
  // A meaning hit's record is the source a word document names: meaning lists sessions, spores and plans by their ids.
  const meaningRank = new Map(answer.hits.map((hit, rank) => [JSON.stringify([hit.type, hit.id]), rank]));
  const rankOf = (entry: RankedEntry) => meaningRank.get(window.sources.get(entry.id) ?? '') ?? Infinity;
  const selective = window.entries.filter((entry) => window.selective.has(entry.id));
  const entries = [...selective.filter((entry) => rankOf(entry) !== Infinity).sort((a, b) => rankOf(a) - rankOf(b)),
    ...selective.filter((entry) => rankOf(entry) === Infinity)];
  if (entries.length === 0) return answer;
  const page = await pageOfHits(placement.input(window.scores), entries, 0);
  if (page.hits.length === 0) return answer;
  const placed = page.hits.map(({ projectId: _projectId, ...hit }): SearchResult => ({ ...hit, placed_by: 'words' }));
  const listed = new Set(placed.map(placedKey));
  return {
    ...answer, hits: [...placed, ...answer.hits.filter((hit) => !listed.has(placedKey(hit)))].slice(0, search.request.limit),
    ...(search.request.wordTruncation === undefined ? {} : { wordTruncation: search.request.wordTruncation }),
  };
}

/** A search across Projects: every Project accepting capture, or the ones named; always words alone. */
export async function searchAcross(env: ServerEnv, set: ProjectSet, options: SearchOptions, reader: SearchReader, now = Date.now()): Promise<SearchAcrossAnswer> {
  const request = searchRequest(options);
  if (request.mode === 'semantic') throw new SearchRefused('invalid_query', 'semantic search reads one project; across projects send mode auto or fts');
  const projects = await reachProjects(env.db, set.all ? null : set.projectIds);
  const answer = await wordSearch({ env, projects, reach: set.all ? 'all' : `named:${[...set.projectIds].sort().join(',')}`, request, reader, now, coverage: await coverageOf(env, set) });
  return { ...answer, mode: 'fts', provider_unavailable: false };
}

async function coverageOf(env: ServerEnv, reach: string | ProjectSet): Promise<SearchCoverage> {
  const [state, pendingBlobs] = await Promise.all([searchIndexReadiness(env.db), pendingSearchBlobs(env.db, reach)]);
  return { state, pendingBlobs, horizon: null };
}

type WordAnswer = Omit<SearchAcrossAnswer, 'mode' | 'provider_unavailable'>;

/** One word search: where it reads, what it asks, who asks, and what the answer reports covered. */
interface WordSearch {
  env: ServerEnv; projects: readonly string[]; reach: string; request: SearchRequest; reader: SearchReader; now: number; coverage: SearchCoverage;
}

/** A word search with the binding its cursors carry and the page input its rankings feed. */
interface Walk extends WordSearch { binding: string; input: (scores: ReadonlyMap<number, number> | null) => PageInput }

/** An empty first page of a match-all search of several words names the searched-word count and the next call. */
function emptyMatchNote(request: SearchRequest, answer: WordAnswer): string | undefined {
  if (request.cursor !== null || request.match !== 'all' || request.frequencies === undefined) return;
  const searched = request.terms.length;
  if (answer.hits.length > 0 || answer.nextCursor !== null || searched < 2) return;
  return `No record holds all ${searched} searched words. Next call: myco_search with the same query and match: "any", or one subject per search.`;
}

async function wordSearch(search: WordSearch): Promise<WordAnswer> {
  const answer = await wordSearchPage(search);
  const note = emptyMatchNote(search.request, answer);
  return {
    ...answer, ...(search.request.wordTruncation === undefined ? {} : { wordTruncation: search.request.wordTruncation }),
    ...(note === undefined ? {} : { note }),
  };
}

async function wordSearchPage(search: WordSearch): Promise<WordAnswer> {
  const { env, projects, request, reader, now, coverage } = search;
  const kinds = documentKinds(request);
  const empty: WordAnswer = { hits: [], coverage, partial: false, asOf: now, nextCursor: null };
  const binding = searchBinding(search.reach, request);
  const cursor = request.cursor === null ? null : decodeCursor(request.cursor, binding);
  if (kinds.length === 0 || projects.length === 0) return empty;
  await selectSearchWords(env.db, projects, request, { held: cursor?.q, probe: request.order === 'relevance' && (cursor === null || cursor.o === 'r'), highs: cursor?.o === 'r' ? cursor.f : undefined });
  const quietBefore = await sessionQuietBefore(env, now);
  const walk: Walk = { ...search, binding, input: (scores) => ({ db: env.db, projects, request, scores, quietBefore }) };
  const input = walk.input;
  if (request.order === 'time') return timePage(walk, kinds, cursor?.o === 't' ? cursor : null);
  if (cursor?.o === 't') throw new SearchRefused('cursor_foreign', 'cursor belongs to a search by time: send it with order=time, or send none for the first page');
  if (cursor === null) {
    const { high } = docIdRange(request.filters);
    const window = await rankWindow(env.db, projects, request, { highs: Object.fromEntries(kinds.map((kind) => [kind, high])) });
    const page = await pageOfHits(input(window.scores), window.entries, 0);
    const more = page.next < window.entries.length || anyPartial(window.kinds);
    const listed = window.entries.slice(0, page.next).map(entryKey).filter(([id, plan]) => page.listed.has(`${id}:${plan}`));
    return answerOf(page.hits, window.kinds, now, coverage, more ? encodeCursor({ o: 'r', b: binding, at: now, f: window.fences, l: listed, q: request.terms }) : null);
  }
  if (cursor.o === 'r') {
    const window = await rankWindow(env.db, projects, request, { highs: cursor.f, listed: cursor.l.map(([id]) => id) });
    const listed = new Set(cursor.l.map(([id, plan]) => `${id}:${plan}`));
    const entries = window.entries.filter((entry) => !listed.has(entryKey(entry).join(':')));
    const state: WindowState = { search_id: crypto.randomUUID(), round: 0, asof: now, entries, kinds: window.kinds, scores: window.scores };
    // Read again from its start, without what page one listed: a window that moved since hides nothing. A continuation
    // that finds nothing left in it opens the next older window in the same request.
    return entries.length === 0 ? olderWindow(walk, state) : continueWindow(walk, state, 0, { olderWhenEmpty: true });
  }
  if (cursor.o !== 'w') throw new SearchRefused('cursor_foreign', 'cursor is not one this search returned: send none for the first page');
  const held = await heldWindow(env.db, cursor.s, now);
  const expired = new SearchRefused('cursor_expired', `this search's later pages expired (they last ${SEARCH_WINDOW_TTL_MS / 60_000} minutes after the ranking): request the first page again, with no cursor, to start over`);
  if (held === null || held.round !== cursor.r) throw expired;
  if (held.reader !== reader || held.binding !== binding) throw new SearchRefused('cursor_foreign', 'cursor belongs to another reader or search: request the first page again without a cursor');
  const stored = JSON.parse(held.hits) as [number, number, string[]?][];
  const kindsHeld = JSON.parse(held.kinds) as Partial<Record<DocumentKind, KindWindow>>;
  if (cursor.n < stored.length) {
    const entries = stored.map(([id, , plans]): RankedEntry => (plans === undefined ? { id } : { id, plans }));
    return continueWindow(walk, { search_id: held.search_id, round: held.round, asof: Number(held.asof), entries, kinds: kindsHeld,
      scores: new Map(stored.map(([id, score]) => [id, score])), stored: true }, cursor.n);
  }
  return olderWindow(walk, { search_id: held.search_id, round: held.round, asof: Number(held.asof), entries: [], kinds: kindsHeld, scores: new Map(), stored: true });
}

/** The first page of the window below `state`'s partial kinds, or no more when none is partial. */
async function olderWindow(walk: Walk, state: WindowState): Promise<WordAnswer> {
  const { env, projects, request, now, coverage } = walk;
  const older = Object.fromEntries(Object.entries(state.kinds).filter(([, kind]) => kind!.partial).map(([name, kind]) => [name, kind!.resume ?? kind!.low - 1]));
  if (Object.keys(older).length === 0) return { hits: [], coverage, partial: false, asOf: state.asof, nextCursor: null };
  const window: RankedWindow = await rankWindow(env.db, projects, request, { highs: older, previous: state.kinds });
  // A ranking already stored under this search is replaced by the next round; a new one starts at round 0.
  const round = state.stored === true ? state.round + 1 : state.round;
  return continueWindow(walk, { search_id: state.search_id, round, asof: now, entries: window.entries, kinds: window.kinds, scores: window.scores }, 0);
}

const anyPartial = (kinds: Partial<Record<DocumentKind, KindWindow>>) => Object.values(kinds).some((kind) => kind!.partial);

function answerOf(hits: SearchAcrossResult[], kinds: Partial<Record<DocumentKind, KindWindow>>, asOf: number, coverage: SearchCoverage, nextCursor: string | null): WordAnswer {
  const partial = anyPartial(kinds);
  const candidateWords = Object.entries(kinds).flatMap(([kind, held]) => held?.omitted?.length ? [{ kind: kind as DocumentKind, omitted: held.omitted }] : []);
  const lows = Object.values(kinds).filter((kind) => kind!.partial && kind!.resume === undefined).map((kind) => recordMs(kind!.low));
  return { hits, coverage: { ...coverage, horizon: lows.length > 0 ? Math.min(...lows) : null }, partial, asOf, nextCursor, ...(candidateWords.length === 0 ? {} : { candidateWords }) };
}

interface WindowState {
  search_id: string; round: number; asof: number; entries: RankedEntry[]; kinds: Partial<Record<DocumentKind, KindWindow>>;
  scores: ReadonlyMap<number, number>; stored?: true;
}

/** A page of a ranking from `from`; a ranking not yet stored is stored once when a page follows it. */
async function continueWindow(walk: Walk, state: WindowState, from: number, options: { olderWhenEmpty?: boolean } = {}): Promise<WordAnswer> {
  const { env, reader, binding, now, coverage } = walk;
  const page = await pageOfHits(walk.input(state.scores), state.entries, from);
  if (options.olderWhenEmpty === true && page.hits.length === 0 && page.next >= state.entries.length) return olderWindow(walk, state);
  const more = page.next < state.entries.length || anyPartial(state.kinds);
  if (more && state.stored !== true) {
    await storeWindow(env.db, {
      search_id: state.search_id, reader, binding, asof: state.asof, expires_at: now + SEARCH_WINDOW_TTL_MS, round: state.round,
      kinds: JSON.stringify(state.kinds),
      hits: JSON.stringify(state.entries.map((entry) => [entry.id, state.scores.get(entry.id) ?? 0, ...(entry.plans === undefined ? [] : [entry.plans])])),
    }, now);
  }
  return answerOf(page.hits, state.kinds, state.asof, coverage,
    more ? encodeCursor({ o: 'w', b: binding, s: state.search_id, r: state.round, n: page.next, ...(walk.request.wordTruncation === undefined ? {} : { q: walk.request.terms }) }) : null);
}

/**
 * One type's matches oldest first, after the last one listed: each page a bounded walk upward by `doc_id`. A page that
 * stops between two plans of one shared body names the last plan it examined there, and the next page resumes after it.
 */
async function timePage(walk: Walk, kinds: readonly DocumentKind[], after: { a: number; k?: number } | null): Promise<WordAnswer> {
  const { env, projects, request, binding, now, coverage } = walk;
  const input = walk.input(null);
  const range = docIdRange(request.filters);
  let low = after === null ? range.low : after.k === undefined ? after.a + 1 : after.a;
  const hits: SearchAcrossResult[] = [];
  let examined = 0;
  let more = false;
  let last = after?.a ?? null;
  let lastPlan: number | undefined;
  const step = Math.max(request.limit + 1, SEARCH_PAGE_BATCH);
  while (hits.length < request.limit && examined < SEARCH_WINDOW) {
    const found = (await readWindows(env.db, kinds.map((kind) => ({ match: windowExpression(kind, projects, request), low, high: range.high, limit: step, direction: 'oldest' as const })))).windows;
    const full = found.filter((ids) => ids.length === step);
    const cut = full.length === 0 ? Infinity : Math.min(...full.map((ids) => ids.at(-1)!));
    const ids = found.flat().filter((id) => id < cut || full.length === 0).sort((a, b) => a - b);
    if (ids.length === 0) { more = false; break; }
    const entries = (await oldestOwners(walk, kinds, ids))
      .filter((entry) => after?.k === undefined || entry.id !== after.a || entryKey(entry)[1] > after.k);
    const page = await pageOfHits({ ...input, request: { ...request, limit: request.limit - hits.length } }, entries, 0);
    hits.push(...page.hits);
    examined += page.next;
    // Documents between listed entries own no plan, so the walk stands after the last entry examined, or after the batch.
    const stopped = page.next < entries.length ? entries[page.next - 1] : undefined;
    last = page.next < entries.length ? stopped?.id ?? last : ids.at(-1)!;
    lastPlan = stopped !== undefined && entries[page.next]!.id === stopped.id ? entryKey(stopped)[1] : undefined;
    more = page.next < entries.length || full.length > 0;
    if (!more || page.next < entries.length) break;
    low = last! + 1;
  }
  more ||= examined >= SEARCH_WINDOW;
  return { hits, coverage, partial: false, asOf: now, nextCursor: more && last !== null ? encodeCursor({ o: 't', b: binding, a: last, ...(request.wordTruncation === undefined ? {} : { q: request.terms }), ...(lastPlan === undefined ? {} : { k: lastPlan }) }) : null };
}

/**
 * Time-ordered `ids` as entries: a plan is listed once, at the oldest of its documents (its own or a chunk of its body)
 * that matches.
 */
async function oldestOwners(walk: Walk, kinds: readonly DocumentKind[], ids: readonly number[]): Promise<RankedEntry[]> {
  if (!kinds.includes('plan') && !kinds.includes('chunk')) return ids.map((id) => ({ id }));
  const plans = await plansOfDocuments(walk.env.db, ids);
  const matching = await matchingPlanDocuments(walk.env.db, walk.projects, walk.request, [...new Set([...plans.values()].flat())]);
  const oldest = new Map([...matching].map(([plan, docs]) => [plan, Math.min(...docs.map((doc) => doc.doc_id))]));
  return ids.flatMap((id) => {
    const owned = (plans.get(id) ?? []).filter((plan) => oldest.get(plan) === id).map((plan) => ({ id, plans: [plan] }));
    return owned.sort((x, y) => entryKey(x)[1] - entryKey(y)[1]);
  });
}

/**
 * The active spores of one Project sharing `words`, with common-word candidate admission and no stored first page.
 */
export async function sporesSharingWords(env: ServerEnv, scope: ReadScope, words: readonly string[], options: { limit: number; window: number; now?: number }): Promise<string[]> {
  const kept = words.filter((word) => !SEARCH_STOPWORDS.includes(word));
  if (kept.length === 0) return [];
  const request = { ...searchRequest({ query: kept.join(' '), type: 'spore', status: 'active', match: 'any', mode: 'fts', limit: options.limit }), window: options.window };
  const answer = await wordSearch({ env, projects: [scope.projectId], reach: `project:${scope.projectId}`, request, reader: 'near-match',
    now: options.now ?? Date.now(), coverage: { state: 'ready', pendingBlobs: 0, horizon: null } });
  return answer.hits.map((hit) => hit.id);
}
