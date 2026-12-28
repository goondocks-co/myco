/**
 * What a run cost, resolved on the Deployment: the harness's own figure where
 * it gave one, a priced estimate from the counts where a table or a catalogue
 * prices the model, and the counts alone in every other case — never a figure invented.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { vi } from '../helpers/vi-shim.js';
import { estimateOpenRouterCost } from '@myco-server-worker/core/cost/openrouter.js';
import { resolveCost } from '@myco-server-worker/core/cost/resolver.js';

afterEach(() => { vi.unstubAllGlobals(); });

const stubCatalog = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })));

describe('resolveCost', () => {
  it('keeps a harness estimate distinct from an actual charge, including known zero', async () => {
    for (const cost of [0, 0.25]) {
      expect(await resolveCost({ harness: 'claude-code', model: '', usage: { estimatedCostUsd: cost } }))
        .toMatchObject({ source: 'estimated', costUsd: cost, actualCostUsd: null, estimatedCostUsd: cost });
    }
  });

  it('estimates OpenAI pricing from the built-in table, with the cached-input discount', async () => {
    const result = await resolveCost({
      harness: 'codex', model: 'gpt-5.4-nano', provider: { type: 'openai' },
      usage: { inputTokens: 165_021, cachedTokens: 111_104, outputTokens: 453, totalTokens: 165_474 },
    });
    expect(result.source).toBe('estimated');
    expect(result.costUsd).toBeCloseTo(0.01357173);
    expect(result.breakdown.cachedInputTokens).toBe(111_104);
    expect(result.breakdown.uncachedInputTokens).toBe(53_917);
    expect(result.breakdown.cacheSavingsUsd).toBeCloseTo(0.01999872);
    expect((await resolveCost({ harness: 'codex', model: 'gpt-unknown', provider: { type: 'openai' }, usage: {} })).source).toBe('unavailable');
  });

  it('prices nothing from OpenRouter without a key, and reads a negative catalogue rate as no price', async () => {
    const none = await estimateOpenRouterCost('openrouter/auto', { inputTokens: 1 });
    expect(none).toMatchObject({ source: 'unavailable', message: 'OpenRouter API key not configured' });
    stubCatalog({ data: [{ id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } }] });
    const negative = await estimateOpenRouterCost('openrouter/auto', { requests: 1, inputTokens: 2_000, outputTokens: 300 }, { apiKey: 'k', baseUrl: 'https://openrouter.test-negative/api/v1' });
    expect(negative).toMatchObject({ source: 'unavailable', costUsd: null, estimatedCostUsd: null });
  });
});
