import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';

const frequencies = read<[scope: string, prefixes: string, terms: string, low: number, high: number, limit: number], { kind: number; term: number; frequency: number }>({
  name: 'searchDocuments.wordFrequencies',
  sql: `SELECT p.key AS kind, t.key AS term, (SELECT COUNT(*) FROM (SELECT rowid FROM search_documents_fts
      WHERE search_documents_fts MATCH ?1 || ' AND ' || p.value || ' AND {headline body}:(' || t.value || ')'
      AND rowid >= CAST(?4 AS INTEGER) AND rowid <= CAST(?5 AS INTEGER) LIMIT ?6)) AS frequency
    FROM json_each(?2) p CROSS JOIN json_each(?3) t ORDER BY p.key, t.key`,
});

/** Capped frequencies without repeating the Project reach for each word. */
export async function wordFrequencies(db: RelationalStore, options: { scope: string; prefixes: readonly string[]; terms: readonly string[]; low: number; high: number; limit: number }): Promise<number[][]> {
  if (options.prefixes.length === 0 || options.terms.length === 0) return [];
  const [rows] = await readSet(db, frequencies.bind(options.scope, JSON.stringify(options.prefixes), JSON.stringify(options.terms), options.low, options.high, options.limit));
  const counts = options.prefixes.map(() => options.terms.map(() => 0));
  for (const row of rows) counts[Number(row.kind)]![Number(row.term)] = Number(row.frequency);
  return counts;
}

const postings = read<[scope: string, prefixes: string, terms: string, low: number, high: number, limit: number], { kind: number; term: number; hits: string }>({
  name: 'searchDocuments.wordPostings',
  sql: `SELECT p.key AS kind, t.key AS term, (WITH hits AS MATERIALIZED (
    SELECT rowid AS doc_id, length(highlight(search_documents_fts, 1, '', 'x')) > length(COALESCE(headline, '')) AS in_headline
    FROM search_documents_fts WHERE search_documents_fts MATCH ?1 || ' AND ' || json_extract(p.value, '$.expression') || ' AND {headline body}:(' || t.value || ')'
      AND rowid >= CAST(?4 AS INTEGER) AND rowid <= CAST(MIN(?5, json_extract(p.value, '$.high')) AS INTEGER) ORDER BY rowid DESC LIMIT ?6)
    SELECT json_group_array(json_array(doc_id, in_headline)) FROM hits) AS hits
    FROM json_each(?2) p CROSS JOIN json_each(?3) t`,
});

/** A capped newest prefix carries exact membership and headline presence as well as frequency. */
export async function wordPostings(db: RelationalStore, options: { scope: string; prefixes: readonly { expression: string; high: number }[]; terms: readonly string[]; low: number; high: number; limit: number }) {
  const found = options.prefixes.map(() => options.terms.map(() => ({ ids: new Set<number>(), headline: new Set<number>() })));
  if (options.prefixes.length === 0 || options.terms.length === 0) return found;
  const [rows] = await readSet(db, postings.bind(options.scope, JSON.stringify(options.prefixes), JSON.stringify(options.terms), options.low, options.high, options.limit));
  for (const row of rows) for (const [id, headline] of JSON.parse(row.hits) as [number, number][]) {
    const match = found[Number(row.kind)]![Number(row.term)]!;
    match.ids.add(Number(id));
    if (headline) match.headline.add(Number(id));
  }
  return found;
}

const newest = read<[prefix: string, expressions: string, low: number, high: number, excluded: string, limit: number], { position: number; ids: string }>({
  name: 'searchDocuments.windowNewest',
  sql: `SELECT w.key AS position, (SELECT json_group_array(doc_id) FROM (
    SELECT rowid AS doc_id FROM search_documents_fts
    WHERE search_documents_fts MATCH ?1 || ' AND ' || w.value
      AND rowid >= CAST(?3 AS INTEGER) AND rowid <= CAST(?4 AS INTEGER)
      AND rowid NOT IN (SELECT value FROM json_each(?5))
    ORDER BY rowid DESC LIMIT ?6)) AS ids FROM json_each(?2) w`,
});

interface NewestRead {
  prefix: string;
  low: number;
  high: number;
  excluded?: readonly number[];
  expressions: string[];
  limit: number;
}

/** A kind's main window and any companion words share the same reach, fences and exclusions. */
export async function newestWindows(db: RelationalStore, reads: NewestRead[]): Promise<number[][][]> {
  const rows = await readSet(db, ...reads.map(r => newest.bind(r.prefix, JSON.stringify(r.expressions), r.low, r.high, JSON.stringify(r.excluded ?? []), r.limit)));
  return rows.map(group => {
    const windows: number[][] = [];
    for (const row of group) windows[row.position] = JSON.parse(row.ids);
    return windows;
  });
}

const presence = read<[scope: string, ranges: string, prefixes: string], { position: number; headline: number; ids: string }>({
  name: 'searchDocuments.windowPresence',
  sql: `SELECT r.key AS position, c.value AS headline, (SELECT json_group_array(rowid)
    FROM search_documents_fts
    WHERE search_documents_fts MATCH ?1 || ' AND ' || json_extract(?3, '$.' || json_extract(r.value, '$.kind'))
      || json_extract(r.value, '$.expression') || ' AND ' ||
      CASE c.value WHEN 1 THEN 'headline:(' || json_extract(r.value, '$.term') || ')'
        ELSE 'body:(' || json_extract(r.value, '$.term') || ') NOT headline:(' || json_extract(r.value, '$.term') || ')' END
      AND rowid >= json_extract(r.value, '$.low') AND rowid <= json_extract(r.value, '$.high')) AS ids
    FROM json_each(?2) r CROSS JOIN json_each('[1,0]') c
    WHERE c.value = 1 OR NOT json_extract(r.value, '$.knownText')`,
});

export interface PresenceRange {
  kind: string;
  expression: string;
  term: string;
  low: number;
  high: number;
  knownText: boolean;
}

/**
 * Each match occurs in exactly one posting list, headline or body alone. Other words in the
 * admission expression can also match the headline, so highlighting it cannot identify this word.
 * JSON integers give FTS5 integer rowid bounds on both stores.
 */
export async function windowPresence(db: RelationalStore, scope: string, prefixes: Record<string, string>, ranges: PresenceRange[]) {
  if (!ranges.length) return [];
  const [rows] = await readSet(db, presence.bind(scope, JSON.stringify(ranges), JSON.stringify(prefixes)));
  return rows.map(row => ({ position: row.position, headline: Boolean(row.headline), ids: JSON.parse(row.ids) as number[] }));
}
