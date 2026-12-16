import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { searchDeployment as searchProject } from '@myco-server-worker/core/search.js';
import { vectorId, vectorMatches } from '@myco-server-worker/core/embedding/vectors.js';
import { searchToolOperation } from '@myco-server-worker/mcp/tools/search.js';
import { type embedding_EmbeddingSource as EmbeddingSource } from '@myco-server-worker/read/catalog/embedding.js';
import { searchDeployment, searchFixture } from './helpers/search-fixture.js';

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
  return env;
}

it('combines ranks on both lists, then pages through one-sided hits and conversations', async () => {
  const f = searchFixture();
  try {
    f.spore('both', 'An outbox lease expires');
    f.spore('a-words', 'Renewal', { agent_line: 'Renew the outbox lease' });
    f.spore('z-meaning', 'Retry queues back up under load');
    f.card('ps', 'turn-1', 'Renewed the outbox lease by hand');
    const env = await byMeaning(f, { 'z-meaning': 0.9, both: 0.8 });
    const answer = await searchToolOperation({ query: 'outbox lease', limit: 1 }, { search: request => searchProject(env, SCOPE, request, 'run:run-1', NOW) });
    if ('error' in answer) throw new Error(answer.error);
    expect(answer.hits.map(hit => hit.id)).toEqual(['both']);
    const rest = await searchDeployment(env, SCOPE, { query: 'outbox lease', cursor: answer.nextCursor! }, 'run:run-1', NOW);
    expect(rest.hits.map(hit => hit.id)).toEqual(['z-meaning', 'a-words', 'turn-1']);
  } finally { f.sqlite.close(); }
});
