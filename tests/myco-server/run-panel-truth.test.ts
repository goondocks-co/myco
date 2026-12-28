import { describe, expect, it } from 'bun:test';

import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const REQUESTED = { tier: 'high', model: 'gpt-requested', effort: 'high', sources: { tier: 'task', model: 'configured' } };
const IDENTITY = { status: 'reported', source: 'harness', primary: { model: 'gpt-actual', provider: 'openai' }, models: [{ model: 'gpt-actual', provider: 'openai', source: 'harness', usage: null }] };

type Answer = Record<string, any>;
async function fixture() {
  const f = sqliteEnv();
  f.sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('audit_agent', 'audit', 'built-in', 1, ?)`, [NOW]);
  const run = (id: string, task = 'canopy-map', status = 'completed', at = NOW - 1_000, context: object = {}) => {
    f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, instruction, queued_at, started_at, completed_at, run_context, execution_overrides, usage_data)
      VALUES ('proj_1', ?, 'audit_agent', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, task, status, 'Stored prompt\nwith exact launch text.', at - 2_000, at - 1_000, at, JSON.stringify(context), JSON.stringify({ requested: REQUESTED }), JSON.stringify({ identity: IDENTITY })]);
  };
  const get = async (path: string, sub?: string): Promise<Answer> => {
    const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(f.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4' } }), { ...f.env, ...OWNER_ENV });
    expect(res.status).toBe(200);
    return await res.json() as Answer;
  };
  return { ...f, run, get };
}

describe('run panel recorded evidence', () => {

  it('keeps terminal error distinct from a success report in work', async () => {
    const f = await fixture();
    try {
      f.run('failed', 'canopy-map', 'failed');
      f.sqlite.run(`UPDATE agent_runs SET error = 'the runtime went away', error_code = 'machine_unresponsive' WHERE id = 'failed'`);
      f.sqlite.run(`INSERT INTO agent_reports (project_id, run_id, agent_id, action, summary, details, created_at) VALUES ('proj_1', 'failed', 'audit_agent', 'map', 'Saved the map successfully', 'Detailed account of the pass.', ?)`, [NOW]);
      const work = await f.get(`/api/work?since=${Math.floor(NOW / DAY) * DAY}&until=${Math.floor(NOW / DAY) * DAY + DAY}`);
      expect(work.timeline[0].failure).toEqual({ cause: 'the runtime went away', code: 'machine_unresponsive', error: 'the runtime went away', source: 'error' });
    } finally { f.sqlite.close(); }
  });

  it('bounds project lists to the selected outcome window and leaves show-all unbounded', async () => {
    const f = await fixture();
    try {
      f.run('today');
      f.run('yesterday', 'canopy-map', 'completed', NOW - DAY - 1);
      const windowed = await f.get(`/api/projects/proj_1/runs?since=${NOW - DAY}&until=${NOW}`);
      expect(windowed.rows.map((row: Answer) => row.id)).toEqual(['today']);
      const all = await f.get('/api/projects/proj_1/runs');
      expect(all.rows.map((row: Answer) => row.id)).toContain('yesterday');
    } finally { f.sqlite.close(); }
  });
});

it('redacts an access-key canary in the prompt projection and preserves the stored instruction', async () => {
  const f = await fixture();
  try {
    f.run('secret_canary');
    const canary = `sk-proj-${'Q'.repeat(40)}`;
    const budgets = 'Keep max_tokens=4096 and token_budget: 12000; token_limit=8000.';
    const instruction = `Use this key: ${canary}\nKeep map entries bounded.\n${budgets}`;
    f.sqlite.run('UPDATE agent_runs SET instruction = ? WHERE id = ?', [instruction, 'secret_canary']);
    const detail = await f.get('/api/projects/proj_1/runs/secret_canary');
    expect(JSON.stringify(detail)).not.toContain(canary);
    expect(detail.run.instruction).toContain('Keep map entries bounded.');
    expect(detail.run.instruction).toContain('[REDACTED]');
    expect(detail.run.instruction).toContain(budgets);
    expect(f.sqlite.query('SELECT instruction FROM agent_runs WHERE id = ?').get('secret_canary')).toEqual({ instruction });
  } finally { f.sqlite.close(); }
});

it('tells an administrator alone who paid for a run', async () => {
  const f = await fixture();
  try {
    f.run('paid');
    f.sqlite.run("INSERT INTO runners (id, name, created_at) VALUES ('rn_mini', 'mini', ?)", [NOW]);
    f.sqlite.run(`INSERT INTO agent_run_attempts (project_id, run_id, attempt_id, leased_by, claimed_at, owner_kind, runner_id, runner_payer)
      VALUES ('proj_1', 'paid', 'paid-0', 'credential', ?, 'runner', 'rn_mini', 'stored')`, [NOW]);
    seedMemberRoleAccount(f.sqlite);
    const paid = async (sub?: string) => (await f.get('/api/runners/rn_mini/runs', sub)).rows.map((row: Answer) => row.payment);
    expect([await paid(), await paid(MEMBER_SUB)]).toEqual([[{ payer: 'stored' }], [undefined]]);
  } finally { f.sqlite.close(); }
});
