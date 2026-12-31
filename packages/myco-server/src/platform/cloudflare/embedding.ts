import { withDeadline } from '../../core/deadline.js';
import type { CaptureMask } from '../../core/adapters.js';
import { embeddingText, embeddingValues, workersAiFailure, EmbeddingUnavailable, EMBEDDING_TIMEOUT_MS, type EmbeddingProvider } from '../../core/embedding/provider.js';
import type { EmbeddingSelection } from '../../core/embedding/policy.js';
import { EMBEDDING_CATALOGUE } from '@goondocks/myco-shared/settings-contract';

/** The Workers AI model a Deployment embeds with until an admin chooses another. */
export const EMBEDDING_MODEL = EMBEDDING_CATALOGUE['workers-ai'].defaultModel;

export interface EmbeddingBinding {
  run(model: string, input: { text: string[] }, options?: { signal?: AbortSignal }): Promise<unknown>;
}

/** The Workers AI binding computing vectors with the selected model, partitioned under the selection's identity. */
export function cloudflareEmbeddingProvider(ai: EmbeddingBinding, selection: Pick<EmbeddingSelection, 'model' | 'modelKey'>, mask?: CaptureMask): EmbeddingProvider {
  return {
    modelKey: selection.modelKey,
    async embed(text) {
      const result = await withDeadline(EMBEDDING_TIMEOUT_MS, async (signal) => {
        try { return await ai.run(selection.model, { text: [embeddingText(text, mask)] }, { signal }); }
        catch (error) { throw new EmbeddingUnavailable('embedding provider could not be reached', workersAiFailure(error, signal.aborted, Date.now())); }
      });
      return embeddingValues((result as { data?: unknown[] })?.data?.[0]);
    },
  };
}
