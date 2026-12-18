/**
 * Every paged list reads the Projects its reader is admitted to and nothing else: a page costs D1 the same however much
 * history an archived Project holds, and a page of named Projects the same however much another Project holds, for its
 * first page, a page narrowed to a rare value and one narrowed to none. A read across every Project still bounds each
 * Project's own seek, so history older than its page adds nothing either.
 */
import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { AdmittedProjects } from '@myco-server-worker/read/scope.js';
import { readSessionPage } from '@myco-server-worker/db/sessions/browse.js';
import { readSporePage } from '@myco-server-worker/db/spores/browse.js';
import { readPlanPage } from '@myco-server-worker/db/plans/browse.js';
import { workTimeline } from '@myco-server-worker/db/runs/history.js';
import { todayProjects, todayRunning } from '@myco-server-worker/db/runs/now.js';
import { endedRuns } from '@myco-server-worker/db/runs/hour-reads.js';
import { runnerAttempts } from '@myco-server-worker/db/runners/recent-runs.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const T = 1_800_000_000_000;
const DAY = 86_400_000;
const L = 5;
const EVERY: AdmittedProjects = { kind: 'unrestricted' };
const NAMED: AdmittedProjects = { kind: 'named', projectIds: ['a'] };

/** Rows [from, to) of each list in `project`, `step` ms apart from `at`, carrying the rare values the narrowed pages ask for. */
async function history(db: RelationalStore, project: string, prefix: string, from: number, to: number, at: number, step: number) {
  const each = (sql: string) => eachUnit(db, from, to, sql, project, at, step, prefix);
  await each(`INSERT INTO sessions(holds_content,project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,branch,started_at)
    SELECT 1,?3,?6||i,'m','t',?4+i*?5,?4+i*?5,'rare','rare',?4+i*?5 FROM n`);
  await each(`INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) SELECT ?3,?6||i,'a','rare','active','x',?4+i*?5 FROM n`);
  await each(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content_hash,status,title,content,created_at,updated_at,token_id,received_at)
    SELECT ?3,?6||i,'s','e'||?6||i,'m','h','abandoned','t','- [ ] a',?4+i*?5,?4+i*?5,'t',1 FROM n`);
  await each(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,harness,error_code,queued_at,started_at,completed_at,leased_runner_id,leased_runner_credential_id)
    SELECT ?3,?6||i,'a','title-summary','failed','codex','rare',?4+i*?5-2,?4+i*?5-1,?4+i*?5,'rn_0','rc_0' FROM n`);
  await each(`INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,owner_kind,runner_id) SELECT ?3,?6||i,?6||i,'c',?4+i*?5-1,'runner','rn_0' FROM n`);
}

async function setup(db: RelationalStore) {
  for (const p of ['a', 'b', 'h', 'o']) await db.prepare('INSERT INTO projects(project_id,name,created_at,archived_at) VALUES(?1,?1,1,?2)').bind(p, p === 'h' ? T - DAY : null).run();
  await db.prepare("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','a','built-in',1,1)").run();
  await db.prepare("INSERT INTO runners(id,name,created_at) VALUES('rn_0','r',1)").run();
  await db.prepare("INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES('rc_0','rn_0','h',1,1,?1,'rc_0')").bind(T + DAY).run();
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
    ['finished runs of a rare cause on one runner', db => finished(db, { errorCode: 'rare', runnerId: 'rn_0' }), false],
    ['finished runs of no cause held', db => finished(db, { errorCode: 'none' }), true],
    ['running now', db => todayRunning(db, admitted).then(r => r.rows), false],
    ['Project directory', db => todayProjects(db, admitted).then(r => r.read), false],
  ];
  // A branch or an agent narrows inside each Project's range, and a runner's runs keep archived Projects: named only.
  if (admitted.kind === 'named') reads.push(['sessions of a rare branch', db => sessions(db, { branch: 'rare' }), false],
    ['sessions of no agent held', db => sessions(db, { agent: 'none' }), true], ['a runner\'s runs', db => runnerAttempts(db, admitted, 'rn_0', L + 1), false]);
  return reads.map(([name, read, empty]) => ({ name: `${label}: ${name}`, run: async (db: RelationalStore) => expect((await read(db)).length === 0).toBe(empty) }));
}

it('every list\'s page costs D1 the same as Projects outside its reader\'s admission fill with history', async () => {
  expectTwoScale(await d1TwoScale({
    sizes: [200, 2_000], setup, grow,
    cases: [...pages(EVERY, 'every Project'), ...pages(NAMED, 'one named Project')],
  }));
}, 240_000);
