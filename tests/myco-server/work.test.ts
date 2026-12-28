/**
 * Myco's work over a window (`/api/work`): what the runs produced, counted by outcome rather than by status.
 *
 * A learning run marked failed that saved spores reports them, with its failure as a note; a run that completed having
 * written nothing remains in the counts and is omitted from the timeline; a failed search-index update a later one recovered from is a retry, not
 * a failure. A member who is not an admin reads all of it, cost included.
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The UTC day holding NOW: a supported window, so the summary reads the rollups. */
const SINCE = Math.floor(NOW / DAY) * DAY;
const END = SINCE + DAY;

interface RunSeed { task: string; status: string; at: number; tokens?: number | null; cost?: number | null; error?: string | null; durationMs?: number }

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  const { sqlite } = fixture;
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const run = (project: string, id: string, r: RunSeed) =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, tokens_used, cost_usd, error)
                VALUES (?, ?, 'agent_1', ?, ?, ?, ?, ?, ?, ?)`,
    [project, id, r.task, r.status, r.at, r.status === 'queued' || r.status === 'running' ? null : r.at + (r.durationMs ?? 1000), r.tokens ?? null, r.cost ?? null, r.error ?? null]);
  const spore = (project: string, id: string, author: string, session: string) => {
    sqlite.run(`INSERT OR IGNORE INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, ?, 'm1', 'tok_1', ?, ?)`, [project, session, NOW, NOW]);
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, observation_type, status, content, author, created_at) VALUES (?, ?, 'agent_1', ?, 'gotcha', 'active', 'x', ?, ?)`,
      [project, id, session, author, NOW]);
  };
  const wrote = (project: string, runId: string, tool: string, payload: Record<string, unknown>) =>
    sqlite.run(`INSERT INTO agent_run_events (project_id, run_id, event_type, tool_name, outcome, payload, recorded_at) VALUES (?, ?, 'run_write', ?, 'written', ?, ?)`,
      [project, runId, tool, JSON.stringify(payload), NOW]);
  const report = (project: string, runId: string, summary: string) =>
    sqlite.run(`INSERT INTO agent_reports (project_id, run_id, agent_id, action, summary, created_at) VALUES (?, ?, 'agent_1', 'extract', ?, ?)`, [project, runId, summary, NOW]);
  const get = async (path: string, sub?: string) => {
    const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(fixture.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4' } }), env);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const runAt = (project: string, id: string, task: string, status: string, at: { queuedAt?: number | null; startedAt?: number | null; completedAt?: number | null; cost?: number | null }) =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, started_at, completed_at, cost_usd) VALUES (?, ?, 'agent_1', ?, ?, ?, ?, ?, ?)`,
      [project, id, task, status, at.queuedAt ?? null, at.startedAt ?? null, at.completedAt ?? null, at.cost ?? null]);
  return { sqlite, run, runAt, spore, wrote, report, get };
}

const window = `since=${SINCE}&until=${END}`;

describe('Myco\'s work', () => {
  it('counts learning by the spores it wrote, keeps a failed run\'s spores with its failure as a note, and counts completed passes that changed nothing', async () => {
    const { run, spore, report, get } = await harness();
    run('proj_1', 'run_l1', { task: 'extract-curate', status: 'completed', at: NOW - 5 * HOUR, tokens: 1000, cost: 0.5, durationMs: 60_000 });
    spore('proj_1', 'sp1', 'run_l1', 's1');
    spore('proj_1', 'sp2', 'run_l1', 's2');
    run('proj_1', 'run_l2', { task: 'extract-curate', status: 'failed', at: NOW - 4 * HOUR, tokens: 500, cost: 0.25, error: 'the run ended without its artifact' });
    spore('proj_1', 'sp3', 'run_l2', 's3');
    report('proj_1', 'run_l2', 'stopped on a refused Bash call');
    run('proj_1', 'run_l3', { task: 'extract-curate', status: 'failed', at: NOW - 3 * HOUR, error: 'the runtime went away' });
    run('proj_1', 'run_l4', { task: 'extract-curate', status: 'completed', at: NOW - 2 * HOUR, tokens: 3000, cost: 1.5, durationMs: 120_000 });
    // Outside the window: counted nowhere.
    run('proj_1', 'run_old', { task: 'extract-curate', status: 'completed', at: SINCE - 2000 });
    spore('proj_1', 'sp_old', 'run_old', 's9');

    const { status, body } = await get(`/api/work?${window}`);
    expect(status).toBe(200);
    expect(body.window).toEqual({ since: SINCE, until: END });
    expect(body.state).toBe('ready');
    expect(body.summary).toEqual([{
      projectId: 'proj_1', kind: 'learn', task: 'extract-curate', produced: 2,
      runs: { completed: 2, failed: 2 },
      outcome: { spores: 3, sessions: 3, maps: 0 },
      failedWithOutput: 1, failed: 1,
      failure: { runs: 1, latestAt: NOW - 3 * HOUR + 1000, latestRunId: 'run_l3', unresolved: false },
      latestAt: NOW - 2 * HOUR + 120_000,
      tokens: 4500, costUsd: 2.25, runsWithoutCost: 1,
      spend: { tokens: [1000, 3000], costUsd: [0.5, 1.5], durationMs: [60_000, 120_000] },
    }]);
    expect(body.timeline.map((r: any) => [r.id, r.result, r.outcome.spores, r.failure])).toEqual([
      ['run_l3', 'failed', 0, { cause: 'the runtime went away', code: 'machine_unresponsive', error: 'the runtime went away', source: 'error' }],
      ['run_l2', 'failed_with_output', 1, { cause: 'the run ended without its artifact', code: 'ended_without_result', error: 'the run ended without its artifact', source: 'error' }],
      ['run_l1', 'produced', 2, null],
    ]);
    expect(body.hasMore).toBe(false);
  });

  it('covers the Projects named, and every Project that accepts capture when none is', async () => {
    const { sqlite, run, spore, get } = await harness();
    run('proj_1', 'run_a', { task: 'extract-curate', status: 'completed', at: NOW - HOUR });
    spore('proj_1', 'sp_a', 'run_a', 's1');
    run('proj_2', 'run_b', { task: 'extract-curate', status: 'completed', at: NOW - HOUR });
    spore('proj_2', 'sp_b', 'run_b', 's1');
    expect((await get(`/api/work?${window}&project=proj_2`)).body.summary.map((o: any) => o.projectId)).toEqual(['proj_2']);
    sqlite.run(`UPDATE projects SET archived_at = ?, archived_by = 'mem_machine_1' WHERE project_id = 'proj_2'`, [NOW]);
    expect((await get(`/api/work?${window}`)).body.summary.map((o: any) => o.projectId)).toEqual(['proj_1']);
    expect((await get(`/api/work?${window}&project=absent`)).status).toBe(404);
  });
});
