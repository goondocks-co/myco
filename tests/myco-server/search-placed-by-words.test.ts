import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { vectorId, vectorMatches } from '@myco-server-worker/core/embedding/vectors.js';
import { searchDeployment } from '@myco-server-worker/core/search.js';
import { sessionQuietBefore } from '@myco-server-worker/core/session-quiet.js';
import { handleSearch } from '@myco-server-worker/mcp/tools/search.js';
import { embedding_semanticSearch as semanticSearch, type embedding_EmbeddingSource as EmbeddingSource } from '@myco-server-worker/read/catalog/embedding.js';
import { searchFixture } from './helpers/search-fixture.js';

const NOW = 1_800_000_000_000;
const SCOPE = { projectId: 'search-a' };

/** A Deployment whose provider finds each spore named in `scores` at that similarity by meaning, whatever is asked, and nothing else. */
async function byMeaning(f: ReturnType<typeof searchFixture>, scores: Record<string, number>) {
  const partition = { ...SCOPE, modelKey: 'placed-fixture' };
  const sources = (await f.db.prepare(`SELECT * FROM embedding_sources WHERE project_id = ? AND type = 'spore'`).bind(SCOPE.projectId).all<EmbeddingSource>()).results;
  const scored = await Promise.all(sources.filter((source) => source.record_id in scores).map(async (source) => {
    const id = await vectorId(partition, source.type, source.record_id, source.revision);
    await f.db.prepare(`INSERT INTO embedding_receipts(project_id, model_key, id, type, record_id, revision, ready, updated_at, neighbor_mean, neighbor_std)
      VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.5, 0.1)`).bind(SCOPE.projectId, partition.modelKey, id, source.type, source.record_id, source.revision).run();
    return { id, source, score: scores[source.record_id]! };
  }));
  const semantic = {
    provider: { modelKey: partition.modelKey, embed: async () => [1, 0] },
    vectors: {
      query: async (_asked: unknown, options: { topK: number; minScore?: number; filters?: Parameters<typeof vectorMatches>[1] }) => scored
        .filter((s) => vectorMatches(s.source, options.filters) && s.score >= (options.minScore ?? -1)).sort((a, b) => b.score - a.score).slice(0, options.topK).map(({ id, score }) => ({ id, score })),
      get: async () => [], upsert: async () => { throw new Error('read-only'); }, delete: async () => { throw new Error('read-only'); },
    },
  };
  const env = { ...f.serverEnv, vectors: semantic.vectors, embeddingProvider: async () => semantic.provider } as unknown as ServerEnv;
  /** The answer by meaning alone, as the search gave it before word hits were placed. */
  const meaningAlone = async (query: string) => ({ hits: (await semanticSearch(env.db, SCOPE, semantic as never, ['session', 'spore', 'plan', 'card'], { query }, 20, await sessionQuietBefore(env, NOW))).hits,
    mode: 'semantic' as const, provider_unavailable: false, coverage: expect.anything(), partial: false, asOf: NOW, nextCursor: null });
  return { env, meaningAlone, search: (query: string) => searchDeployment(env, SCOPE, { query }, 'member:test', NOW) };
}

it('lists records holding every searched word first, marked as placed by words: meaning\'s own in meaning order, then the rest by words, then meaning, to an agent through the tool', async () => {
  const f = searchFixture();
  // Words rank `exact` above `renewal` (its line holds both words); meaning ranks them the other way, and meaning decides.
  f.spore('exact', 'Delivery stalls when the outbox lease expires', { agent_line: 'An outbox lease that expires stalls delivery' });
  f.spore('renewal', 'Renewal of an outbox lease fails at midnight');
  f.spore('half', 'The outbox drains on every deploy');
  f.spore('near', 'Retry queues back up under load');
  f.card('ps', 'turn-1', 'Renewed the outbox lease by hand');
  const { env } = await byMeaning(f, { half: 0.9, renewal: 0.85, near: 0.8, exact: 0.31 });
  const answer = await handleSearch({ query: 'outbox lease' }, { env, projectId: SCOPE.projectId, principal: { kind: 'run', runId: 'run-1' }, now: NOW } as never) as { mode: string; hits: { id: string; placed_by?: string }[] };
  expect(answer.mode).toBe('semantic');
  expect(answer.hits.map((hit) => [hit.id, hit.placed_by ?? 'meaning'])).toEqual([['renewal', 'words'], ['exact', 'words'], ['turn-1', 'words'], ['half', 'meaning'], ['near', 'meaning']]);
});

it('places nothing when every searched word is very common, or when no record holds every word of a long question', async () => {
  const f = searchFixture();
  for (let i = 0; i < 130; i += 1) f.spore(`common-${i}`, `routine shared note ${i}`, { created_at: 1000 + i });
  f.spore('near', 'Delivery stalls when the outbox lease expires');
  const { meaningAlone, search } = await byMeaning(f, { near: 0.9, 'common-7': 0.6 });
  for (const query of ['routine shared note', 'why does delivery stall when the outbox lease expires during a friday deploy']) {
    expect(await search(query)).toEqual(await meaningAlone(query));
  }
});
