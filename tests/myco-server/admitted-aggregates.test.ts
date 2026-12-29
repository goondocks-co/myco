/**
 * Every count, total and summary reads the Projects its reader is admitted to: one more Project outside them, full of
 * work, changes no answer. The Projects are named here, as that is how a read leaves one out.
 */
import { expect, it } from 'bun:test';
import { admittedStatement, bindAdmitted } from '@myco-server-worker/db/auth/admitted-page.js';
import { readRemovedRunners, readWorkerFleet } from '@myco-server-worker/core/worker-contacts.js';
import { planStatusTotals } from '@myco-server-worker/db/plans/counts.js';
import { capabilityCoverage } from '@myco-server-worker/db/storage/capability-coverage.js';
import { readSetupProgress } from '@myco-server-worker/db/identity/setup.js';
import { todayProjects, todayQueued, todayRunning } from '@myco-server-worker/db/runs/now.js';
import { queuedWorkExists } from '@myco-server-worker/db/runs/queue.js';
import { sporeTotal, sporeTotalAndFacets } from '@myco-server-worker/db/spores/counts.js';
import { projectsNeedingRepository } from '@myco-server-worker/db/storage/repository-notices.js';
import { sessions_listProjects as listProjects } from '@myco-server-worker/read/catalog/sessions.js';
import { readRunHours } from '@myco-server-worker/read/run-hours.js';
import type { AdmittedProjects } from '@myco-server-worker/read/scope.js';
import { readWorkNow } from '@myco-server-worker/read/work-now.js';
import { readWork } from '@myco-server-worker/read/work.js';
import type { RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import { captureRecency } from '@myco-server-worker/read/capture.js';
import { credentialActivity } from '@myco-server-worker/read/credentials.js';
import { listMachines, machineActivity, machineSummary } from '@myco-server-worker/read/machines.js';
import { admittedProjectsText, todayMarks } from '@myco-server-worker/db/meta/marks.js';
import { seedCredential } from './helpers/d1.js';
import { insertFixtureEvents, sqliteEnv } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SEEN: AdmittedProjects = { kind: 'named', projectIds: ['a', 'b'] };

it('refuses caller visibility overrides and absent filter values', () => {
  const read = admittedStatement('test.filtered', 'SELECT project_id FROM v WHERE project_id={project}');
  for (const slot of ['vEvery', 'vNamed']) expect(() => bindAdmitted(read, SEEN, { [slot]: null, project: 'a' })).toThrow(slot);
  expect(() => bindAdmitted(read, SEEN)).toThrow('project');
  // @ts-expect-error An absent option requires explicit null.
  expect(() => bindAdmitted(read, SEEN, { project: undefined })).toThrow('project');
});

type Fixture = ReturnType<typeof sqliteEnv>;

/** One run of `project` that the runner of `by` claimed at `at` and took to `status`. */
function finishedRun({ sqlite }: Fixture, project: string, id: string, status: string, by: string, at: number) {
  sqlite.run("INSERT OR IGNORE INTO agent_runs(project_id,id,agent_id,task,status,origin,queued_at) VALUES(?1,?2,'a1','extract-curate','queued','automatic',?3)", [project, id, at]);
  sqlite.run("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,owner_kind,runner_id) VALUES(?1,?2,'at'||?2,'c',?3,'runner','rn_'||?4)", [project, id, at - 1, by]);
  sqlite.run(`UPDATE agent_runs SET status=?3,error_code=CASE WHEN ?3='failed' THEN 'cause-'||?1 END,started_at=?5,completed_at=?5+100,leased_runner_id='rn_'||?4,
    leased_runner_credential_id='rc_'||?4,dispatched_by='at'||id WHERE project_id=?1 AND id=?2`, [project, id, status, by, at]);
}

/** A Project with one of everything the aggregates count, `n` of each kind; its runner holds its running run. Project `a` queues the later task. */
function project(f: Fixture, id: string, n: number) {
  const run = (sql: string, ...args: (string | number | null)[]) => f.sqlite.run(sql, args);
  const at = NOW - 2 * HOUR;
  run('INSERT INTO projects(project_id,name,created_at) VALUES(?1,?1,?2)', id, at - n);
  run("INSERT INTO runners(id,name,created_at) VALUES('rn_'||?1,?1,1)", id);
  run("INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES('rc_'||?1,'rn_'||?1,?1,1,1,?2,'rc_'||?1)", id, NOW + DAY);
  run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('eg_'||?1,?1,'grant',1,1)", id);
  run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('im_'||?1,?1,'imported',1,1)", id);
  run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) VALUES(?1,?1||'im','im_'||?1,'type-'||?1,'active','x',1)", id);
  run("INSERT INTO project_remotes(remote,project_id,first_seen_at,bound_by) VALUES('github.com/example/'||?1,?1,1,'mem_machine_1')", id);
  run("INSERT INTO external_grants(id,project_id,label,key_hash,created_by,created_at) VALUES('eg_'||?1,?1,?1,?1,'mem_machine_1',1)", id);
  for (let i = 0; i < n; i++) {
    run(`INSERT INTO sessions(holds_content,project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,started_at,last_live_received_at)
      VALUES(1,?1,?1||?2,'m','t',?3,?3,'codex',?3,?3)`, id, i, at + i * MINUTE);
    insertFixtureEvents(f.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
      SELECT ?1,?1||?2||value,?1||?2,value,'prompt','cli','{}','h',?3,?3 FROM json_each(json_array('t','t_a','t_b','t_hidden'))`, [id, i, at + i * MINUTE]);
    run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,session_id,created_at) VALUES(?1,?1||?2,'a1','type-'||?1,'active','x',?1||'0',?3)", id, i, at);
    run(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content_hash,status,title,content,created_at,updated_at,token_id,received_at)
      VALUES(?1,?1||?2,?1||'0','e'||?1||?2,'m','h','active','t','x',?3,?3,'t',1)`, id, i, at);
    for (const status of ['completed', 'failed', 'queued']) {
      run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,origin,harness,queued_at,cost_usd)
        VALUES(?1,?1||?2||?3,'a1',CASE WHEN ?1='a' AND ?2='queued' THEN 'title-summary' ELSE 'extract-curate' END,'queued','automatic','codex',?4,0.1)`, id, status, i, at - i);
      if (status !== 'queued') finishedRun(f, id, `${id}${status}${i}`, status, id, at);
    }
  }
  run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,harness,queued_at,started_at,leased_runner_id,leased_runner_credential_id,lease_expires_at)
    VALUES(?1,?1||'live','a1','canopy-map','running','codex',?2,?2,'rn_'||?1,'rc_'||?1,?3)`, id, at, NOW + HOUR);
  run("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,owner_kind,runner_id) VALUES(?1,?1||'live','at'||?1,'c',?2,'runner','rn_'||?1)", id, at);
  run('INSERT INTO run_wait_hour(left_hour,entered_hour,project_id,taken,waits) VALUES(?2,?2,?1,1,?3)', id, at, n + 1);
}

function fixture(...projects: [id: string, n: number][]): Fixture {
  const f = sqliteEnv({});
  f.sqlite.run('PRAGMA foreign_keys=OFF');
  f.sqlite.run('DELETE FROM projects');
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a1','a1','built-in',1,1)");
  f.sqlite.run("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('m','mem_machine_1',1)");
  for (const id of ['t', 't_a', 't_b', 't_hidden']) seedCredential(f.sqlite, { id, machineId: 'm', memberId: 'mem_machine_1', expiresAt: NOW + DAY });
  for (const [id, n] of projects) project(f, id, n);
  return f;
}

/** Each aggregate over `admitted`, by name. */
const aggregates = (f: Fixture, admitted: AdmittedProjects): Record<string, () => Promise<unknown>> => {
  const { db, serverEnv: env } = f;
  const own = { all: false, memberId: 'mem_machine_1' } as const;
  /** The first page of two and the one after it. */
  const pages = async (read: (ask: { limit: number; cursor?: string }) => Promise<{ rows: readonly unknown[]; cursor: string | null }>) => {
    const first = await read({ limit: 2 });
    return [first.rows, (await read({ limit: 2, cursor: first.cursor! })).rows];
  };
  return {
    'spore total and types': () => sporeTotalAndFacets(db, admitted, admitted, {}),
    'spore total in days': () => sporeTotal(db, admitted, { fromDay: 0 }),
    'spore total of a session': () => sporeTotal(db, admitted, { sessionId: 'a0' }),
    'plan totals': () => planStatusTotals(db, admitted),
    work: () => readWork(db, admitted, NOW - 7 * DAY, NOW + 1, undefined, NOW),
    'Projects on Today': () => todayProjects(db, admitted, 0),
    'running now': () => todayRunning(db, admitted),
    'queue heads': () => todayQueued(db, admitted),
    'hours and waits': () => readRunHours(db, admitted, 'day', NOW),
    directory: () => listProjects(db, admitted, { includeArchived: true }),
    'capability coverage': () => capabilityCoverage(db, admitted, ['canopy', 'vault_evolution']),
    'Projects needing a repository': () => projectsNeedingRepository(db, { requests: [{ capability: 'canopy', scheduled: true }], projects: admitted, limit: 5 }),
    'setup\'s queue': () => readSetupProgress(env, { all: false, memberId: 'nobody' }, admitted, NOW).then(progress => progress.queuedWithoutRunner),
    'a member\'s capture': () => captureRecency(db, NOW, 'mem_machine_1', admitted, own),
    'an administrator\'s capture': () => captureRecency(db, NOW, 'mem_machine_1', admitted, { all: true }),
    machines: () => listMachines(db, NOW, own, admitted),
    'one machine': () => machineSummary(db, NOW, own, admitted, 'm'),
    'credential activity': () => pages(ask => credentialActivity(db, 't', admitted, ask)),
    'machine activity': () => pages(ask => machineActivity(db, 'm', own, admitted, ask)),
    marks: () => todayMarks(db, admitted),
  };
};

it('answers every aggregate the same beside one more Project outside the reader\'s admission', async () => {
  const alone = fixture(['a', 2], ['b', 1]);
  const beside = fixture(['a', 2], ['b', 1], ['hidden', 7]);
  const before = aggregates(alone, SEEN);
  const after = aggregates(beside, SEEN);
  const whole = aggregates(beside, { kind: 'unrestricted' });
  for (const name of Object.keys(before)) {
    const answer = await before[name]!();
    expect(await after[name]!(), name).toEqual(answer);
    // The extra Project does reach a read that covers it, so leaving it out is what kept the answer.
    if (!['setup\'s queue', 'spore total of a session'].includes(name)) expect(await whole[name]!(), `${name}, every Project`).not.toEqual(answer);
  }
  expect((await machineActivity(beside.db, 'm', { all: false, memberId: 'another' }, SEEN)).rows, 'a machine someone else holds').toEqual([]);
  expect((await todayQueued(beside.db, SEEN)).map(row => row.project_id), 'the queue, by task and then Project').toEqual(['b', 'a']);
});

it('moves a reader\'s mark for a change in an admitted Project, and none of theirs for the same change in another', async () => {
  const { db, sqlite } = fixture(['a', 1], ['hidden', 1]);
  // Each change with the mark it moves: an administrator's follows every Project's, but not the sessions learning passed over.
  const changes: [mark: string, sql: string, administrator?: string][] = [
    ['runs', "UPDATE agent_runs SET held_by='worker' WHERE project_id=?1 AND id=?1||'queued0'"],
    ['runs', "UPDATE agent_runs SET status='completed',completed_at=1 WHERE project_id=?1 AND id=?1||'live'"],
    ['runs', "DELETE FROM agent_runs WHERE project_id=?1 AND id=?1||'live'"],
    ['knowledge', "UPDATE plans SET title='changed' WHERE project_id=?1"],
    ['knowledge', 'DELETE FROM plans WHERE project_id=?1'],
    ['knowledge', "UPDATE spores SET content='y',revision=revision+1 WHERE project_id=?1"],
    ['knowledge', 'INSERT INTO spore_curation_changes(project_id,revision,dirty,pending_at) VALUES(?1,1,1,0) ON CONFLICT(project_id) DO UPDATE SET pending_at=0'],
    // A curation waiting since 0 is settled.
    ['knowledge', 'UPDATE spore_curation_changes SET pending_at=NULL WHERE project_id=?1'],
    ['sessions', 'UPDATE session_documents SET published_revision=COALESCE(published_revision,0)+1 WHERE project_id=?1'],
    ['sessions', 'INSERT INTO learning_project_counts(project_id,aged_out_sessions) VALUES(?1,1) ON CONFLICT(project_id) DO UPDATE SET aged_out_sessions=aged_out_sessions+1', ''],
  ];
  const both = () => Promise.all([todayMarks(db, SEEN), todayMarks(db, { kind: 'unrestricted' })]);
  for (const [mark, sql, administrator = mark] of changes) for (const id of ['hidden', 'a']) {
    const before = await both();
    sqlite.run(sql, [id]);
    const after = await both();
    const moved = after.map((marks, i) => Object.entries(marks).filter(([name, text]) => text !== before[i]![name as 'runs']).map(([name]) => name).join());
    expect({ sql, id, moved }).toEqual({ sql, id, moved: [id === 'a' ? mark : '', administrator] });
  }
});

it('tells a reader another scope for another role or another set of Projects, and the same one for the same set', async () => {
  const { db, serverEnv } = fixture(['a', 1], ['b', 1], ['hidden', 1]);
  const scope = async (projectIds: string[], role?: 'owner' | 'admin') => (await readWorkNow(serverEnv, { kind: 'named', projectIds: ['a'] }, { kind: 'named', projectIds }, NOW, false, null, role)).viewerScope;
  const told = await scope(['a', 'b']);
  expect(await scope(['b', 'a'])).toBe(told);
  expect(new Set([told, await scope(['a']), await scope(['a', 'hidden']), await scope(['a', 'b'], 'admin'), await scope(['a', 'b'], 'owner')]).size).toBe(5);
  const every = async () => (await todayMarks(db, { kind: 'unrestricted' })).projects;
  expect(await admittedProjectsText(db, { kind: 'unrestricted' })).toBe((await every())!);
  expect(await admittedProjectsText(db, SEEN)).toBe((await todayMarks(db, SEEN)).projects!);
});

it('finds queued work only in an admitted Project', async () => {
  const { db, serverEnv, sqlite } = fixture(['a', 0], ['hidden', 1]);
  sqlite.run("UPDATE runners SET state='removed',removed_at=1");
  const found = async (admitted: AdmittedProjects) =>
    [await queuedWorkExists(db, admitted), (await readSetupProgress(serverEnv, { all: false, memberId: 'nobody' }, admitted, NOW)).queuedWithoutRunner];
  expect([await found({ kind: 'named', projectIds: ['a'] }), await found({ kind: 'unrestricted' })]).toEqual([[false, false], [true, true]]);
});

it('says a runner is busy with a run outside the reader\'s admission and names nothing of it', async () => {
  const f = fixture(['a', 1], ['hidden', 1]);
  const { db, serverEnv, sqlite } = f;
  // The hidden Project's runner also ran two of `a`'s runs, a day before its newest.
  for (const [i, status] of ['completed', 'failed'].entries()) finishedRun(f, 'a', `old-${status}`, status, 'hidden', NOW - DAY + i);
  const fleet = await readWorkerFleet(db, SEEN, NOW, true);
  const rows = Object.fromEntries(fleet.map(row => [row.credentialId, row]));
  expect(rows.rn_a!.busy).toMatchObject({ runId: 'alive', projectId: 'a', task: 'canopy-map', leaseExpiresAt: NOW + HOUR });
  expect(rows.rn_hidden).toMatchObject({ busy: true, runnerDetails: { busy: true, display: 'Busy' } });
  expect((await readWorkNow(serverEnv, { kind: 'named', projectIds: ['a'] }, SEEN, NOW, true)).marks.fleet).toBe('rn_a:Busy:alive:|rn_hidden:Busy::');
  // Each runner's last attempted, completed and failed run, for the runners in use and then once both are removed.
  const heads = (runners: RunnerFleetRecord[]) => runners.map(r => [r.id, ...[r.lastAttempted, r.lastCompleted, r.lastFailed].map(head => head?.runId ?? null)]);
  const told = [['rn_a', 'alive', 'acompleted0', 'afailed0'], ['rn_hidden', 'old-failed', 'old-completed', 'old-failed']];
  expect(heads(fleet.map(row => row.runnerDetails!))).toEqual(told);
  sqlite.run("UPDATE runners SET state='removed',removed_at=1");
  expect(heads((await readRemovedRunners(db, SEEN, NOW, 5, null)).runners)).toEqual(told);
  // A run being retired is not found as the newest attempt of a runner whose own head lies elsewhere.
  sqlite.run("INSERT INTO run_retirements(project_id,run_id,marked_at) VALUES('a','old-failed',1)");
  expect((await readRemovedRunners(db, SEEN, NOW, 5, null)).runners.find(r => r.id === 'rn_hidden')!.lastAttempted?.runId).toBe('old-completed');
});
