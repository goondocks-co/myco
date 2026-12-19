import { type SearchRefusal, SEARCH_MAX_TERMS, SEARCH_WORD_CEILING } from '@goondocks/myco-shared/search-types';
import type { RelationalStore } from './adapters.js';
import { wordFrequencies, wordPostings, windowPresence, type PresenceRange } from '../db/search/relevance.js';
import { docIdRange, documentKinds, refuseSearch, projectExpression, kindExpression, wordExpression, type DocumentKind, type SearchRequest } from './search-query.js';

/** Select distinct words, rarer first, and admit candidate selection against capped per-kind frequencies. */
export async function selectSearchWords(db: RelationalStore, projects: readonly string[], request: SearchRequest,
  options: { held?: readonly string[]; probe: boolean; highs?: Partial<Record<DocumentKind, number>>; kinds?: readonly DocumentKind[] }): Promise<void | SearchRefusal> {
  const { held } = options;
  if (held !== undefined && (held.length > SEARCH_MAX_TERMS || new Set(held).size !== held.length || held.some((term) => !request.sourceTerms.includes(term)))) {
    return refuseSearch('cursor_foreign', 'cursor words do not belong to this search: request the first page again without a cursor');
  }
  const terms = held ?? request.sourceTerms;
  const kinds = options.kinds ?? documentKinds(request);
  const counts = held === undefined && request.wordTruncation !== undefined
    ? await wordFrequencies(db, { scope: projectExpression(projects), prefixes: kinds.map((kind) => kindExpression(kind, request)), terms, ...docIdRange(request.filters), limit: SEARCH_WORD_CEILING + 1 })
    : [];
  const frequencies = Object.fromEntries(kinds.map((kind, k) => [kind, new Map(terms.map((term, t) => [term, counts[k]?.[t] ?? 0]))]));
  request.frequencies = frequencies;
  // A word nothing holds can neither find nor score a record when any word may match, so it yields its place to one that does.
  const absent = (word: { count: number }) => Number(request.match === 'any' && word.count === 0);
  const selected = held ?? (request.wordTruncation === undefined ? terms : terms.map((term, index) => ({ term, index,
    count: kinds.reduce((sum, kind) => sum + frequencies[kind]!.get(term)!, 0) }))
    .sort((a, b) => absent(a) - absent(b) || a.count - b.count || a.index - b.index).slice(0, SEARCH_MAX_TERMS).sort((a, b) => a.index - b.index).map(({ term }) => term));
  if (options.probe) {
    const range = docIdRange(request.filters);
    const matches = await wordPostings(db, { scope: projectExpression(projects), prefixes: kinds.map((kind) => ({ expression: kindExpression(kind, request), high: options.highs?.[kind] ?? range.high })),
      terms: selected, ...range, limit: SEARCH_WORD_CEILING + 1 });
    request.wordMatches = Object.fromEntries(kinds.map((kind, k) => [kind, new Map(selected.map((term, t) => [term, matches[k]![t]!]))]));
    request.frequencies = Object.fromEntries(kinds.map((kind, k) => [kind, new Map(selected.map((term, t) => [term, matches[k]![t]!.ids.size]))]));
  }
  request.terms = [...selected];
  request.words = selected.map((term) => term.slice(1, -1).replace(/""/g, '"'));
  if (request.wordTruncation !== undefined) request.wordTruncation = { actual: request.sourceTerms.length, searched: selected.length, words: request.words };
  if (options.probe) request.candidateWords = kinds.flatMap((kind) => {
    const omitted = selected.filter((term) => request.frequencies?.[kind]?.get(term)! > SEARCH_WORD_CEILING).map((term) => term.slice(1, -1).replace(/""/g, '"'));
    return omitted.length === 0 ? [] : [{ kind, omitted }];
  });
}

export interface ScoreWindow {
  kind: DocumentKind;
  ids: number[];
  terms: readonly string[];
}

/**
 * A newest any-word window bounds every word's postings in its interval. Sparse candidates
 * outside that interval need the admitting words as an additional constraint. An all-word
 * window or a companion already establishes text membership for its required words.
 */
export async function wordPresence(db: RelationalStore, ids: readonly number[], request: SearchRequest, scope: string, windows: ScoreWindow[]) {
  const present = request.terms.map(() => ({ headline: new Set<number>(), text: new Set<number>() }));
  const candidates = new Set(ids);
  const ranges: PresenceRange[] = [];
  const targets: { ids: Set<number>; presence: typeof present[number] }[] = [];
  request.terms.forEach((term, t) => {
    const presence = present[t]!;
    for (const byTerm of Object.values(request.wordMatches ?? {})) {
      const match = byTerm.get(term);
      for (const id of match?.ids ?? []) if (candidates.has(id)) presence.text.add(id);
      for (const id of match?.headline ?? []) if (candidates.has(id)) presence.headline.add(id);
    }
    for (const window of windows) {
      const prefix = request.wordMatches?.[window.kind]?.get(term)?.ids;
      if (prefix && prefix.size <= SEARCH_WORD_CEILING) continue;
      const edge = prefix ? Math.min(...prefix) : Infinity;
      const missing = window.ids.filter(id => id < edge);
      if (!missing.length) continue;
      const selected = window.terms.includes(term);
      const knownText = selected && (request.match === 'all' || window.terms.length === 1);
      if (knownText) for (const id of missing) presence.text.add(id);
      const constrained = !selected || (request.match === 'all' && window.terms.length > 1);
      const expression = constrained ? ` AND ${wordExpression(window.terms, request.match)}` : '';
      ranges.push({ kind: window.kind, expression, term, low: Math.min(...missing), high: Math.max(...missing), knownText });
      targets.push({ ids: new Set(missing), presence });
    }
  });
  const prefixes = Object.fromEntries([...new Set(windows.map(w => w.kind))].map(kind => [kind, kindExpression(kind, request)]));
  for (const row of await windowPresence(db, scope, prefixes, ranges)) {
    const target = targets[row.position]!;
    for (const id of row.ids) if (target.ids.has(id)) {
      target.presence.text.add(id);
      if (row.headline) target.presence.headline.add(id);
    }
  }
  return present;
}
