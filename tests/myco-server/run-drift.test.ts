/**
 * What a run ran with and what it was served, as the run panel and the runner page read them:
 * - a claim keeps on its attempt the runner version the runner last reported in its contact, and the coding agent
 *   version its claim reported for the harness it runs; a runner that reports neither reads as not reported;
 * - the runner page lists both, with each run's harness, asked profile and recorded identity, for the drift it counts;
 * - Myco counts the distinct prompts it served a run, and a run queued before it counted reads as not recorded.
 *
 * Runner and dashboard requests go through the deployed pipeline the way a runner and a dashboard reach them.
 */
import { describe, expect, it } from 'bun:test';

import { runnerRig, type Json } from './helpers/runner-rig.js';
import { offeredHarness } from './helpers/offered-harness.js';

const CLAUDE = offeredHarness('claude-code');

/** The runner ends the run it holds, so it may take the next. */
const end = (r: ReturnType<typeof runnerRig>, token: string, run: Json) =>
  r.asRunner(token, '/worker/end', { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, status: 'failed', error: 'stopped' });

describe('versions at run time', () => {
  it('an attempt keeps the runner version from its contact and the agent version its claim reported, on the run panel and the runner page', async () => {
    const r = runnerRig();
    try {
      const { token, runnerId } = await r.register('mini');
      await r.asRunner(token, '/runners/contact', { version: '2.0.0-alpha.24' });
      await r.queueTitling();
      const { run } = await r.claim(token, [{ ...CLAUDE, version: '2.1.3' }]);
      const detail = await r.get(`/api/projects/proj_1/runs/${run.id}`);
      expect(detail.attempts.map((attempt: Json) => [attempt.runnerVersion, attempt.agentVersion])).toEqual([['2.0.0-alpha.24', '2.1.3']]);

      // A later upgrade changes what the next claim records, never what an earlier attempt ran with.
      await end(r, token, run);
      r.at(r.now() + 60_000);
      await r.asRunner(token, '/runners/contact', { version: '0.0.0-dev+abcdef12.b1' });
      await r.queueTitling();
      const next = (await r.claim(token, [{ ...CLAUDE, version: '2.1.4' }])).run;
      const page = await r.get(`/api/runners/${runnerId}/runs`);
      expect(page.rows.map((row: Json) => [row.runId, row.runnerVersion, row.agentVersion, row.harness])).toEqual([
        [next.id, '0.0.0-dev+abcdef12.b1', '2.1.4', 'claude-code'],
        [run.id, '2.0.0-alpha.24', '2.1.3', 'claude-code'],
      ]);
      expect(page.rows[0].identity).toEqual({ status: 'not_recorded' });
    } finally { r.e.sqlite.close(); }
  });

  it('a runner that reports no versions, or text that is not a version, reads as not reported', async () => {
    const r = runnerRig();
    try {
      const { token, runnerId } = await r.register('mini');
      await r.queueTitling();
      const { run } = await r.claim(token, [CLAUDE]);
      await end(r, token, run);
      r.at(r.now() + 60_000);
      await r.queueTitling();
      const second = (await r.claim(token, [{ ...CLAUDE, version: 'claude --version; rm -rf /' }])).run;
      for (const id of [run.id, second.id]) {
        const detail = await r.get(`/api/projects/proj_1/runs/${id}`);
        expect(detail.attempts.map((attempt: Json) => [attempt.runnerVersion, attempt.agentVersion])).toEqual([[null, null]]);
      }
      const page = await r.get(`/api/runners/${runnerId}/runs`);
      expect(page.rows.map((row: Json) => [row.runnerVersion, row.agentVersion])).toEqual([[null, null], [null, null]]);
    } finally { r.e.sqlite.close(); }
  });
});
