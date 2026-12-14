import { embeddingQueries, embedding_MIN_SEARCH_SIMILARITY, type embedding_SemanticSearch as SemanticSearch } from '../read/catalog/embedding.js';
import { semanticDocuments } from '../db/search/documents.js';
import { VECTOR_QUERY_LIMIT } from './embedding/vectors.js';
import { admittedEntries, type PageInput } from './search-hits.js';
import type { DocumentKind } from './search-query.js';
import type { RankedEntry, RankedWindow } from './search-ranking.js';
import { settledAll } from './settled.js';

const FUSION_DEPTH = VECTOR_QUERY_LIMIT;
const RANK_OFFSET = 60;

interface Candidate { entry: RankedEntry; kind: DocumentKind; key: string }

/** Each list contributes its first hundred ranks independently within each group. */
function fuse(words: Candidate[], meaning: Candidate[], scores: Map<number, number>): RankedEntry[] {
  const ranks = new Map<string, number>();
  const entries = new Map<string, RankedEntry>();
  for (const list of [words, meaning]) {
    for (const [i, { entry, key }] of list.slice(0, FUSION_DEPTH).entries()) {
      ranks.set(key, (ranks.get(key) ?? 0) + 1 / (RANK_OFFSET + i + 1));
      if (!entries.has(key)) entries.set(key, entry);
    }
  }
  const semanticOrder = new Map(meaning.map(({ key }, index) => [key, index]));
  const ordered = [...entries.keys()].sort((a, b) => ranks.get(b)! - ranks.get(a)!
    || (semanticOrder.get(a) ?? FUSION_DEPTH) - (semanticOrder.get(b) ?? FUSION_DEPTH));
  const best = ranks.get(ordered[0]!) ?? 1;
  const first = ordered.map(key => {
    const entry = entries.get(key)!;
    scores.set(entry.id, ranks.get(key)! / best);
    return entry;
  });
  return [...first, ...words.filter(row => !entries.has(row.key)).map(row => row.entry)];
}

/** One embedding serves every type. Session matches have their own slots, including when all knowledge slots fill. */
export async function fuseWindow(input: PageInput, semantic: SemanticSearch, query: string, window: RankedWindow) {
  const { request, db } = input;
  const partition = { projectId: input.projects[0]!, modelKey: semantic.provider.modelKey };
  const { queries } = embeddingQueries(Object.keys(window.kinds), { ...request.filters, query });
  const values = await semantic.provider.embed(query);
  const branches = await settledAll(queries.map(filters => semantic.vectors.query(partition, {
    filters, values, topK: VECTOR_QUERY_LIMIT, minScore: embedding_MIN_SEARCH_SIMILARITY,
  })));
  const vectors = branches.flat().sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const ids = await semanticDocuments(db, partition.projectId, partition.modelKey, vectors.map(hit => hit.id), request.sections);
  const byMeaning = vectors.flatMap(hit => {
    const id = ids.get(hit.id);
    return id === undefined ? [] : [{ id }];
  });
  const admitted = await admittedEntries(input, [...window.entries, ...window.conversations, ...byMeaning]);
  const candidates = (entries: RankedEntry[]) => entries.flatMap((entry): Candidate[] => admitted(entry).map(({ doc }) => ({
    entry, kind: doc.section_key ? 'section' : doc.kind,
    key: JSON.stringify([doc.kind === 'chunk' ? 'plan' : doc.kind, doc.id, doc.section_key ?? (doc.kind === 'card' ? doc.session_id : null)]),
  })));
  const meaning = candidates(byMeaning);
  const filtered = request.filters.agent !== undefined || request.filters.branch !== undefined || request.filters.status !== undefined;
  // A capped branch of current documents can be shortened by the caller's filters. Retired or split hits do not count.
  const capped = branches.some(branch => branch.length >= VECTOR_QUERY_LIMIT && branch.every(hit => ids.has(hit.id)));
  if (filtered && capped && meaning.length < request.limit) return 'filtered';
  if (!meaning.length) return 'empty_semantic';
  const words = candidates([...window.entries, ...window.conversations]);
  const scores = new Map(window.scores);
  const grouped = (conversation: boolean) => {
    const belongs = (row: Candidate) => (row.kind === 'session' || row.kind === 'card') === conversation;
    const nearest = meaning.filter(belongs).slice(0, FUSION_DEPTH);
    for (const { entry, kind } of nearest) {
      const state = window.kinds[kind];
      if (state?.partial) (state.excluded ??= []).push(entry.id);
    }
    return fuse(words.filter(belongs), nearest, scores);
  };
  return { entries: grouped(false), conversations: grouped(true), scores };
}
