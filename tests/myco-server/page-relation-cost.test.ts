/**
 * Every paged list, count and summary reads the Projects its reader is admitted to and nothing else: it costs D1 the same
 * however much history an archived Project holds, and for a member the same however much a Project they are not in holds. A
 * page is measured whole, narrowed to a rare value and narrowed to none. A page across every Project still bounds each
 * Project's own seek, so history older than it adds nothing either; a summary does read the days it covers.
 */
import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { AdmittedProjects } from '@myco-server-worker/read/scope.js';
import { readSessionPage } from '@myco-server-worker/db/sessions/browse.js';
import { readSporePage } from '@myco-server-worker/db/spores/browse.js';
import { readPlanPage } from '@myco-server-worker/db/plans/browse.js';
import { workTimeline } from '@myco-server-worker/db/runs/history.js';
import { todayProjects, todayQueued, todayRunning } from '@myco-server-worker/db/runs/now.js';
import { endedRuns } from '@myco-server-worker/db/runs/hour-reads.js';
import { runnerAttempts } from '@myco-server-worker/db/runners/recent-runs.js';
import { readWorkerFleet } from '@myco-server-worker/core/worker-contacts.js';
import { planStatusTotals } from '@myco-server-worker/db/plans/counts.js';
import { listAgents } from '@myco-server-worker/db/runs/state.js';
import { sporeTotalAndFacets } from '@myco-server-worker/db/spores/counts.js';
import { sessions_listProjects as listProjects } from '@myco-server-worker/read/catalog/sessions.js';
import { readRunHours } from '@myco-server-worker/read/run-hours.js';
import { readWork } from '@myco-server-worker/read/work.js';
import { listMachines } from '@myco-server-worker/read/machines.js';
import { todayMarks } from '@myco-server-worker/db/meta/marks.js';
import { enterProjects } from './helpers/projects.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const T = 1_800_000_000_000;
const HOUR = 3_600_000, DAY = 24 * HOUR;
const L = 5;
const EVERY: AdmittedProjects = { kind: 'unrestricted' };
const MEMBER: AdmittedProjects = { kind: 'mine', memberId: 'mem_reader' };

/** Rows [from, to) of each list in `project`, `step` ms apart from `at`, carrying the rare values the narrowed pages ask for. */
async function history(db: RelationalStore, project: string, prefix: string, from: number, to: number, at: number, step: number) {
  const each = (sql: string) => eachUnit(db, from, to, sql, project, at, step, prefix);
  await each(`INSERT INTO sessions(holds_content,project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,branch,started_at,last_live_received_at)
    SELECT 1,?3,?6||i,'m','t',?4+i*?5,?4+i*?5,'rare','rare',?4+i*?5,?4+i*?5 FROM n`);
  await each(`INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) SELECT ?3,?6||i,'a','rare','active','x',?4+i*?5 FROM n`);
  await each(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content_hash,status,title,content,created_at,updated_at,token_id,received_at)
    SELECT ?3,?6||i,'s','e'||?6||i,'m','h','abandoned','t','- [ ] a',?4+i*?5,?4+i*?5,'t',1 FROM n`);
  await each(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,harness,error_code,queued_at,started_at,completed_at,leased_runner_id,leased_runner_credential_id,dispatched_by)
    SELECT ?3,?6||i,'a','title-summary','failed','codex','rare',?4+i*?5-2,?4+i*?5-1,?4+i*?5,'rn_0','rc_0','mt_0' FROM n`);
  await each(`INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,owner_kind,runner_id) SELECT ?3,?6||i,'mt_0','c',?4+i*?5-1,'runner','rn_0' FROM n`);
}

async function setup(db: RelationalStore) {
  for (const p of ['a', 'b', 'h', 'o']) await db.prepare('INSERT INTO projects(project_id,name,created_at,archived_at) VALUES(?1,?1,1,?2)').bind(p, p === 'h' ? T - DAY : null).run();
  await db.prepare("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','a','built-in',1,1),('im','im','imported',1,1)").run();
  await db.prepare("INSERT INTO runners(id,name,created_at) VALUES('rn_0','r',1)").run();
  await db.prepare("INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES('rc_0','rn_0','h',1,1,?1,'rc_0')").bind(T + DAY).run();
  await db.prepare("INSERT INTO members(id,label,created_at) VALUES('mem_machine_1','m',1)").run();
  await db.prepare("INSERT INTO members(id,label,created_at) VALUES('mem_reader','r',1)").run();
  await enterProjects(db, 'mem_reader', 'a');
  await db.prepare("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('m','mem_machine_1',1)").run();
  await db.prepare("INSERT INTO member_credentials(purpose,id,member_id,machine_id,token_hash,issued_at,expires_at,lineage_root,lineage_started_at) VALUES('person','mt_0','mem_machine_1','m','h',1,1,'mt_0',1)").run();
  await db.prepare("INSERT INTO agent_runs(project_id,id,agent_id,task,status,completed_at) VALUES('h','hidden_map','a','canopy-map','failed',?1)").bind(T).run();
  // Each visible Project holds more than a page, every row carrying the rare values, newest at T.
  for (const p of ['a', 'b', 'o']) await history(db, p, 'own', 0, 12, T - 12 * 60_000, 60_000);
  await db.prepare(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,harness,queued_at,started_at,leased_runner_id,leased_runner_credential_id)
    VALUES('a','live','a','canopy-map','running','codex',?1,?1,'rn_0','rc_0')`).bind(T - 60_000).run();
}

/** The archived Project's history is newer than every visible row; the unnamed Project's is older than its first page. */
async function grow(db: RelationalStore, from: number, to: number) {
  await history(db, 'h', 'hidden', from, to, T + 1_000, 1);
  await history(db, 'o', 'older', from, to, T - DAY, -1);
}

type Read = (db: RelationalStore) => Promise<unknown[]>;

/** Each list's first page for `admitted`: whole, narrowed to a value every row holds, and narrowed to one no row holds. */
function pages(admitted: AdmittedProjects, label: string) {
  const week = { since: T - 7 * DAY, until: T + DAY, limit: L };
  const sessions = (db: RelationalStore, filters: object) => readSessionPage(db, { scope: admitted, filters: { fidelity: 'any', ...filters }, active: false, after: null, limit: L })
    .then(r => r.received);
  const spores = (db: RelationalStore, observationType?: string) => readSporePage(db, { scope: admitted, filters: observationType === undefined ? {} : { observationType }, after: null, limit: L });
  const finished = (db: RelationalStore, filters: object) => endedRuns(db, admitted, { ...week, filters }).then(r => r.rows);
  const reads: [string, Read, boolean][] = [
    ['sessions', db => sessions(db, {}), false],
    ['spores', db => spores(db), false],
    ['spores of a rare type', db => spores(db, 'rare'), false],
    ['spores of no type held', db => spores(db, 'none'), true],
    ['plans', db => readPlanPage(db, { scope: admitted, after: null, limit: L }), false],
    ['plans of a rare status', db => readPlanPage(db, { scope: admitted, status: 'abandoned', after: null, limit: L }), false],
    ['work timeline', db => workTimeline(db, admitted, week.since, week.until, undefined, true).then(r => r.rows), false],
    ['finished runs', db => finished(db, {}), false],
    ['finished runs of a rare cause on one runner', db => finished(db, { errorCodes: ['rare'], runnerId: 'rn_0' }), false],
    ['finished runs on a busy runner with an absent task', db => finished(db, { runnerId: 'rn_0', task: 'canopy-map' }), true],
    ['finished runs of no cause held', db => finished(db, { errorCodes: ['none'] }), true],
  ];
  // A branch or an agent narrows inside each Project's range, and a runner's runs keep archived Projects: named only.
  if (admitted.kind === 'mine') reads.push(['sessions of a rare branch', db => sessions(db, { branch: 'rare' }), false],
    ['sessions of no agent held', db => sessions(db, { agent: 'none' }), true], ['a runner\'s runs', db => runnerAttempts(db, admitted, 'rn_0', L + 1), false]);
  return reads.map(([name, read, empty]) => ({ name: `${label}: ${name}`, run: async (db: RelationalStore) => expect((await read(db)).length === 0).toBe(empty) }));
}

/** The archived Project alone fills: with history in every day and hour the summaries cover, a queue of each unit's own, waited hours and access keys. */
async function growOutside(db: RelationalStore, from: number, to: number) {
  await history(db, 'h', 'hidden', from, to, T - 6 * DAY, 120_000);
  // It also holds the machine's newest capture, so a reader who may not see it seeks their own Projects' newest.
  if (from === 0) await history(db, 'h', 'newest', 0, 1, T + 60_000, 0);
  // The runner's last completed and last failed run are the archived Project's too.
  if (from === 0) await db.prepare('UPDATE runner_head SET last_completed=last_attempted,last_failed=last_attempted').run();
  await eachUnit(db, from, to, `INSERT INTO agent_runs(project_id,id,agent_id,task,status,origin,queued_at) SELECT 'h','waits'||i,'a','task-'||i,'queued','automatic',?3-i FROM n`, T);
  await eachUnit(db, from, to, "INSERT INTO run_wait_hour(left_hour,entered_hour,project_id,taken,waits) SELECT ?3-(i%150)*?4,?3-(i%150+i/150+1)*?4,'h',1,1 FROM n", T - T % HOUR, HOUR);
  await eachUnit(db, from, to, "INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) SELECT 'h','im'||i,'im','gotcha','active','x',1 FROM n");
  await eachUnit(db, from, to, "INSERT INTO agents(id,name,source,enabled,created_at) SELECT 'eg_'||i,'key','grant',1,1 FROM n");
  await eachUnit(db, from, to, "INSERT INTO external_grants(id,project_id,label,key_hash,created_by,created_at) SELECT 'eg_'||i,'h','key','eg_'||i,'mem',1 FROM n");
}

/** Each count and summary over `admitted`. */
function summaries(admitted: AdmittedProjects, label: string) {
  const reads: [string, (db: RelationalStore) => Promise<unknown>][] = [
    ['spore total and facets', db => sporeTotalAndFacets(db, admitted, admitted, {})],
    ['spores by day', db => sporeTotalAndFacets(db, admitted, admitted, { fromDay: 1 })],
    ['plan totals', db => planStatusTotals(db, admitted)],
    ['work of a week', db => readWork(db, admitted, T - 7 * DAY, T + 1, undefined, T)],
    ['Projects on Today', db => todayProjects(db, admitted)],
    ['running total', db => todayRunning(db, admitted)],
    ['queue heads', db => todayQueued(db, admitted)],
    ['a week of hours and waits', db => readRunHours(db, admitted, 'week', T)],
    ['Project directory', db => listProjects(db, admitted)],
    ['fleet', db => readWorkerFleet(db, admitted, T)],
    // The runner's newest runs are the archived Project's, so a reader of one Project seeks the newest of theirs.
    ['fleet with its last runs', async db => expect((await readWorkerFleet(db, admitted, T, false, true))[0]!.runnerDetails!.lastFailed!.projectId).toBe(admitted.kind === 'mine' ? 'a' : 'h')],
    ['machines and their capture', async db => expect((await listMachines(db, T, { all: false, memberId: 'mem_machine_1' }, admitted)).machines[0]!.capture.map(row => row.projectId)).toEqual([admitted.kind === 'mine' ? 'a' : 'h'])],
    ['marks', db => todayMarks(db, admitted)],
  ];
  // Every Project's agents include the archived one's access keys, so its list grows with them.
  if (admitted.kind === 'mine') reads.push(['agents', db => listAgents(db, admitted)]);
  return reads.map(([name, run]) => ({ name: `${label}: ${name}`, run }));
}

it('every count and summary costs D1 the same as a Project outside its reader\'s admission fills with history', async () => {
  expectTwoScale(await d1TwoScale({
    sizes: [200, 2_000], setup, grow: growOutside,
    cases: [...summaries(EVERY, 'every Project'), ...summaries(MEMBER, 'a member of one Project')],
  }));
}, 240_000);

it('every list\'s page costs D1 the same as Projects outside its reader\'s admission fill with history', async () => {
  expectTwoScale(await d1TwoScale({
    sizes: [200, 2_000], setup, grow,
    cases: [...pages(EVERY, 'every Project'), ...pages(MEMBER, 'a member of one Project')],
  }));
}, 240_000);
