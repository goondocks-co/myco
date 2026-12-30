import { expect, it, setSystemTime } from 'bun:test';
import { PLACEMENT_CHANGED } from '@goondocks/myco-shared/vocabulary';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { FOREIGN_LINEAGE_REVOKER } from '@myco-server-worker/constants.js';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { heldBefore } from './helpers/member-token.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { placePeople } from './helpers/placement.js';

const ACCOUNTS = { mem_ada: '801', mem_bea: '802', mem_lin: '803' };
type Reader = keyof typeof ACCOUNTS;
interface Row { memberId: string; projectId: string }

/** Ada owns the server, Bea is another admin and Lin a member; Lin and Sam bound repositories; three others and a session name nobody. */
async function rig() {
  const { db, env, sqlite } = sqliteEnv();
  for (const id of ['mem_ada', 'mem_bea', 'mem_lin', 'mem_sam']) await ensureMember(db, id, 1, id === 'mem_ada' || id === 'mem_bea' ? 'admin' : 'member');
  for (const [id, sub] of Object.entries(ACCOUNTS)) sqlite.run('UPDATE members SET github_id=? WHERE id=?', [sub, id]);
  sqlite.run("UPDATE deployment_ownership SET member_id='mem_ada',revision=revision+1 WHERE id=1");
  sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('atlas','Atlas',1),('ledger','Ledger',1),('notes','Notes',1)");
  sqlite.run(`INSERT INTO project_remotes(remote,project_id,first_seen_at,bound_by) VALUES
    ('a','atlas',1,'mem_lin'),('b','ledger',1,'mem_lin'),('c','atlas',1,'mem_sam'),('x','notes',1,NULL),('y','notes',1,NULL),('z','notes',1,NULL)`);
  sqlite.run("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES ('atlas','s1','unknown',1,1)");
  await heldBefore(db, 'mt_bea', 'mem_bea', 'm_bea');
  const ask = async (as: Reader, path: string, method = 'GET', body?: object): Promise<Record<string, any>> => {
    const response = await worker.fetch(new Request(`https://s/api/${path}`, { method, body: body && JSON.stringify(body),
      headers: { cookie: await ownerCookie(db, Date.now(), ACCOUNTS[as]), origin: 'https://s', 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json' } }), { ...env, ...OWNER_ENV });
    return { status: response.status, ...await response.json() as Record<string, any> };
  };
  const every = async (path: string): Promise<any[]> => {
    const found: unknown[] = [];
    for (let cursor: string | null = ''; cursor !== null && found.length < 9;) {
      const page = await ask('mem_bea', `${path}limit=1${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      expect(page.rows.length).toBeLessThanOrEqual(1);
      found.push(...page.rows);
      cursor = page.cursor;
    }
    return found;
  };
  const item = async () => (await ask('mem_ada', 'signals')).items.filter((held: { kind: string }) => held.kind === 'people_placed');
  return { db, env, sqlite, ask, every, item };
}
const pairs = (rows: Row[]) => rows.map(row => `${row.memberId} ${row.projectId}`);

it('tells any admin who a placement put where and what it could not match, each record once, and a member none of it', async () => {
  const { db, sqlite, ask, every } = await rig();
  await placePeople(db, Date.now());
  expect(await ask('mem_bea', 'placement')).toMatchObject({ status: 200, phase: 'complete', generation: 1, people: 2, projects: 2, unresolved: 4,
    unresolvedBySource: { project_remotes: 3, sessions: 1 }, endedSignIns: 1, endedCodes: 0, dismissedAt: null, dismissedBy: null });

  const placed = await every('memberships?');
  expect(pairs(placed)).toEqual(['mem_lin atlas', 'mem_lin ledger', 'mem_sam atlas']);
  expect(placed[0]).toMatchObject({ projectName: 'Atlas', projectArchivedAt: null, memberRevokedAt: null, via: 'upgrade' });
  expect(pairs(await every('memberships?member=mem_lin&'))).toEqual(['mem_lin atlas', 'mem_lin ledger']);
  expect(pairs(await every('projects/atlas/members?'))).toEqual(['mem_lin atlas', 'mem_sam atlas']);
  expect(await every('placement/unresolved?source=project_remotes&')).toEqual(['x', 'y', 'z'].map(key => ({ key: [key], projectId: null, projectName: null })));
  expect(await every('placement/unresolved?source=sessions&')).toEqual([{ key: ['atlas', 's1'], projectId: 'atlas', projectName: 'Atlas' }]);

  const counted = async (as: Reader) => Object.fromEntries((await ask(as, 'members')).members.map((row: { id: string; projects?: number }) => [row.id, row.projects]));
  expect(await counted('mem_bea')).toMatchObject({ mem_ada: 0, mem_bea: 0, mem_lin: 2, mem_sam: 1 });
  await ask('mem_bea', 'projects/notes/members/mem_bea', 'PUT', {});
  expect((await counted('mem_ada')).mem_bea).toBe(1);
  expect(new Set(Object.values(await counted('mem_lin')))).toEqual(new Set([undefined]));
  expect((await ask('mem_ada', 'memberships?member=mem_bea')).rows).toMatchObject([{ projectId: 'notes', via: 'add', addedBy: 'mem_bea' }]);

  sqlite.run("UPDATE members SET revoked_at=5,revoked_by=? WHERE id='mem_sam'", [FOREIGN_LINEAGE_REVOKER]);
  sqlite.run("UPDATE projects SET archived_at=6 WHERE project_id='atlas'");
  expect((await ask('mem_ada', 'memberships?member=mem_sam')).rows).toMatchObject([{ projectId: 'atlas', memberRevokedAt: 5, projectArchivedAt: 6 }]);

  for (const path of ['placement', 'memberships', 'projects/atlas/members', 'projects/absent/members', 'placement/unresolved?source=project_remotes']) {
    expect(await ask('mem_lin', path)).toMatchObject({ status: 403, error: 'not_admin' });
  }
  for (const path of ['memberships?cursor=x', 'memberships?member=not%20an%20id', 'projects/atlas/members?cursor=x', 'placement/unresolved', 'placement/unresolved?source=project_remotes&cursor=x', 'placement/unresolved?source=project_remotes&cursor=0:["x"]',
    ...['["a"b"]', '[]', '[1]'].map(key => `placement/unresolved?source=project_remotes&cursor=1:${encodeURIComponent(key)}`)]) {
    expect(await ask('mem_bea', path)).toMatchObject({ status: 400, error: 'bad_request' });
  }
});

it('tells an admin of a placement until the first of them dismisses that one, and again after the next', async () => {
  const { db, sqlite, ask, every, item } = await rig();
  expect(await item()).toEqual([]);
  const alone = async () => (await ask('mem_ada', 'signals')).items.filter((held: { kind: string }) => held.kind === 'people_in_no_project');
  expect(await alone()).toEqual([expect.objectContaining({ kind: 'people_in_no_project', people: 2 })]);
  expect((await ask('mem_ada', 'projects/atlas/members/mem_lin', 'PUT', {})).status).toBe(200);
  expect(await alone()).toEqual([expect.objectContaining({ kind: 'people_in_no_project', people: 1 })]);
  // Taken out of their only project, a person is in none on purpose, and an administrator is not asked about them for a week.
  expect((await ask('mem_ada', 'projects/atlas/members/mem_lin', 'DELETE', { startRevision: 1 })).status).toBe(200);
  expect(await alone()).toEqual([expect.objectContaining({ kind: 'people_in_no_project', people: 1 })]);
  setSystemTime(Date.now() + 8 * 86_400_000);
  try { expect(await alone()).toEqual([expect.objectContaining({ kind: 'people_in_no_project', people: 2 })]); } finally { setSystemTime(); }
  // The end that left them in none decides: a Project removed or archived under them does not read as their own exit, whatever they left before.
  const join = async (project: string) => (await ask('mem_ada', `projects/${project}/members/mem_lin`, 'PUT', {})).membership.startRevision as number;
  const leave = async (project: string, startRevision: number) => expect((await ask('mem_lin', `projects/${project}/membership`, 'DELETE', { startRevision })).status).toBe(200);
  const archive = async (project: string) => expect((await ask('mem_ada', `projects/${project}/archive`, 'POST', {})).status).toBe(200);
  const remove = async (project: string) => expect((await ask('mem_ada', `projects/${project}`, 'DELETE')).status).toBe(200);
  const people = async () => (await alone())[0].people;
  sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('one','One',1),('two','Two',1),('three','Three',1)");
  const [one, two] = [await join('one'), await join('two')];
  await leave('one', one);
  await archive('two');
  await remove('two');
  expect({ two, people: await people() }).toEqual({ two, people: 2 });
  const three = await join('three');
  await archive('three');
  await leave('three', three);
  expect(await people()).toBe(2);
  await leave('one', await join('one'));
  expect(await people()).toBe(1);
  await archive('one');
  await remove('one');
  expect(await people()).toBe(1);
  sqlite.run("UPDATE project_membership_upgrade SET phase='pending' WHERE id=1");
  expect(await item()).toEqual([]);
  expect(await ask('mem_ada', 'placement/dismiss', 'POST', { generation: 0 })).toEqual({ status: 409, error: 'placement_changed', reason: PLACEMENT_CHANGED });
  expect(await ask('mem_ada', 'placement')).toMatchObject({ phase: 'pending', dismissedAt: null });
  await placePeople(db, Date.now());
  expect(await item()).toMatchObject([{ standing: 'noted', generation: 1, people: 2, projects: 2, unresolved: 4, endedSignIns: 1, endedCodes: 0 }]);

  expect(await ask('mem_lin', 'placement/dismiss', 'POST', { generation: 1 })).toMatchObject({ status: 403 });
  for (const generation of [undefined, '1']) expect(await ask('mem_bea', 'placement/dismiss', 'POST', { generation })).toMatchObject({ status: 400 });
  expect(await ask('mem_bea', 'placement/dismiss', 'POST', { generation: 2 })).toMatchObject({ status: 409 });
  expect(await item()).toHaveLength(1);
  const before = await every('memberships?');
  const dismissed = await ask('mem_bea', 'placement/dismiss', 'POST', { generation: 1 });
  expect(dismissed).toMatchObject({ status: 200, generation: 1, dismissedBy: 'mem_bea', dismissedAt: expect.any(Number) });
  expect(await ask('mem_ada', 'placement/dismiss', 'POST', { generation: 1 })).toEqual(dismissed);
  expect(await item()).toEqual([]);
  expect(await every('memberships?')).toEqual(before);

  await placePeople(db, Date.now());
  expect(await item()).toMatchObject([{ generation: 2, people: 0, projects: 0 }]);
  expect((await ask('mem_ada', 'placement/unresolved?source=project_remotes')).rows).toHaveLength(3);
  expect(await ask('mem_ada', 'placement/dismiss', 'POST', { generation: 1 })).toMatchObject({ status: 409, error: 'placement_changed' });
});
