import { afterEach, describe, expect, it } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { sqliteEnv } from './helpers/fixtures.js';
import { seedCredential } from './helpers/d1.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';
import { readSetupProgress } from '@myco-server-worker/db/identity/setup.js';
import type { AdmittedProjects } from '@myco-server-worker/read/scope.js';
import worker from '@myco-server-worker/index.js';
import { offeredHarness } from './helpers/offered-harness.js';

const NOW = 1_790_000_000_000;
const DAY = 86_400_000;
const fixtures: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.sqlite.close(); });
function rig(at = NOW, onSql?: (sql: string, sqlite: Database) => void) {
  const f = sqliteEnv({ onSql }); fixtures.push(f);
  const sql = (text: string, ...args: (string | number | null)[]) => f.sqlite.run(text, args);
  const read = (memberId?: string, admitted: AdmittedProjects = { kind: 'unrestricted' }) => readSetupProgress(f.serverEnv,
    memberId ? { all: false, memberId } : { all: true }, admitted, at);
  const claim = (machine = 'machine_1', member = 'mem_machine_1') => {
    sql('INSERT INTO machine_claims(machine_id,member_id,claimed_at,folders_asked) VALUES (?,?,?,1)', machine, member, at - DAY);
    seedCredential(f.sqlite, { id: `mt_${machine}`, machineId: machine, memberId: member, expiresAt: at + DAY });
  };
  const capture = (machine = 'machine_1', project = 'proj_1', live: number | null = at) => {
    sql(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,last_live_received_at,agent)
      VALUES (?,?,?,?,?,?,?,'claude-code')`, project, `session_${machine}_${project}`, machine, `mt_${machine}`, at, at, live);
  };
  const runner = () => {
    sql("INSERT INTO runners(id,name,created_at) VALUES ('rn_setup','Secret runner label',?)", at);
    sql(`INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root)
      VALUES ('rc_setup','rn_setup','secret-hash',1,?,?,'rc_setup')`, at, at + DAY);
    sql(`INSERT INTO runner_contacts(runner_id,machine_id,offers,last_seen_at,updated_at)
      VALUES ('rn_setup','secret-machine',?, ?, ?)`, JSON.stringify([offeredHarness('claude-code')]), at, at);
  };
  const output = (when = at, status = 'completed', dryRun = 0) => {
    sql("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('agent_setup','a','built-in',1,?)", at);
    sql(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,dry_run)
      VALUES ('proj_1','run_setup','agent_setup','extract-curate',?,?,?,?)`, status, when, when + 1, dryRun);
    sql(`INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,author,created_at)
      VALUES ('proj_1','sp_setup','agent_setup','gotcha','active','private output','run_setup',?)`, when);
  };
  return { f, sql, read, claim, capture, runner, output };
}

describe('observed setup progress', () => {
  for (const {} of CAPTURE_RULE_BUNDLES)
  for (const [] of [
    ['a session with no harness', 'UPDATE sessions SET agent = NULL'],
    ['a session whose agent is not a known harness', "UPDATE sessions SET agent = 'other-agent'"],
    ['imported history', "UPDATE sessions SET last_live_received_at = NULL"],
    ['a stopped machine', "UPDATE member_credentials SET revoked_at = 1"],
    ['an expired machine', `UPDATE member_credentials SET expires_at = ${NOW}`],
    ['a revoked member', "UPDATE members SET revoked_at = 1 WHERE id = 'mem_machine_1'"],
    ['a session before its current claim', `UPDATE machine_claims SET claimed_at = ${NOW + 1}`],
    ['an archived project', "UPDATE projects SET archived_at = 1 WHERE project_id = 'proj_1'"],
  ])
  it('restricts a member’s capture and machines to their own claims', async () => {
    const { read, claim, capture } = rig(); claim('machine_2', 'mem_machine_2'); capture('machine_2');
    expect(await read('mem_machine_1')).toMatchObject({ machines: { signedIn: 0 }, projects: 0, liveCapture: false });
    expect(await read('mem_machine_2')).toMatchObject({ machines: { signedIn: 1 }, projects: 1, liveCapture: true });
  });

  for (const [] of [
    ['revoked authority', "UPDATE runner_credentials SET revoked_at = 1"],
    ['expired authority', `UPDATE runner_credentials SET expires_at = ${NOW}`],
    ['a superseded credential epoch', "UPDATE runners SET credential_epoch = 2"],
    ['a stale contact', `UPDATE runner_contacts SET last_seen_at = ${NOW - DAY}`],
    ['a paused runner', "UPDATE runners SET state = 'paused'"],
    ['a removed runner', "UPDATE runners SET state = 'removed', removed_at = 1"],
    ['an unsigned agent', `UPDATE runner_contacts SET offers = '[{"id":"claude-code","authenticated":false}]'`],
    ['an unreadable offer', "UPDATE runner_contacts SET offers = NULL"],
    ['an unavailable runner', `INSERT INTO runner_observations(runner_id,availability,reason,observed_at) VALUES ('rn_setup','settling','waiting',${NOW})`],
  ])  for (const [,] of [['dry-run output', NOW - 1, 1], ['future output', NOW + DAY, 0]] as const)

  for (const [] of [['title-summary', 'myco_run_sessions'], ['canopy-map', 'myco_run_map']] as const) {
  }

  it('admits owner, admin and member sessions, refuses unlinked accounts, and redacts every role’s payload', async () => {
    const { f, sql, claim, capture, runner, output } = rig();
    sql("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = 1 WHERE id = 1");
    seedMemberRoleAccount(f.sqlite); claim(); capture(); runner(); output(NOW - 1);
    sql("UPDATE members SET github_id = '770003' WHERE id = 'mem_machine_3'");
    const get = async (sub?: string) => {
      const response = await worker.fetch(new Request('https://s/api/setup', { headers: {
        cookie: await ownerCookie(f.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4',
      } }), { ...f.env, ...OWNER_ENV });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const owner = await get(); expect(owner.status).toBe(200); expect(owner.body.viewerIsOwner).toBe(true);
    const admin = await get('770003'); expect(admin.status).toBe(200); expect(admin.body.viewerIsOwner).toBe(false);
    const member = await get(MEMBER_SUB); expect(member).toMatchObject({ status: 200, body: {
      complete: false, steps: [{ id: 'machine', done: false }, { id: 'project-capture', done: false }], repositoriesConnected: null,
    } });
    for (const result of [owner, admin, member]) {
      expect(Object.keys(result.body).sort()).toEqual(['scope','complete','steps','viewerIsOwner','repositoriesConnected','runnerInContact','queuedWithoutRunner'].sort());
      expect(JSON.stringify(result.body)).not.toMatch(/secret|token|hash|email|583231|private output|machine_1|runner label/i);
    }
    expect((await get('770004')).status).toBe(401);
    expect((await worker.fetch(new Request('https://s/api/setup', { headers: { 'cf-connecting-ip': '1.2.3.4' } }), { ...f.env, ...OWNER_ENV })).status).toBe(401);
  });

  it('records Get started complete once, the Deployment\'s for every administrator and each member\'s own, and answers from it after', async () => {
    const now = Date.now();
    let demote = false;
    // The administrator is demoted after the steps are read and before the completion commits.
    const { f, sql, claim, capture, runner, output } = rig(now, (text, db) => {
      if (demote && text.includes('setup_completed_at = COALESCE')) { demote = false; db.run("UPDATE members SET role = 'member' WHERE id = 'mem_machine_3'"); }
    });
    seedMemberRoleAccount(f.sqlite); sql("UPDATE members SET github_id = '770003' WHERE id = 'mem_machine_3'");
    const ask = async (sub?: string) => worker.fetch(new Request('https://s/api/setup', { headers: {
      cookie: await ownerCookie(f.db, now, sub), 'cf-connecting-ip': '1.2.3.4' } }), { ...f.env, ...OWNER_ENV });
    const get = async (sub?: string) => (await ask(sub)).json() as Promise<Record<string, unknown>>;
    const stored = () => f.sqlite.query(`SELECT (SELECT setup_completed_at FROM deployment_ownership) AS deployment,
      (SELECT json_group_object(id, setup_completed_at) FROM members WHERE setup_completed_at IS NOT NULL) AS members`).get() as { deployment: number | null; members: string };
    claim('machine_2', 'mem_machine_2'); capture('machine_2');
    // The member's own steps hold; the Deployment's do not yet.
    const member = await get(MEMBER_SUB);
    expect([member, (await get()).complete]).toEqual([{ scope: 'member', complete: true, completedAt: expect.any(Number) }, false]);
    runner(); output(now - 1);
    sql("INSERT INTO project_repositories(project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by) VALUES ('proj_1','r','https://github.com/o/r','main',1,1,?,'mem_machine_1')", now);
    expect((await get()).steps).toContainEqual({ id: 'storage-plan', done: false });
    sql("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('storage.plan','\"paid\"',?,'mem_machine_1')", now);
    demote = true;
    expect([(await ask('770003')).status, stored().deployment]).toEqual([409, null]);
    sql("UPDATE members SET role = 'admin' WHERE id = 'mem_machine_3'");
    const deployment = await get('770003');
    expect(deployment).toEqual({ scope: 'deployment', complete: true, completedAt: expect.any(Number) });
    // The facts stop holding: no machine, no runner, no connected repository. The stored completion stands for everyone.
    sql("DELETE FROM machine_claims"); sql("UPDATE runners SET state = 'paused'"); sql('DELETE FROM project_repositories');
    expect([await get(), await get('770003'), await get(MEMBER_SUB)]).toEqual([deployment, deployment, member]);
    expect(stored()).toEqual({ deployment: deployment.completedAt as number, members: JSON.stringify({ mem_machine_2: member.completedAt }) });
  });
});
