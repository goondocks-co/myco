/**
 * What the clock dispatches by itself: one Project's fault never stops the others, two wakes start one run, and a task
 * keeps to its interval, its ceiling and its Project's hold.
 */
import { describe, expect, it } from 'bun:test';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { UNSIGNED_APP } from './helpers/github-app.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { changingAtStatement } from './helpers/store-faults.js';
import { HARNESS_AGENT_ID } from '@myco-server-worker/core/harness.js';
import { decideTask as decide, runScheduledTasks as runClock } from '@myco-server-worker/core/scheduled-tasks.js';
import { readScheduleFacts } from '@myco-server-worker/core/schedule-decision.js';
import { type TaskSchedule } from '@myco-server-worker/core/jobs.js';
import { runTick } from '@myco-server-worker/core/tick.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
import { seedCredential } from './helpers/d1.js';
import { insertFixtureEvents, sqliteEnv, withHarness } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const ORIGIN = 'https://s';
const SMOKE: TaskSchedule = { intervalSeconds: 86_400, runIn: ['sleep'], overlap: 'skip', maxRunsPerDay: 2 };

async function freshWorker(env: ServerEnv, now: number) {
  await env.db.prepare('UPDATE runner_contacts SET last_seen_at=?,updated_at=?').bind(now,now).run();
}
async function runScheduledTasks(...args: Parameters<typeof runClock>) {
  await freshWorker(args[0],args[2]);
  return runClock(...args);
}
async function decideTask(...args: Parameters<typeof decide>) {
  await freshWorker(args[0],args[7]);
  return decide(...args);
}

function fixture(opts: { bound?: boolean } = {}) {
  const e = sqliteEnv({ workerLogin: true });
  Object.assign(e.env, UNSIGNED_APP);
  const launches: Array<{ runId: string; envVars: Record<string, string> }> = [];
  const base = opts.bound === false ? e.serverEnv : withHarness(() => e.serverEnv, { launch: async (spec) => { launches.push(spec); } });
  const env: ServerEnv = { ...base, wake: async () => {} };
  const setting = (leaf: string, value: unknown) => e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, ?, 'mem_1')`, [leaf, JSON.stringify(value), NOW]);
  const token = seedCredential(e.sqlite, { id: 'mt_seed', expiresAt: NOW + 100 * DAY });
  for (const project of ['proj_1','proj_2']) e.sqlite.run(`INSERT INTO project_repositories(project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by)
    VALUES(?,'fixture','https://example.test/repo','main',1296269,41,1,'fixture')`, [project]);
  e.sqlite.run("INSERT INTO runners(id,name,created_at) VALUES('rn_schedule','Schedule fixture',?)", [NOW]);
  e.sqlite.run(`INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES('rc_schedule','rn_schedule','fixture',1,?,?,'rc_schedule')`, [NOW, NOW + 100 * DAY]);
  e.sqlite.run(`INSERT INTO runner_contacts(runner_id,machine_id,offers,capabilities,last_seen_at,updated_at)
    VALUES('rn_schedule','machine_1',?,?,?,?)`, [JSON.stringify([offeredHarness('claude-code')]),JSON.stringify(capabilitiesRequiredBy('canopy-map')),NOW,NOW]);
  e.sqlite.run("UPDATE members SET role='admin' WHERE id=(SELECT member_id FROM member_credentials WHERE id=?)", [token]);
  const receipt = (projectId: string, at: number) => e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, holds_content)
    VALUES (?, ?, 'machine_1', ?, ?, ?, 'claude-code', 1)`, [projectId, `s_${projectId}_${at}`, token, at, at]);
  const capability = (projectId: string, name: string, on: boolean) => e.sqlite.run(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?, 'mem_1')`, [projectId, name, on ? 1 : 0, NOW]);
  const runs = (projectId: string) => e.sqlite.query(`SELECT id, task, status, run_context AS runContext, started_at AS startedAt FROM agent_runs WHERE project_id = ? ORDER BY COALESCE(queued_at, started_at), id`).all(projectId) as Array<{ id: string; task: string; status: string; runContext: string | null; startedAt: number | null }>;
  setting('agent.scheduled_tasks_enabled', true);
  capability('proj_1', 'cortex', true);
  capability('proj_2', 'cortex', true);
  return { ...e, env, launches, setting, receipt, capability, runs };
}

function scheduledFixture() {
  const f = fixture();
  f.capability('proj_1', 'canopy', true);
  f.capability('proj_2', 'canopy', true);
  f.setting('agent.tasks', { 'canopy-map': { schedule: { ...SMOKE, enabled: true, preCondition: 'has-capture-since-map', reservedRunsPerDay: { count: 0, preCondition: 'has-capture-since-map' } } } });
  for (const [project, at] of [['proj_1', NOW - 3_600_000], ['proj_2', NOW - 20 * DAY]] as const) {
    f.sqlite.run(`INSERT INTO sessions (project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,ended_at) VALUES (?, 's_clock','m1','tok_1',?,?, 'claude-code',?)`, [project, at, at, at]);
    insertFixtureEvents(f.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT ? AS project_id,'s_clock' AS session_id,'p_clock' AS prompt_id,'e_clock' AS event_id,'scheduled extraction input' AS text,'user' AS origin,'h_clock' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at,0 AS processed)`, [project, at, at, at]);
  }
  return f;
}

it('one Project that cannot be scheduled is on record as a failure while the others are scheduled', async () => {
  const f = fixture({ bound: false });
  for (const project of ['proj_1', 'proj_2']) { f.capability(project, 'canopy', true); f.receipt(project, NOW); }
  f.sqlite.run("CREATE TRIGGER boom BEFORE INSERT ON agent_runs WHEN NEW.project_id='proj_1' BEGIN SELECT RAISE(ABORT,'boom'); END");
  const held = () => f.sqlite.query('SELECT job,reason FROM job_failures').all();
  expect((await runTick(f.env, NOW, { serverUrl: ORIGIN, wake: 'clock' })).scheduled).toEqual({ dispatched: 1, skipped: 0, failed: 1 });
  expect(held()).toEqual([{ job: 'scheduled-tasks', reason: 'schedule_project_failed' }]);
  f.sqlite.run('DROP TRIGGER boom');
  await runTick(f.env, NOW + 60_000, { serverUrl: ORIGIN, wake: 'clock' });
  expect(held()).toEqual([]);
});

describe('each gate, by name, in order', () => {
  const leaves = { enabled: true, coldThresholdDays: 14, activeWindowDays: 14, overrides: {} };
  const decide = (f: ReturnType<typeof fixture>, last: number | null, schedule: TaskSchedule = SMOKE, state: 'active' | 'idle' | 'sleep' = 'sleep', now = NOW, project = 'proj_1') =>
    decideTask(f.env, project, last, 'canopy-map', schedule, state, leaves, now);

  it('leaves a quiet Project, a cold one, and one without the capability alone', async () => {
    const f = fixture();
    expect(await decide(f, null)).toBe('quiet');
    expect(await decide(f, NOW - 15 * DAY)).toBe('quiet');
    expect(await decide(f, NOW - 10 * DAY, SMOKE, 'sleep', NOW, 'proj_1')).toBeNull();
    expect(await decide(f, NOW - 10 * DAY, SMOKE, 'sleep', NOW, 'proj_1')).toBeNull();
    const cold = { ...leaves, coldThresholdDays: 5 };
    expect(await decideTask(f.env, 'proj_1', NOW - 10 * DAY, 'canopy-map', SMOKE, 'sleep', cold, NOW)).toBe('cold');
    expect(await decideTask(f.env, 'proj_1', NOW - 10 * DAY, 'canopy-map', { ...SMOKE, runWhenCold: true }, 'sleep', cold, NOW)).toBeNull();
    f.capability('proj_1', 'canopy', false);
    expect(await decide(f, NOW - DAY)).toBe('capability_off');
  });

  it('skips a task already live under the skip policy, waits out the interval, keeps to its states, honours a named precondition, and meets its ceiling once a day', async () => {
    const f = fixture();
    f.sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`, [HARNESS_AGENT_ID, NOW]);
    f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'live', ?, 'canopy-map', 'running', ?)`, [HARNESS_AGENT_ID, NOW - 60_000]);
    expect(await decide(f, NOW - DAY)).toBe('already_running');
    expect(await decide(f, NOW - DAY, { ...SMOKE, enabled: false })).toBe('disabled');
    expect(await decide(f, NOW - DAY, { ...SMOKE, overlap: 'queue' })).toBe('not_yet');
    f.sqlite.run(`UPDATE agent_runs SET status = 'completed', started_at = COALESCE(started_at, queued_at), completed_at = ? WHERE id = 'live'`, [NOW - 59_000]);
    expect(await decide(f, NOW - DAY)).toBe('not_yet');
    expect(await decide(f, NOW - DAY, SMOKE, 'sleep', NOW + DAY)).toBeNull();
    expect(await decide(f, NOW - DAY, SMOKE, 'active', NOW + DAY)).toBe('not_in_state');
    expect(await decide(f, NOW - DAY, { ...SMOKE, preCondition: 'never-registered' }, 'sleep', NOW + DAY)).toBe('precondition');
    f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'earlier', ?, 'canopy-map', 'completed', ?)`, [HARNESS_AGENT_ID, NOW + DAY - 3_600_000]);
    expect(await decide(f, NOW - DAY, { ...SMOKE, intervalSeconds: 1, maxRunsPerDay: 1 }, 'sleep', NOW + DAY)).toBe('max_runs_per_day');
    expect(await decide(f, NOW - DAY, { ...SMOKE, intervalSeconds: 1, maxRunsPerDay: 3 }, 'sleep', NOW + DAY)).toBeNull();
  });
});

describe('one wake of the clock', () => {
  it('writes one row for one task when two wakes decide at once: the write refuses beside a live run', async () => {
    const f = scheduledFixture();
    f.receipt('proj_1', NOW - 3_600_000);
    // The second wake reads the same answers the first read, and its write meets the first's row.
    const landing = changingAtStatement(f.env.db, 'runs.queueRecordWrite', () => {
      f.sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?) ON CONFLICT DO NOTHING`, [HARNESS_AGENT_ID, NOW]);
      f.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'other-wake', ?, 'canopy-map', 'queued', ?)`, [HARNESS_AGENT_ID, NOW]);
    });
    const racing: ServerEnv = { ...f.env, db: landing.store };
    expect(await runScheduledTasks(racing, 'sleep', NOW, ORIGIN)).toEqual({ dispatched: 0, skipped: 0 });
    expect(landing.landed()).toBe(true);
    expect(f.runs('proj_1').map((r) => r.id)).toEqual(['other-wake']);
    expect(f.launches).toHaveLength(0);
    expect((f.sqlite.query(`SELECT COUNT(*) c FROM member_credentials WHERE member_id = 'mem_harness' AND revoked_at IS NULL`).get() as { c: number }).c).toBe(0);
  });
});

it('slows repeated repository failures for only their Project and clears the notice on success', async () => {
  const f = fixture();
  try {
    f.capability('proj_1', 'canopy', true);
    f.capability('proj_2', 'canopy', true);
    f.sqlite.run(`INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,1)`);
    const ended = (id: string, status: string, at: number, code = 'access_refused') => f.sqlite.run(
      `INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,error,error_code,run_context,dispatch_spec)
       VALUES('proj_1',?,'myco-agent','canopy-map',?,?,?,?,?,?,?)`,
      [id,status,at,at+1000,status === 'failed' ? 'the worker failed while driving the run (repository_unprepared)' : null,
        status === 'failed' ? 'repository_unprepared' : null,JSON.stringify({repositoryFailureCode:code}),JSON.stringify({actor:'clock'})]);
    const notices = async () => (await readSignals(f.env, NOW)).items.filter(item => item.kind === 'repository_preparation_failed');
    ended('first', 'failed', NOW - 10_000);
    expect(await notices()).toEqual([]);
    ended('second', 'failed', NOW - 5000);
    expect(await notices()).toMatchObject([{projectId:'proj_1',failure:{code:'access_refused'},failures:2,retryAt:expect.any(Number)}]);
    // With automatic work off nothing starts it, so no time is given.
    f.setting('agent.scheduled_tasks_enabled', false);
    expect(await notices()).toMatchObject([{retryAt:null}]);
    f.setting('agent.scheduled_tasks_enabled', true);
    f.capability('proj_1', 'canopy', false);
    expect(await notices()).toEqual([]);
    f.capability('proj_1', 'canopy', true);
    f.setting('agent.tasks', {'canopy-map':{schedule:{enabled:false}}});
    expect(await notices()).toMatchObject([{retryAt:null}]);
    f.setting('agent.tasks', {});
    ended('knowledge-only', 'completed', NOW - 2000);
    f.sqlite.run("UPDATE agent_runs SET task='extract-curate' WHERE id='knowledge-only'");
    expect(await notices()).toMatchObject([{projectId:'proj_1',failure:{code:'access_refused'}}]);
    const schedule = { ...SMOKE, intervalSeconds: 1, maxRunsPerDay: 100, runIn: ['active'] } as TaskSchedule;
    const leaves = { activeWindowDays: 30, coldThresholdDays: 7 };
    expect(await decideTask(f.env,'proj_1',NOW,'canopy-map',schedule,'active',leaves,NOW)).toBe('repository_backoff');
    expect(await decideTask(f.env,'proj_2',NOW,'canopy-map',schedule,'active',leaves,NOW)).toBeNull();
    f.sqlite.run("UPDATE agent_runs SET run_context=? WHERE id IN ('first','second')", [JSON.stringify({ repositoryFailureCode: 'timed_out' })]);
    expect(await notices()).toMatchObject([{ failure: { code: 'timed_out' }, backoff: false }]);
    expect(await decideTask(f.env,'proj_1',NOW,'canopy-map',schedule,'active',leaves,NOW)).toBeNull();
    f.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,error,error_code,run_context,dispatch_spec)
      VALUES('proj_2','bad-context','myco-agent','canopy-map','failed',?,?, 'the worker failed while driving the run (repository_unprepared)','repository_unprepared','not-json',?)`, [NOW-1000,NOW-500,JSON.stringify({ actor: 'clock' })]);
    await readScheduleFacts(f.env, ['canopy-map'], NOW);
    expect(await notices()).toMatchObject([{ projectId: 'proj_1', failure: { code: 'timed_out' } }]);

    ended('success','completed',NOW - 1000);
    expect(await notices()).toEqual([]);
    expect(await decideTask(f.env,'proj_1',NOW,'canopy-map',schedule,'active',leaves,NOW)).toBeNull();
  } finally { f.sqlite.close(); }
});
