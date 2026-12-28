import { describe, expect, it } from 'bun:test';
import { budgetFixture } from './helpers/budget-fixture.js';
import { readBudgetStatus } from '@myco-server-worker/db/runs/budget.js';
import { automaticFits, budgetHold } from '@myco-server-worker/db/runs/budget-policy.js';
import { BUDGET_WINDOW_MS } from '@myco-server-worker/core/budget-policy.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';

type Fixture = Awaited<ReturnType<typeof budgetFixture>>;
const spent = async (f: Fixture, now = f.now) => {
  const status = await readBudgetStatus(f.db, now);
  return { state: status.state, automatic: status.automaticUsd, manual: status.manualUsd, live: status.liveUsd, unconfirmed: status.unconfirmed?.count ?? null };
};
const catchUp = (f: Fixture, now = f.now) => catchUpProjections(f.db, { budget: { calls: 10_000, wallMs: 60_000 }, clock: () => now });
const rebuild = (f: Fixture) => {
  f.sqlite.run('DELETE FROM attempt_spend');
  f.sqlite.run("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE projection='budget'");
};

describe('rolling spend accounting', () => {

  it('catches up history to the same totals the triggers keep, through interleaved writes and replay', async () => {
    const totals = (f: Fixture) => f.sqlite.query('SELECT project_id,origin,usd+usd_carry AS usd,live_usd+live_usd_carry AS live,unconfirmed,unconfirmed_estimate_usd+unconfirmed_estimate_usd_carry AS estimate FROM budget_totals ORDER BY 1,2').all();
    const scenario = async (rebuildMidway: boolean) => {
      const f = await budgetFixture();
      for (let i = 0; i < 70; i++) f.history(`h${i}`, i % 3 === 0 ? null : 0.01 * (i % 7), i % 2 === 0 ? 'automatic' : 'manual', f.now - i * 60_000);
      for (let i = 0; i < 5; i++) f.history(`expired${i}`, 1, 'automatic', f.now - BUDGET_WINDOW_MS - 1 - i);
      f.history('running', null, 'automatic', f.now - 5, 0.07);
      f.sqlite.run("UPDATE agent_runs SET status='running' WHERE id='running'");
      if (rebuildMidway) {
        rebuild(f);
        await catchUpProjections(f.db, { budget: { calls: 8, wallMs: 60_000 }, clock: () => f.now });
        expect((await spent(f)).state).toBe('building');
      }
      // Writes before and after the cursor while a catch-up is part way through.
      f.sqlite.run("UPDATE agent_runs SET status='completed' WHERE id='running'");
      f.history('late', 0.5);
      f.sqlite.run("DELETE FROM agent_runs WHERE id='h1'");
      if (rebuildMidway) await catchUp(f);
      return f;
    };
    const kept = await scenario(false), rebuilt = await scenario(true);
    try {
      expect((await spent(rebuilt)).state).toBe('ready');
      expect(await spent(rebuilt)).toEqual(await spent(kept));
      expect(totals(rebuilt)).toEqual(totals(kept));
      // Replaying every page changes nothing.
      rebuilt.sqlite.run("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE projection='budget'");
      await catchUp(rebuilt);
      expect(totals(rebuilt)).toEqual(totals(kept));
    } finally { kept.sqlite.close(); rebuilt.sqlite.close(); }
  });

  it('compares source precision exactly at the budget boundary, as a recount of the attempts does', async () => {
    for (const [spentUsd, estimate, admitted] of [[0.9000004, 0.10, false], [0.8999996, 0.1000002, true]] as const) {
      const f = await budgetFixture();
      try {
        await f.setting(1);
        f.history('settled', spentUsd);
        const candidate = f.queue('candidate');
        expect(await automaticFits(f.db, estimate, f.now)).toBe(admitted);
        expect(await budgetHold(f.db, candidate.projectId, candidate.id, estimate, f.now)).toBe(admitted ? null : 'budget');
        expect((await spent(f)).automatic).toBe(spentUsd);
      } finally { f.sqlite.close(); }
    }
  });
});
