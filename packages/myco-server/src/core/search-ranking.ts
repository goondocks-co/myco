import type { RelationalStore } from './adapters.js';
import { documentOrdering, documentsOfPlans, plansOfDocuments, presentDocuments } from '../db/search/documents.js';
import { wordPresence, type ScoreWindow } from './search-words.js';
import { newestWindows } from '../db/search/relevance.js';
import { SEARCH_MAX_LIMIT, SEARCH_WORD_CEILING, SEARCH_RELEVANCE_WEIGHTS } from '@goondocks/myco-shared/search-types';
import { docIdRange, documentKinds, projectExpression, windowExpression, windowPrefix, wordExpression, type DocumentKind, type SearchRequest } from './search-query.js';

/** A kind's remaining historical walk and the global candidates it must not repeat. */
export interface KindWindow { low: number; partial: boolean; excluded?: number[]; resume?: number; anchor?: string; omitted?: string[]; deferred?: [id: number, score: number][] }

/**
 * One ranked document. A plan's own document or a chunk of its body names the plans it lists: a plan is listed once, at
 * its best-ranked document, so its other documents list nothing for it.
 */
export interface RankedEntry { id: number; plans?: string[] }

/** A plan key as a stable 32-bit number (FNV-1a, never 0), so an entry is named by numbers alone. */
export function planHash(plan: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < plan.length; i += 1) hash = Math.imul(hash ^ plan.charCodeAt(i), 0x01000193) >>> 0;
  return hash === 0 ? 1 : hash;
}

/** One ranked entry's name: its document, and the plan it lists when it lists one (0 when it lists none). */
export function entryKey(entry: RankedEntry): [number, number] {
  return [entry.id, entry.plans === undefined ? 0 : planHash(entry.plans[0]!)];
}

export interface RankedWindow {
  /** The window's documents in rank order. */
  entries: RankedEntry[];
  /** Session and card matches in their own rank order. */
  conversations: RankedEntry[];
  /** Each kind's walk after this window. */
  kinds: Partial<Record<DocumentKind, KindWindow>>;
  fences: Partial<Record<DocumentKind, number>>;
  /** Each id's score in [0, 1]. */
  scores: Map<number, number>;
}

const moreKnowledge = (kinds: RankedWindow['kinds']) =>
  kinds.spore?.partial || kinds.plan?.partial || kinds.chunk?.partial || kinds.section?.partial;

/** Hold the conversation order while older knowledge pages remain. The next window resumes that same order. */
export function knowledgeFirst(window: RankedWindow, prior?: RankedWindow['kinds']) {
  const held = prior?.session?.deferred;
  if (held) {
    window.kinds.session = prior.session;
    if (prior.card) window.kinds.card = prior.card;
    for (const [id, score] of held) {
      window.conversations.push({ id });
      window.scores.set(id, score);
    }
  }
  if (window.kinds.session && moreKnowledge(window.kinds)) {
    window.kinds.session.deferred = window.conversations.map(({ id }) => [id, window.scores.get(id) ?? 0]);
  } else {
    if (window.kinds.session) delete window.kinds.session.deferred;
    window.entries.push(...window.conversations);
  }
}

/** Each kind's share of a window of `size` matches. */
const windowShare = (size: number, kinds: number) => Math.min(size, Math.max(SEARCH_MAX_LIMIT, Math.floor(size / Math.max(1, kinds))));

/** A capped list is complete down to its last id. Below that point a missing id is unknown. */
function knownNewest(request: SearchRequest, kind: DocumentKind, limit: number, low: number) {
  const postings = request.terms.map(term => request.wordMatches![kind]!.get(term)!.ids);
  const capped = postings.filter(ids => ids.size > SEARCH_WORD_CEILING);
  const edge = Math.max(low, ...capped.map(ids => Math.min(...ids)));
  const union = new Set(postings.flatMap(ids => [...ids]));
  const ids = [...union].filter(id => id >= edge && (request.match === 'any' || postings.every(list => list.has(id))))
    .sort((a, b) => b - a).slice(0, limit);
  const exhausted = request.match === 'all' && postings.some(list => list.size <= SEARCH_WORD_CEILING && [...list].every(id => id >= edge));
  return { ids, high: exhausted ? low - 1 : edge - 1 };
}

/**
 * Ranks candidates admitted by capped scoped frequencies; a continuation ranks the remaining newest matches below its fence. A plan holds
 * a match its title, its inline text and its stored body's chunks hold together: with several words, each word's plan and chunk matches are read
 * too, and a plan every word reached joins the window as the newest of its documents that did.
 */
export async function rankWindow(db: RelationalStore, projects: readonly string[], request: SearchRequest,
  options: { highs: Partial<Record<DocumentKind, number>>; previous?: Partial<Record<DocumentKind, KindWindow>>; listed?: readonly number[] }): Promise<RankedWindow> {
  const { highs, previous = {} } = options;
  const older = options.previous !== undefined;
  // The request names the kinds; a fence only says where one of them stands.
  const kinds = documentKinds(request).filter((kind) => highs[kind] !== undefined);
  // Each remaining kind keeps its original budget as other kinds finish or wait for knowledge to finish.
  const share = windowShare(request.window, documentKinds(request).length);
  const { low } = docIdRange(request.filters);
  const selection = (kind: DocumentKind, terms: readonly string[], size: number, strategy: 'main' | 'companion' = 'main') => {
    const frequencies = request.frequencies?.[kind];
    const rarest = [...terms].sort((a, b) => (frequencies?.get(a) ?? 0) - (frequencies?.get(b) ?? 0))[0]!;
    const eligible = terms.filter(term => (frequencies?.get(term) ?? 0) <= SEARCH_WORD_CEILING);
    const relevant = strategy === 'main' && !older && eligible.length > 0;
    const anchor = terms.length === 1 ? terms[0]! : previous[kind]?.anchor ?? rarest;
    const chosen = request.match === 'all' ? [anchor] : relevant ? eligible : terms;
    const capacity = relevant ? SEARCH_WORD_CEILING * chosen.length + size : strategy === 'companion' && !older ? Math.min(size, SEARCH_WORD_CEILING) : size;
    const lists = terms.map(term => request.wordMatches?.[kind]?.get(term)?.ids);
    const head = Math.max(low, ...lists.map(ids => ids?.values().next().value ?? low));
    return { kind, terms: chosen, head, relevant, capacity, anchor, omitted: request.match === 'any' && chosen.length < terms.length };
  };
  const selections = kinds.map(kind => selection(kind, request.terms, share));
  const planKinds = (['plan', 'chunk'] as const).filter(kind => kinds.includes(kind));
  const perWord = planKinds.length > 0 && request.match === 'all' && request.terms.length > 1;
  const wordShare = Math.max(1, Math.floor(share / request.terms.length));
  if (perWord) for (const term of request.terms) for (const kind of planKinds) selections.push(selection(kind, [term], wordShare, 'companion'));

  // An admitted all-word match belongs to the rarest list, so its complete intersection fits in that list's ceiling.
  const newest: number[][] = [];
  const reads = kinds.flatMap((kind, i) => {
    const limit = request.match === 'all' && selections[i]!.relevant ? Math.max(share + 1, SEARCH_WORD_CEILING) : share + 1;
    const { ids, high } = older ? { ids: [], high: highs[kind]! } : knownNewest(request, kind, limit, low);
    newest[i] = ids;
    if (ids.length === limit || high < low) return [];
    return [{ kind, i, high, limit: limit - ids.length, expressions: [wordExpression(request.terms, request.match)] }];
  });
  if (older && perWord) planKinds.forEach((kind, index) => {
    reads.push({ kind, i: kinds.length + index, high: highs[kind]!, limit: wordShare + 1,
      expressions: request.terms.map(term => wordExpression([term], 'all')) });
  });
  const looked = await newestWindows(db, reads.map(({ kind, expressions, limit, high }) => ({
    prefix: windowPrefix(kind, projects, request), low, high, excluded: previous[kind]?.excluded, expressions, limit,
  })));
  reads.forEach(({ i }, r) => looked[r]!.forEach((ids, t) => {
    const index = i + t * planKinds.length;
    newest[index] = [...(newest[index] ?? []), ...ids];
  }));
  const raw = older ? newest : selections.map((s, i) => {
    if (i < kinds.length && !s.relevant) return newest[i]!;
    const ids = s.terms.flatMap(term => [...request.wordMatches![s.kind]!.get(term)!.ids]);
    if (i < kinds.length) ids.push(...newest[i]!.slice(0, share));
    return [...new Set(ids)].sort((a, b) => b - a).slice(0, s.capacity + 1);
  });
  const held = await documentOrdering(db, projects, options.listed ?? []);
  const found = raw.map((rows, i) => {
    const candidates = rows.slice(0, selections[i]!.capacity);
    if (!selections[i]!.relevant || request.match !== 'all') return candidates;
    const full = new Set(newest[i]);
    return candidates.filter(id => full.has(id));
  });
  const window: RankedWindow = { entries: [], conversations: [], kinds: {}, fences: {}, scores: new Map<number, number>() };
  const byKind = new Map<DocumentKind, number[]>();
  kinds.forEach((kind, i) => {
    const selected = selections[i]!;
    const candidates = found[i]!;
    const listed = [...held].filter(([, doc]) => doc.kind === kind).map(([id]) => id);
    byKind.set(kind, [...new Set([...candidates, ...listed])]);
    window.kinds[kind] = { low: selected.relevant ? low : raw[i]!.slice(0, selected.capacity).at(-1) ?? low,
      partial: found[i]!.length > share || raw[i]!.length > selected.capacity || selected.omitted || (!older && newest[i]!.length > share),
      anchor: selected.anchor, omitted: older ? previous[kind]?.omitted : request.candidateWords?.find((entry) => entry.kind === kind)?.omitted, excluded: [...new Set([...(previous[kind]?.excluded ?? []), ...listed])],
      ...(selected.relevant ? { resume: highs[kind]! } : {}) };
    window.fences[kind] = selected.relevant ? highs[kind]! : raw[i]![0] ?? selected.head ?? highs[kind]!;
  });
  if (perWord) {
    const words = request.terms.map((_, t) => planKinds.map((kind, k) => ({ kind, ids: found[kinds.length + t * planKinds.length + k]!, partial: raw[kinds.length + t * planKinds.length + k]!.length > selections[kinds.length + t * planKinds.length + k]!.capacity })));
    const reached = words.flat().flatMap((w) => w.ids.slice(0, wordShare));
    const plans = await plansOfDocuments(db, projects, reached, request.sections);
    const perTerm = words.map((w) => new Set(w.flatMap(({ ids }) => ids.slice(0, wordShare)).flatMap((id) => plans.get(id) ?? [])));
    const listed = new Set([...(byKind.get('plan') ?? []), ...(byKind.get('chunk') ?? [])].flatMap((id) => plans.get(id) ?? []));
    const newest = new Map<string, { id: number; kind: DocumentKind }>();
    for (const w of words.flat()) for (const id of w.ids.slice(0, wordShare)) for (const plan of plans.get(id) ?? []) {
      if (listed.has(plan) || !perTerm.every((set) => set.has(plan))) continue;
      if ((newest.get(plan)?.id ?? -1) < id) newest.set(plan, { id, kind: w.kind });
    }
    for (const { id, kind } of newest.values()) byKind.set(kind, [...byKind.get(kind)!, id]);
    for (const w of words.flat()) {
      const held = window.kinds[w.kind]!;
      window.kinds[w.kind] = { ...held, low: held.resume === undefined ? older ? Math.min(held.low, w.ids.slice(0, wordShare).at(-1) ?? held.low) : held.low : low, partial: held.partial || w.ids.length > wordShare || w.partial };
    }
  }
  const scoreIds = new Set([...byKind.values()].flat());
  const scored = new Set<number>();
  const windows: ScoreWindow[] = [];
  selections.forEach((s, i) => {
    const ids = raw[i]!.filter(id => scoreIds.has(id) && !scored.has(id));
    if (!ids.length) return;
    for (const id of ids) scored.add(id);
    const recent = new Set(i < kinds.length ? newest[i] : []);
    const latest = ids.filter(id => recent.has(id));
    const admitted = ids.filter(id => !recent.has(id));
    if (latest.length) windows.push({ kind: s.kind, ids: latest, terms: request.terms });
    if (admitted.length) windows.push({ kind: s.kind, ids: admitted, terms: s.terms });
  });
  window.scores = await presenceScores(db, [...scoreIds], older ? { ...request, wordMatches: undefined } : request, projectExpression(projects), windows);
  const order = await documentOrdering(db, projects, [...scoreIds]);
  const compare = (a: number, b: number) => window.scores.get(b)! - window.scores.get(a)! || (order.get(b)?.at ?? 0) - (order.get(a)?.at ?? 0)
    || ((order.get(a)?.key ?? '') < (order.get(b)?.key ?? '') ? -1 : (order.get(a)?.key ?? '') > (order.get(b)?.key ?? '') ? 1 : 0);
  for (const [kind, pool] of byKind) {
    const selected = (selections[kinds.indexOf(kind)]!.relevant ? pool.sort(compare) : pool).slice(0, share);
    byKind.set(kind, [...new Set([...selected, ...[...held].filter(([, doc]) => doc.kind === kind).map(([id]) => id)])]);
    if (!older || window.kinds[kind]!.resume !== undefined) window.kinds[kind]!.excluded = [...new Set([...(window.kinds[kind]!.excluded ?? []), ...selected])];
  }
  const ranked = [...new Set([...byKind.values()].flat())].sort(compare);
  const planIds = new Set(planKinds.flatMap((kind) => byKind.get(kind) ?? []));
  const plans = await plansOfDocuments(db, projects, [...planIds], request.sections);
  // On an older window, a plan one of whose matching documents lies above this window's fence was listed by a newer one.
  const listedAbove = new Set<string>();
  if (older) {
    const excludedPlans = await plansOfDocuments(db, projects, Object.values(previous).flatMap((kind) => kind?.excluded ?? []));
    for (const owned of excludedPlans.values()) for (const plan of owned) listedAbove.add(plan);
    const remaining = [...new Set([...plans.values()].flat())].filter(plan => !listedAbove.has(plan));
    const matching = await matchingPlanDocuments(db, projects, request, remaining, highs);
    for (const plan of matching.keys()) listedAbove.add(plan);
  }
  const owned = new Set<string>();
  const sections = new Set<string>();
  if (older && previous.section?.excluded) {
    for (const doc of (await documentOrdering(db, projects, previous.section.excluded)).values()) sections.add(doc.key);
  }
  for (const id of ranked) {
    const doc = order.get(id);
    if (request.sections && (doc?.kind === 'session' || doc?.kind === 'card')) {
      window.conversations.push({ id });
      continue;
    }
    if (doc?.kind === 'section') {
      if (sections.has(doc.key)) continue;
      sections.add(doc.key);
    }
    if (!planIds.has(id)) { window.entries.push({ id }); continue; }
    const mine = (plans.get(id) ?? []).filter((plan) => !listedAbove.has(plan) && !owned.has(plan));
    // One entry per plan, so a page never cuts the plans of a shared body short.
    for (const plan of mine) { owned.add(plan); window.entries.push({ id, plans: [plan] }); }
  }
  return window;
}

/**
 * Each plan's documents (its own and its body's chunks) that match the request, as the plan and chunk windows match them,
 * within the request's time range and above any supplied fences.
 */
export async function matchingPlanDocuments(db: RelationalStore, projects: readonly string[], request: SearchRequest,
  plans: readonly string[], above: Partial<Record<DocumentKind, number>> = {}):
  Promise<Map<string, { doc_id: number; kind: 'plan' | 'chunk' }[]>> {
  const range = docIdRange(request.filters);
  const docs = (await documentsOfPlans(db, projects, plans))
    .filter(doc => doc.doc_id > (above[doc.kind] ?? -1) && doc.doc_id >= range.low && doc.doc_id <= range.high);
  const kinds = (['plan', 'chunk'] as const).map((kind) => ({ kind, ids: docs.filter((doc) => doc.kind === kind).map((doc) => doc.doc_id) })).filter((k) => k.ids.length > 0);
  const matched = await presentDocuments(db, kinds.map(({ kind, ids }) => ({ match: windowExpression(kind, projects, request), ids })));
  const found = new Map<string, { doc_id: number; kind: 'plan' | 'chunk' }[]>();
  for (const doc of docs) if (matched.has(doc.doc_id)) found.set(doc.plan, [...(found.get(doc.plan) ?? []), { doc_id: doc.doc_id, kind: doc.kind }]);
  return found;
}

/** A headline contributes its own weight and the weight of a text match. */
async function presenceScores(db: RelationalStore, ids: readonly number[], request: SearchRequest, scope: string, windows: ScoreWindow[]): Promise<Map<number, number>> {
  const scores = new Map(ids.map(id => [id, 0]));
  if (!ids.length) return scores;
  const present = await wordPresence(db, ids, request, scope, windows);
  let best = 0;
  request.terms.forEach((_, t) => {
    const headline = present[t]!.headline;
    const text = present[t]!.text;
    const holders = request.match === 'all' ? headline : text;
    const weight = Math.log(1 + ids.length / (1 + holders.size));
    best += weight * (SEARCH_RELEVANCE_WEIGHTS.headline + SEARCH_RELEVANCE_WEIGHTS.body);
    for (const id of ids) scores.set(id, scores.get(id)! + weight * ((headline.has(id) ? SEARCH_RELEVANCE_WEIGHTS.headline : 0) + (text.has(id) ? SEARCH_RELEVANCE_WEIGHTS.body : 0)));
  });
  if (best > 0) for (const id of ids) scores.set(id, scores.get(id)! / best);
  return scores;
}
