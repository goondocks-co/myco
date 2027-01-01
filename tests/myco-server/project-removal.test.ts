/** An administrator removes an archived Project that holds nothing any more; one that holds something is refused with what it holds. */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { creationRefusal, projectIdNeverUsed } from '@myco-server-worker/db/storage/projects.js';
import { commit } from '@myco-server-worker/db/index.js';
import { addDecisionRecord } from '@myco-server-worker/db/decision/records.js';
import { dueReleaseChecks } from '@myco-server-worker/db/release/due.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { envelope, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { changingAt, storingCall } from './helpers/store-faults.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { enterProjects } from './helpers/projects.js';

const PROJECT = '/api/projects/proj_1';
const REMOTE = 'github.com/acme/widgets';
const NOTHING = { sessions: 0, deletions: 0, spores: 0, runs: 0, retiredSpores: 0 };

async function rig() {
  const e = sqliteEnv();
  const env = { ...e.env, ...OWNER_ENV };
  await enterProjects(e.db, 'mem_machine_1', 'proj_1');
  const { token } = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
  const answer = async (res: Response) => ({ status: res.status, body: await res.json() as Record<string, any> });
  const ask = async (method: string, path: string, body?: unknown) => answer(await worker.fetch(new Request(`https://s${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { cookie: await ownerCookie(e.db, Date.now()), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
  }), env));
  const member = async (path: string, body: object, project: string) => (await answer(await worker.fetch(memberPost(token, body, path, { [PROJECT_HEADER]: project }), env))).body;
  const capture = (project = 'proj_1', eventId = uuid(1)) => member('/events', envelope({ eventId, sessionId: 's1', kind: 'prompt', payload: { promptId: uuid(9), text: 'hello', origin: 'user' } }), project);
  const spore = (id: string, status: string) => e.sqlite.run(`INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at)
    VALUES('proj_1',?,(SELECT id FROM agents LIMIT 1),'gotcha',?,'words',1)`, [id, status]);
  e.sqlite.run('INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES(?,?,1)', [REMOTE, 'proj_1']);
  const use = (store: typeof e.env.MYCO_DB) => { env.MYCO_DB = store; };
  return { ...e, use, ask, member, capture, spore, archive: () => ask('POST', `${PROJECT}/archive`) };
}
type Rig = Awaited<ReturnType<typeof rig>>;

describe('removing a Project', () => {
  it('takes an empty archived one out of every list and every reach, for good', async () => {
    const r = await rig();
    await r.archive();
    r.spore('old', 'obsolete');
    expect(JSON.stringify((await r.ask('GET', '/api/memberships')).body)).toContain('proj_1');
    expect(await r.ask('GET', `${PROJECT}/removal`)).toEqual({ status: 200, body: { ...NOTHING, retiredSpores: 1 } });
    expect(await r.ask('DELETE', PROJECT)).toEqual({ status: 200, body: { removed: true } });

    const { body } = await r.ask('GET', '/api/projects?include=archived');
    expect(body.projects.map((p: { projectId: string }) => p.projectId)).toEqual(['proj_2']);
    const reached = await Promise.all([['GET', `${PROJECT}/activity`], ['GET', `${PROJECT}/spores/old`], ['GET', `${PROJECT}/removal`], ['POST', `${PROJECT}/unarchive`],
      ['PATCH', PROJECT], ['DELETE', PROJECT]].map(([method, path]) => r.ask(method!, path!, method === 'PATCH' ? { name: 'Back' } : undefined)));
    expect(reached.map(({ status }) => status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect(JSON.stringify((await r.ask('GET', '/api/memberships')).body)).not.toContain('proj_1');
    expect(await r.capture()).toMatchObject({ persisted: false, code: 'no_project' });
  });

  it('frees its repository for another Project and never its id', async () => {
    const r = await rig();
    await r.archive();
    await r.ask('DELETE', PROJECT);
    const met = await r.member('/members/projects/resolve', { rootKey: 'a'.repeat(64), label: 'widgets', remote: `https://${REMOTE}` }, 'proj_2');
    expect(met.projectId).toBeString();
    expect(['proj_1', 'proj_2']).not.toContain(met.projectId);
    const refused = await commit(r.db, projectIdNeverUsed('proj_1')).then(() => null, creationRefusal);
    expect(refused).toBe('used');
  });

  it('ends whatever anybody else still holds in it', async () => {
    const r = await rig();
    const root = 'a'.repeat(64);
    await enterProjects(r.db, 'mem_machine_2', 'proj_1', 'proj_2');
    r.sqlite.run("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('machine_1','mem_machine_1',1)");
    r.sqlite.run("INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES('machine_1','capture.connect_roots',?,1,'mem_machine_1')", [JSON.stringify({ [root]: 'proj_1', ['b'.repeat(64)]: 'proj_2' })]);
    const bound = await issueMemberToken(r.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    r.sqlite.run("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='e' WHERE id=?", [bound.tokenId]);
    await r.ask('POST', `${PROJECT}/grants`, { label: 'reviewer' });
    r.sqlite.run(`INSERT INTO decision_records(id,project_id,decided_at,decision_use,provider,model,question,items,acted) VALUES('d1','proj_1',1,'search_order','jev','m','typed by a person','[]',1)`);
    r.sqlite.run(`INSERT INTO canopy_maps(project_id,revision,artifact,input_hash,repository_url,repository_branch,repository_commit,source_run_id,generated_at)
      VALUES('proj_1','r','map','h','https://${REMOTE}','main','c','run',1)`);
    r.sqlite.run("INSERT INTO release_check_due(project_id,next_at,revision) VALUES('proj_1',0,'r')");
    r.sqlite.run("INSERT INTO project_capabilities(project_id,capability,enabled,updated_at,updated_by) VALUES('proj_1','spore_curation',1,1,'mem_machine_1')");
    await r.archive();
    expect((await r.ask('DELETE', PROJECT)).status).toBe(200);

    expect(r.sqlite.query('SELECT member_id,project_id FROM project_memberships').all()).toEqual([{ member_id: 'mem_machine_2', project_id: 'proj_2' }]);
    expect(r.sqlite.query('SELECT revoked_at IS NOT NULL AS ended FROM external_grants').all()).toEqual([{ ended: 1 }]);
    expect(r.sqlite.query('SELECT binding_ended_at IS NOT NULL AS ended FROM member_credentials WHERE id=?').get(bound.tokenId)).toEqual({ ended: 1 });
    expect(r.sqlite.query('SELECT 1 FROM canopy_maps').all()).toEqual([]);
    expect(r.sqlite.query("SELECT 1 FROM project_capabilities WHERE project_id='proj_1'").all()).toEqual([]);
    expect(await dueReleaseChecks(r.db, { countedBefore: 1, now: 1, limit: 1 })).toEqual([]);
    // One still being decided when the Project went is not kept either.
    await commit(r.db, addDecisionRecord({ projectId: 'proj_1' } as Parameters<typeof addDecisionRecord>[0], { id: 'd2', use: 'search_order', provider: 'jev', model: 'm', question: 'late', subject: null, items: [], acted: false }, 2));
    expect(r.sqlite.query('SELECT 1 FROM decision_records').all()).toEqual([]);
    // A machine that was told to connect the folder to the removed Project finds the next one by its address.
    const met = await r.member('/members/projects/resolve', { rootKey: root, label: 'widgets', remote: `https://${REMOTE}` }, 'proj_2');
    expect(met.projectId).toBeString();
    expect(met.projectId).not.toBe('proj_1');
    // Each person's place in their other Projects still changes as before.
    await enterProjects(r.db, 'mem_machine_2', met.projectId);
  });

  const running = (status: string) => (r: Rig) => r.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at) VALUES('proj_1','run',(SELECT id FROM agents LIMIT 1),'extract-curate',?,1)`, [status]);
  const holds: Record<string, [(r: Rig) => unknown, Partial<typeof NOTHING>]> = {
    'a session': [r => r.capture(), { sessions: 1 }],
    'a session still being deleted': [async r => { await r.capture(); await r.ask('POST', `${PROJECT}/sessions/s1/tombstone`, {}); }, { deletions: 1 }],
    'a spore in use': [r => r.spore('kept', 'active'), { spores: 1 }],
    'a run still going': [running('running'), { runs: 1 }],
    'a run nobody has taken': [running('queued'), { runs: 1 }],
  };
  for (const [what, [put, held]] of Object.entries(holds)) {
    it(`refuses one that holds ${what}, says so, and changes nothing`, async () => {
      const r = await rig();
      await put(r);
      await r.archive();
      expect(await r.ask('DELETE', PROJECT)).toMatchObject({ status: 409, body: { error: 'not_empty', holds: { ...NOTHING, ...held } } });
      expect(r.sqlite.query("SELECT removed_at,name FROM projects WHERE project_id='proj_1'").get()).toMatchObject({ removed_at: null });
      expect(r.sqlite.query('SELECT project_id FROM project_remotes WHERE remote=?').get(REMOTE)).toEqual({ project_id: 'proj_1' });
    });
  }

  it('refuses one that is not archived, empty or not', async () => {
    const r = await rig();
    expect(await r.ask('DELETE', PROJECT)).toMatchObject({ status: 409, body: { error: 'not_archived' } });
    expect((await r.capture()).persisted).toBe(true);
  });

  it('refuses a write admitted before the removal and stored after it', async () => {
    const ready = async () => { const r = await rig(); r.spore('old', 'obsolete'); await r.archive(); return r; };
    const restore = (r: Rig) => r.ask('POST', `${PROJECT}/spores/old/restore`, { revision: 0 });
    const status = (r: Rig) => r.sqlite.query("SELECT status FROM spores WHERE id='old'").get();
    const observed = await ready();
    const at = await storingCall(observed.env.MYCO_DB, async (store) => { observed.use(store); expect((await restore(observed)).status).toBe(200); }, () => status(observed));
    const r = await ready();
    const landing = changingAt(r.env.MYCO_DB, at, () => r.sqlite.run("UPDATE projects SET removed_at=2 WHERE project_id='proj_1'"));
    r.use(landing.store);
    expect((await restore(r)).status).not.toBe(200);
    expect(landing.landed()).toBe(true);
    expect(status(r)).toEqual({ status: 'obsolete' });
  });

  it('is not held up by a session that never held anything', async () => {
    const r = await rig();
    await r.member('/events', envelope({ eventId: uuid(1), sessionId: 'opened', kind: 'session.start', payload: { agent: 'claude-code', startedAt: Date.now() } }), 'proj_1');
    await r.archive();
    expect((await r.ask('DELETE', PROJECT)).status).toBe(200);
  });
});
