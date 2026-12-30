/**
 * What Myco is doing now (`/api/work/now`): why work waits, in the server's own words, and what only an administrator is
 * told.
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { todayProjects } from '@myco-server-worker/db/runs/now.js';
import { readWorkNow } from '@myco-server-worker/read/work-now.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';

const NOW = 4_000_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function harness() {
  const fixture = sqliteEnv();
  const { sqlite } = fixture;
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  for (const id of ['proj_1', 'proj_2']) sqlite.run('INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES (?, ?, 1)', [id, id]);
  sqlite.run("INSERT INTO runners(id,name,created_at) VALUES('rn_mini','homelab-mini',1)");
  sqlite.run(`INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES('rc_mini','rn_mini','fixture',1,?,?,'rc_mini')`, [NOW, NOW + HOUR]);
  const run = (project: string, id: string, task: string, status: string, at: number, over: { heldBy?: string; error?: string; runner?: string } = {}) =>
    sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, origin, started_at, completed_at, queued_at, held_by, error, model, leased_runner_id, leased_runner_credential_id)
      VALUES (?, ?, 'agent_1', ?, ?, 'automatic', ?, ?, ?, ?, ?, 'claude-sonnet-4-5', ?, ?)`,
    [project, id, task, status, status === 'queued' ? null : at, status === 'queued' || status === 'running' ? null : at + 1000,
      at, over.heldBy ?? null, over.error ?? null, over.runner ?? null, over.runner === undefined ? null : 'rc_mini']);
  const call = (project: string, runId: string, tool: string, payload: Record<string, unknown>, at: number, outcome = 'success') =>
    sqlite.run(`INSERT INTO agent_run_events (project_id, run_id, event_type, tool_name, outcome, payload, recorded_at) VALUES (?, ?, 'run_tool', ?, ?, ?, ?)`,
      [project, runId, tool, outcome, JSON.stringify(payload), at]);
  const read = (scope: { projectId: string } | { all: true } = { projectId: 'proj_1' }, now = NOW) =>
    readWorkNow(fixture.serverEnv as never, 'projectId' in scope ? { kind: 'named', projectIds: [scope.projectId] } : { kind: 'unrestricted' }, { kind: 'unrestricted' }, now, true);
  return { fixture, sqlite, run, call, read };
}

describe('Myco’s work now', () => {
  it('names a failure by its own refusal until a later run succeeds', async () => {
    const h = harness();
    h.sqlite.run(`INSERT INTO runner_contacts(runner_id,offers,capabilities,last_reason,last_seen_at,updated_at) VALUES('rn_mini',?,?,'no_harness',?,?)`,
      [JSON.stringify([{ ...offeredHarness('claude-code'), authenticated: false }]), JSON.stringify(WORKER_CAPABILITIES), NOW, NOW]);
    h.run('proj_1', 'learn_1', 'extract-curate', 'failed', NOW - 2 * HOUR, { error: 'the run ended without its artifact' });
    h.run('proj_1', 'learn_2', 'extract-curate', 'failed', NOW - HOUR, { error: 'the run ended without its artifact' });
    h.call('proj_1', 'learn_2', 'myco_spores', { op: 'save', failure: { code: 'invalid_input', message: 'agent_line was 171 characters; the limit is 158.' } }, NOW - HOUR + 1000, 'failed');
    const needs = (await h.read()).needsYou;
    expect(needs.find((item) => item.key === 'failed:proj_1:extract-curate')).toEqual({
      key: 'failed:proj_1:extract-curate', projectId: 'proj_1', what: 'Learning from sessions failed twice in a row',
      why: 'agent_line was 171 characters; the limit is 158.', at: NOW - HOUR, runId: 'learn_2', retryAt: null, retrying: false,
    });

    h.run('proj_1', 'learn_3', 'extract-curate', 'completed', NOW - MINUTE);
    expect((await h.read()).needsYou).toEqual([]);

    // Turn summaries count like any other work, with the stored reason in words; a run a member cancelled needs nobody.
    h.run('proj_1', 'cards_1', 'turn-cards', 'failed', NOW - HOUR, { error: 'the run ended without its report: a call failed or was refused: Bash (refused)' });
    h.run('proj_1', 'title_1', 'title-summary', 'failed', NOW - HOUR);
    h.sqlite.run("UPDATE agent_runs SET error_code='run_cancelled' WHERE id='title_1'");
    expect((await h.read()).needsYou.filter((item) => item.key.startsWith('failed:'))).toMatchObject([
      { key: 'failed:proj_1:turn-cards', why: 'The agent stopped without reporting what it did. One of its calls was refused.' }]);
    // A failure of work its Project turned off, or one more than a week old, leaves nothing to act on and puts no Project first.
    const failing = async () => (await h.read({ all: true })).needsYou.filter((item) => item.key.startsWith('failed:')).map((item) => item.key);
    const first = async () => (await todayProjects(h.fixture.db, { kind: 'unrestricted' }, NOW - 7 * 24 * HOUR)).read[0];
    h.sqlite.run("UPDATE projects SET created_at=? WHERE project_id='proj_2'", [NOW]);
    expect([await failing(), await first()]).toEqual([['failed:proj_1:turn-cards'], 'proj_1']);
    h.sqlite.run("INSERT INTO project_capabilities VALUES('proj_1','vault_evolution',0,1,'fixture')");
    expect([await failing(), await first()]).toEqual([[], 'proj_2']);
    h.sqlite.run('DELETE FROM project_capabilities');
    h.sqlite.run("UPDATE agent_runs SET started_at=?1,queued_at=?1 WHERE id='cards_1'", [NOW - 8 * 24 * HOUR]);
    expect([await failing(), await first()]).toEqual([[], 'proj_2']);
  });

  it('tells of a session Myco stopped trying, also where it goes on with a later one', async () => {
    const h = harness();
    for (const [id, at] of [['stopped', NOW - 2 * HOUR], ['again', NOW - HOUR]] as const) {
      h.run('proj_1', `learn_${id}`, 'extract-curate', 'failed', at);
      h.sqlite.run('UPDATE agent_runs SET subject=?1 WHERE id=?2', [`session:${id}`, `learn_${id}`]);
    }
    h.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','again','m1','tok_1',?1,?1)", [NOW - HOUR]);
    h.sqlite.run("INSERT INTO learning_sessions(project_id,session_id,init_state,source_activity_at,quiet_at,eligible_at) VALUES('proj_1','again','ready',?1,?1,?1)", [NOW - HOUR]);
    h.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')");
    const failed = async () => (await h.read()).needsYou.filter((item) => item.key.startsWith('failed:'));
    expect(await failed()).toMatchObject([{ runId: 'learn_stopped', retrying: false }]);
    h.sqlite.run("DELETE FROM agent_runs WHERE id='learn_stopped'");
    expect(await failed()).toMatchObject([{ runId: 'learn_again', retrying: true }]);
  });

  it('says the budget holds automatic work from the governor’s own holds, and why a run can never fit', async () => {
    const h = harness();
    expect((await completeBudgetMigration(h.fixture.db, NOW)).active).toBe(true);
    h.run('proj_1', 'run_held', 'extract-curate', 'queued', NOW - HOUR, { heldBy: 'budget' });
    expect((await h.read()).waiting.find((item) => item.key === 'budget')).toMatchObject({ projectId: null, what: 'Automatic work',
      why: 'Paused: the rolling 24-hour budget has no room for the next automatic run. It resumes as earlier spending leaves the window.' });
    h.sqlite.run(`UPDATE agent_runs SET run_context = json_object('budgetEstimateUsd', 500) WHERE id = 'run_held'`);
    expect((await h.read()).waiting.find((item) => item.key === 'budget')?.why).toMatch(/^The next learning run needs a daily budget of at least \$500\.00, and the budget is \$[0-9.]+\. An admin can raise it under Settings → Agents\.$/);
    // The queued run says the same; a member is told that it waits and who can see why, and no amount.
    const { waiting } = await h.read();
    const own = (items: typeof waiting) => items.find(item => item.key.startsWith('queued:'))?.why;
    expect(own(waiting)).toBe(waiting.find(item => item.key === 'budget')!.why);
    const everywhere = { kind: 'unrestricted' } as const;
    const member = await readWorkNow(h.fixture.serverEnv as never, everywhere, everywhere, NOW, false);
    expect(own(member.waiting)).toBe('Waiting on the work budget. An admin can see why under Settings → Agents.');
    expect(JSON.stringify(member)).not.toContain('$');
  });

  it('names the server’s own holds and notices to an administrator alone, for every Project and for one', async () => {
    const h = harness();
    h.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')");
    await completeBudgetMigration(h.fixture.db, NOW);
    h.run('proj_1', 'run_held', 'title-summary', 'queued', NOW - HOUR, { heldBy: 'budget' });
    h.sqlite.run("INSERT INTO runner_contacts(runner_id,offers,capabilities,last_reason,last_seen_at,updated_at) VALUES('rn_mini',?1,?2,'no_harness',?3,?3)",
      [JSON.stringify([{ ...offeredHarness('claude-code'), authenticated: false }]), JSON.stringify(WORKER_CAPABILITIES), NOW]);
    h.sqlite.run("INSERT INTO runners(id,name,created_at) VALUES('rn_paid','paid',1)");
    h.sqlite.run("INSERT INTO runner_contacts(runner_id,offers,capabilities,last_reason,last_seen_at,updated_at) VALUES('rn_paid',?1,?2,'idle',?3,?3)",
      [JSON.stringify([offeredHarness('claude-code')]), JSON.stringify(WORKER_CAPABILITIES), NOW]);
    h.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','waiting','m1','tok_1',?1,?1)", [NOW - 1000]);
    h.sqlite.run("INSERT INTO learning_sessions(project_id,session_id,init_state,source_activity_at,pending_cards) VALUES('proj_1','waiting','ready',?,1)", [NOW - 1000]);
    const backup = async () => ({ attempt: 7, stage: 'export', form: 'staging', startedAt: NOW - MINUTE, recoverable: false, staged: { prefix: 'p', sqlBytes: null, downloadedBytes: 0, parts: 0 } });
    for (const projectIds of [undefined, ['proj_1']]) for (const admin of [true, false]) {
      const everything = admin ? { kind: 'unrestricted' } as const : { kind: 'mine', memberId: 'mem_machine_2' } as const;
      // A member's answer does not depend on what only an administrator's reads, even when that cannot be read.
      const recovery = { status: admin ? backup : async () => { throw new Error('no answer'); } };
      const answer = await readWorkNow({ ...h.fixture.serverEnv, recovery } as never, projectIds === undefined ? everything : { kind: 'named', projectIds }, everything, NOW, admin);
      expect({ admin, projectIds, unavailable: answer.unavailable, marks: Object.keys(answer.marks).sort(), server: [...answer.waiting, ...answer.needsYou].map(item => item.key).filter(key => /^(backup|budget|learning|fallback)/.test(key)).sort() }).toEqual({
        admin, projectIds, unavailable: [], marks: ['fleet', 'knowledge', 'runs', 'sessions', ...(admin ? ['attention', 'recovery', 'updates'] : [])].sort(), server: admin ? ['backup', 'budget', 'learning'] : [],
      });
    }
  });
});
