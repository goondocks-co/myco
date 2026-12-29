import { isRefusal } from '@goondocks/myco-shared/contract';
import {
  isCurrentSearchStatus, SEARCH_STOPWORDS, SEARCH_WINDOW, SEARCH_WINDOW_TTL_MS, type SearchAcrossAnswer, type SearchAcrossResult, type SearchAnswer, type SearchCoverage, type SearchRefusal,
} from '@goondocks/myco-shared/search-types';
import { fuseWindow } from './search-fusion.js';
import { bestFirst } from './search-order.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import type { AdmittedProjects, ProjectKey } from '../read/scope.js';
import { type embedding_SemanticSearch as SemanticSearch } from '../read/catalog/embedding.js';
import { EmbeddingUnavailable } from './embedding/provider.js';
import { pendingSearchBlobs } from '../db/search/blob-index.js';
import { plansOfDocuments, reachProjects, oldestWindows, searchIndexReadiness } from '../db/search/documents.js';
import { heldWindow, storeWindow } from '../db/search/result-windows.js';
import {
  decodeCursor, docIdRange, documentKinds, encodeCursor, recordMs, searchBinding, searchRequest, refuseSearch, windowExpression,
  type DocumentKind, type SearchRequest,
} from './search-query.js';
import { entryKey, knowledgeFirst, matchingPlanDocuments, rankWindow, type KindWindow, type RankedEntry, type RankedWindow } from './search-ranking.js';
import { admittedEntries, pageOfHits, SEARCH_PAGE_BATCH, type PageInput } from './search-hits.js';
import { selectSearchWords } from './search-words.js';
import { resolveSemanticSearch } from './semantic-search.js';
import { sessionQuietBefore } from './session-quiet.js';

/** Who continues a search: a stored ranking answers only the reader that stored it. Null is the search check, which nobody continues or judges: nothing of its searches is kept. */
type SearchReader = string | null;

/** Both front doors ask for the same ranking. A fused continuation uses its held order and never embeds again. */
export async function searchDeployment(env: ServerEnv, scope: ProjectKey, request: SearchRequest, reader: SearchReader, now = Date.now()) {
  const search: WordSearch = { surface: 'project', env, projects: [scope.projectId], request, reader, now,
    coverage: await coverageOf(env, scope.projectId) };
  if (request.mode !== 'fts' && request.order === 'relevance') {
    if (request.types.every(type => type === 'card')) search.fallback = 'no_vectors';
    else if (request.filters.status !== undefined && !isCurrentSearchStatus('plan', request.filters.status)
      && request.types.includes('spore')) search.fallback = 'history';
    else if (request.explicitMatchAll) search.fallback = 'match_all';
    else if (request.cursor === null) {
      const semantic = await resolveSemanticSearch(env);
      if (semantic === null) search.fallback = 'provider_unavailable';
      else search.meaning = { semantic, query: request.query };
    }
  }
  const answer = await wordSearch(search);
  if (isRefusal(answer)) return answer;
  const fallback = search.fallback;
  return {
    ...answer, hits: answer.hits.map(({ projectId: _projectId, ...hit }) => hit),
    mode: search.fused ? 'semantic' as const : 'fts' as const,
    provider_unavailable: fallback === 'provider_unavailable', ...(fallback === undefined ? {} : { fallback_reason: fallback }),
  };
}

/** A search across Projects: every Project accepting capture, or the ones named; always words alone. */
export async function searchAcross(env: ServerEnv, admitted: AdmittedProjects, request: SearchRequest, reader: SearchReader, now = Date.now()) {
  if (request.mode === 'semantic') return refuseSearch('invalid_query', 'semantic search reads one project; across projects send mode auto or fts');
  const projects = await reachProjects(env.db, admitted);
  const answer = await wordSearch({ surface: 'across', env, projects, request, reader, now, coverage: await coverageOf(env, admitted) });
  if (isRefusal(answer)) return answer;
  return { ...answer, mode: 'fts' as const, provider_unavailable: false as const };
}

async function coverageOf(env: ServerEnv, reach: string | AdmittedProjects): Promise<SearchCoverage> {
  const [state, pendingBlobs] = await Promise.all([searchIndexReadiness(env.db), pendingSearchBlobs(env.db, reach)]);
  return { state, pendingBlobs, horizon: null };
}

type WordAnswer = Omit<SearchAcrossAnswer, 'mode' | 'provider_unavailable'>;

/** One word search: where it reads, what it asks, who asks, and what the answer reports covered. */
interface WordSearch {
  meaning?: { semantic: SemanticSearch; query: string };
  fallback?: SearchAnswer['fallback_reason'];
  fused?: boolean;
  surface: 'project' | 'across'; env: ServerEnv; projects: readonly string[]; request: SearchRequest; reader: SearchReader; now: number; coverage: SearchCoverage;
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

async function wordSearch(search: WordSearch): Promise<WordAnswer | SearchRefusal> {
  const answer = await wordSearchPage(search);
  if (isRefusal(answer)) return answer;
  const note = emptyMatchNote(search.request, answer);
  return {
    ...answer, ...(search.request.wordTruncation === undefined ? {} : { wordTruncation: search.request.wordTruncation }),
    ...(note === undefined ? {} : { note }),
  };
}

async function wordSearchPage(search: WordSearch): Promise<WordAnswer | SearchRefusal> {
  const { surface, env, projects, request, reader, now, coverage } = search;
  const kinds = documentKinds(request);
  const empty: WordAnswer = { hits: [], coverage, partial: false, asOf: now, nextCursor: null };
  const binding = await searchBinding(surface, projects, request);
  const cursor = request.cursor === null ? null : decodeCursor(request.cursor, binding, kinds);
  if (cursor && isRefusal(cursor)) return cursor;
  if (kinds.length === 0 || projects.length === 0) return empty;
  const refused = await selectSearchWords(env.db, projects, request, { held: cursor?.q, probe: request.order === 'relevance' && (cursor === null || cursor.o === 'r'), highs: cursor?.o === 'r' ? cursor.f : undefined });
  if (refused) return refused;
  const quietBefore = await sessionQuietBefore(env, now);
  const walk: Walk = { ...search, binding, input: (scores) => ({ db: env.db, projects, request, scores, quietBefore }) };
  const input = walk.input;
  if (request.order === 'time') return timePage(walk, kinds, cursor?.o === 't' ? cursor : null);
  if (cursor?.o === 't') return refuseSearch('cursor_foreign', 'cursor belongs to a search by time: send it with order=time, or send none for the first page');
  if (cursor === null) {
    const { high } = docIdRange(request.filters);
    const window = await rankWindow(env.db, projects, request, { highs: Object.fromEntries(kinds.map((kind) => [kind, high])) });
    if (search.meaning) {
      try {
        const result = await fuseWindow(input(window.scores), search.meaning.semantic, search.meaning.query, window);
        if (typeof result === 'string') search.fallback = result;
        else {
          walk.fused = search.fused = true;
          const fused = { ...window, ...result };
          await bestFirst(env, input(fused.scores), fused, { question: search.meaning.query, now, kept: reader !== null });
          knowledgeFirst(fused);
          return continueWindow(walk, { search_id: `fused-${crypto.randomUUID()}`, round: 0, asof: now, ...fused }, 0);
        }
      } catch (error) {
        if (!(error instanceof EmbeddingUnavailable)) throw error;
        search.fallback = 'provider_unavailable';
      }
    }
    // A search across Projects is words alone, as its page says: no text leaves for a model, and there is no one Project to list a decision under.
    const moved = surface === 'project' && request.mode !== 'fts' && !request.explicitMatchAll && await bestFirst(env, input(window.scores), window, { question: request.query, now, kept: reader !== null });
    if (request.sections) knowledgeFirst(window);
    // Only a stored ranking keeps a decision model's order for the pages after this one.
    if (moved) return continueWindow(walk, { search_id: crypto.randomUUID(), round: 0, asof: now, entries: window.entries, kinds: window.kinds, scores: window.scores }, 0);
    const page = await pageOfHits(input(window.scores), window.entries, 0);
    const more = page.next < window.entries.length || anyPartial(window.kinds);
    const listed = window.entries.slice(0, page.next).map(entryKey).filter(([id, plan]) => page.listed.has(`${id}:${plan}`));
    return answerOf(page.hits, window.kinds, now, coverage, more ? encodeCursor({ o: 'r', b: binding, f: window.fences, l: listed, q: request.terms }) : null);
  }
  if (cursor.o === 'r') {
    const window = await rankWindow(env.db, projects, request, { highs: cursor.f, listed: cursor.l.map(([id]) => id) });
    if (request.sections) knowledgeFirst(window);
    const listed = new Set(cursor.l.map(([id, plan]) => `${id}:${plan}`));
    const entries = window.entries.filter((entry) => !listed.has(entryKey(entry).join(':')));
    const state: WindowState = { search_id: crypto.randomUUID(), round: 0, asof: now, entries, kinds: window.kinds, scores: window.scores };
    // Read again from its start, without what page one listed: a window that moved since hides nothing. A continuation
    // that finds nothing left in it opens the next older window in the same request.
    return entries.length === 0 ? olderWindow(walk, state) : continueWindow(walk, state, 0, { olderWhenEmpty: true });
  }
  if (cursor.o !== 'w') return refuseSearch('cursor_foreign', 'cursor is not one this search returned: send none for the first page');
  const held = await heldWindow(env.db, cursor.s, now);
  const expired = refuseSearch('cursor_expired', `this search's later pages expired (they last ${SEARCH_WINDOW_TTL_MS / 60_000} minutes after the ranking): request the first page again, with no cursor, to start over`);
  if (held === null || held.round !== cursor.r) return expired;
  if (held.reader !== reader || held.binding !== binding) return refuseSearch('cursor_foreign', 'cursor belongs to another reader or search: request the first page again without a cursor');
  walk.fused = search.fused = held.search_id.startsWith('fused-');
  const stored = JSON.parse(held.hits) as [number, number, string[]?][];
  if (cursor.n > stored.length) return refuseSearch('cursor_foreign', 'cursor points past this ranking: request the first page again without a cursor');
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
  if (state.kinds.session?.deferred) {
    delete older.session;
    delete older.card;
  }
  if (Object.keys(older).length === 0) return { hits: [], coverage, partial: false, asOf: state.asof, nextCursor: null };
  const window: RankedWindow = await rankWindow(env.db, projects, request, { highs: older, previous: state.kinds });
  if (request.sections) knowledgeFirst(window, state.kinds);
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
  const more = reader !== null && (page.next < state.entries.length || anyPartial(state.kinds));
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
    const found = await oldestWindows(env.db, kinds.map((kind) => ({ match: windowExpression(kind, projects, request), low, high: range.high, limit: step })));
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
  const plans = await plansOfDocuments(walk.env.db, walk.projects, ids);
  const matching = await matchingPlanDocuments(walk.env.db, walk.projects, walk.request, [...new Set([...plans.values()].flat())]);
  const oldest = new Map([...matching].map(([plan, docs]) => [plan, Math.min(...docs.map((doc) => doc.doc_id))]));
  return ids.flatMap((id) => {
    const owned = (plans.get(id) ?? []).filter((plan) => oldest.get(plan) === id).map((plan) => ({ id, plans: [plan] }));
    return owned.sort((x, y) => entryKey(x)[1] - entryKey(y)[1]);
  });
}

/**
 * The notes and plans one Project's search ranks for `query`, by words and meaning together, best first and each named
 * once: only current notes and live plans, in the search's own order, before any decision model's. None where the words
 * are ones a search refuses.
 */
export async function rankedKnowledge(db: RelationalStore, { projectId }: ProjectKey, semantic: SemanticSearch, query: string): Promise<{ kind: 'spore' | 'plan'; id: string }[]> {
  const request = searchRequest({ query }), projects = [projectId];
  if (isRefusal(request) || await selectSearchWords(db, projects, request, { probe: true })) return [];
  const { high } = docIdRange(request.filters);
  const window = await rankWindow(db, projects, request, { highs: Object.fromEntries(documentKinds(request).map((kind) => [kind, high])) });
  // Only a session's state is read at the quiet instant, and no session is named here.
  const input: PageInput = { db, projects, request, scores: null, quietBefore: 0 };
  const fused = await fuseWindow(input, semantic, query, window);
  const entries = (typeof fused === 'string' ? window : fused).entries.slice(0, SEARCH_PAGE_BATCH);
  const admitted = await admittedEntries(input, entries);
  const named = entries.flatMap((entry) => admitted(entry)).map(({ doc }) => ({ kind: doc.kind === 'spore' ? 'spore' as const : 'plan' as const, id: doc.id }));
  return [...new Map(named.map((row) => [`${row.kind} ${row.id}`, row])).values()];
}

class InvalidNearMatchSearch extends Error {
  constructor(readonly refusal: SearchRefusal) { super(refusal.message); }
}

/**
 * The active spores of one Project sharing `words`, with common-word candidate admission and no stored first page.
 */
export async function sporesSharingWords(env: ServerEnv, scope: ProjectKey, words: readonly string[], options: { limit: number; window: number; now?: number }): Promise<string[]> {
  const kept = words.filter((word) => !SEARCH_STOPWORDS.includes(word));
  if (kept.length === 0) return [];
  const request = searchRequest({ query: kept.join(' '), type: 'spore', status: 'active', match: 'any', mode: 'fts', limit: options.limit });
  if (isRefusal(request)) throw new InvalidNearMatchSearch(request);
  request.window = options.window;
  const answer = await wordSearch({ surface: 'project', env, projects: [scope.projectId], request, reader: 'near-match',
    now: options.now ?? Date.now(), coverage: { state: 'ready', pendingBlobs: 0, horizon: null } });
  if (isRefusal(answer)) throw new InvalidNearMatchSearch(answer);
  return answer.hits.map((hit) => hit.id);
}
