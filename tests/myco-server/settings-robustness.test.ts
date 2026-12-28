/** A task's retention that cannot be read keeps its records longest, never for the default. */
import { describe, expect, it } from 'bun:test';
import { runRetentionDays } from '@myco-server-worker/core/jobs-run.js';
import { sqliteEnv } from './helpers/fixtures.js';

const store = (e: ReturnType<typeof sqliteEnv>, leaf: string, text: string) =>
  e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'historic')`, [leaf, text]);

describe('a stored value the rule refuses', () => {
  it('keeps task records longest rather than for the default', async () => {
    for (const [text, days] of [['400', 365], ['"forever"', 365], ['0.5', 1], ['45.9', 45]] as const) {
      const e = sqliteEnv();
      store(e, 'agent.run_retention_days', text);
      expect({ text, days: await runRetentionDays(e.serverEnv) }).toEqual({ text, days });
    }
  });
});
