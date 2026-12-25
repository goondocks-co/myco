import type { embedding_SemanticSearch as SemanticSearch } from '../read/catalog/embedding.js';
import type { ServerEnv } from './adapters.js';

/** What a search by meaning asks: the model that turns text into vectors and the vectors held, or null where this server has neither. */
export async function resolveSemanticSearch(env: ServerEnv): Promise<SemanticSearch | null> {
  if (env.vectors === undefined) return null;
  const provider = await env.embeddingProvider?.();
  return provider == null ? null : { provider, vectors: env.vectors };
}
