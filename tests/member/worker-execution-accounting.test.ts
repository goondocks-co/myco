import { describe, expect, it } from 'bun:test';
import { HARNESSES } from '@myco/runner/harnesses.js';
import { claudeUsage } from '@myco/runner/drivers/usage.js';
import { fixtureRun } from '../helpers/execution-harness.ts';

describe('execution identity on every profile-capable runner end', () => {
  it('ends an OpenCode run whose claimed model the harness does not offer as unapplied, never on the harness\'s default (#1608)', async () => {
    const report = await fixtureRun(HARNESSES.find((h) => h.id === 'opencode')!, 'unoffered');
    expect({ status: report?.status, error: report?.error }).toEqual({ status: 'failed', error: 'the harness stopped: error (profile_unapplied)' });
    expect(report).toHaveProperty('identity.status', 'unknown');
  });
  it('preserves Claude per-model names, inclusive counts and estimates', () => {
    const usage = claudeUsage({ total_cost_usd: 0.5, modelUsage: {
      sonnet: { inputTokens: 10, outputTokens: 3, cacheReadInputTokens: 20, cacheCreationInputTokens: 5, costUSD: 0.4 },
      haiku: { inputTokens: 4, outputTokens: 6, cacheReadInputTokens: 7, cacheCreationInputTokens: 0, costUSD: 0.1 },
    } });
    expect(usage).toMatchObject({ inputTokens: 46, outputTokens: 9, estimatedCostUsd: 0.5, models: [
      { model: 'sonnet', provider: 'anthropic', usage: { inputTokens: 35, outputTokens: 3, cachedTokens: 20, cacheCreationTokens: 5, estimatedCostUsd: 0.4 } },
      { model: 'haiku', provider: 'anthropic', usage: { inputTokens: 11, outputTokens: 6, cachedTokens: 7, cacheCreationTokens: 0, estimatedCostUsd: 0.1 } },
    ] });
  });
});
