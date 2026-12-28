/**
 * Work history's maintained rollups: built by the shared catch-up, kept by source writes, and read as `building`
 * until catch-up finishes.
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';

const DAY = 86_400_000;
const NOW = 1_700_000_000_000;
const SINCE = Math.floor(NOW / DAY) * DAY;
const window = `since=${SINCE}&until=${SINCE + DAY}`;

async function rig(fixture = sqliteEnv()) {
  const env = { ...fixture.env, ...OWNER_ENV };
  const { sqlite, db } = fixture;
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const run = (project: string, id: string, task: string, status: string, at: number, extra: { tokens?: number; cost?: number; dryRun?: number } = {}) =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, tokens_used, cost_usd, dry_run) VALUES (?, ?, 'agent_1', ?, ?, ?, ?, ?, ?, ?)`,
      [project, id, task, status, at - 1000, at, extra.tokens ?? null, extra.cost ?? null, extra.dryRun ?? 0]);
  const spore = (project: string, id: string, author: string, session: string) => {
    sqlite.run(`INSERT OR IGNORE INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, ?, 'm1', 'tok_1', ?, ?)`, [project, session, NOW, NOW]);
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, observation_type, status, content, author, created_at) VALUES (?, ?, 'agent_1', ?, 'gotcha', 'active', 'x', ?, ?)`, [project, id, session, author, NOW]);
  };
  const get = async (path: string) => {
    const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(fixture.db, Date.now()), 'cf-connecting-ip': '1.2.3.4' } }), env);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const rows = (table: string, columns: string) => sqlite.query(`SELECT ${columns} FROM ${table} ORDER BY 1, 2`).all() as Record<string, unknown>[];
  return { sqlite, db, run, spore, get, rows };
}

describe('work history', () => {
  it('holds a contribution to its sources: a late spore, a cost that arrives, a run reopened, a correction of the output', async () => {
    const r = await rig();
    try {
      r.run('proj_1', 'run_1', 'extract-curate', 'completed', SINCE + 1000, { tokens: 100 });
      r.spore('proj_1', 'sp_1', 'run_1', 's_1');
      const week = `since=${SINCE - 6 * DAY}&until=${SINCE + DAY}`;
      const outcome = async (q = window) => (await r.get(`/api/work?${q}`)).body.summary[0];
      expect(await outcome()).toMatchObject({ runs: { completed: 1 }, runsWithoutCost: 1, outcome: { spores: 1, sessions: 1 } });

      // A spore written after the run ended counts, and a session stays distinct.
      r.spore('proj_1', 'sp_2', 'run_1', 's_1');
      r.spore('proj_1', 'sp_3', 'run_1', 's_2');
      expect((await outcome()).outcome).toMatchObject({ spores: 3, sessions: 2 });
      expect((await outcome(week)).outcome).toMatchObject({ spores: 3, sessions: 2 });

      // A cost settling later is folded in, and the run no longer counts as reporting none.
      r.sqlite.run(`UPDATE agent_runs SET cost_usd = 0.25 WHERE id = 'run_1'`);
      expect(await outcome()).toMatchObject({ costUsd: 0.25, runsWithoutCost: 0 });

      // A spore's session corrected moves its membership and nothing drifts.
      r.sqlite.run(`UPDATE spores SET session_id = 's_1' WHERE id = 'sp_3'`);
      expect((await outcome()).outcome).toMatchObject({ spores: 3, sessions: 1 });

      // A run put back in flight leaves history entirely until it ends again.
      r.sqlite.run(`UPDATE agent_runs SET status = 'running', completed_at = NULL WHERE id = 'run_1'`);
      expect((await r.get(`/api/work?${window}`)).body.summary).toEqual([]);
      expect(r.rows('work_daily', 'project_id, runs')).toEqual([]);
      expect(r.rows('work_window_totals', 'project_id, sessions')).toEqual([]);
    } finally { r.sqlite.close(); }
  });
});
