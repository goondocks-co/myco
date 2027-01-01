/**
 * Repositories a member's machine joins by itself, or cannot (#1547): `POST /members/projects/resolve` and
 * `POST /members/uncaptured` from the machine, `GET /api/uncaptured` and its connect from the dashboard.
 *
 * A repository joins the project its remote names, or one created for it while the Deployment lets machines create
 * projects; racing resolves create one project; and a member reads and connects only their own machines' repositories.
 *
 * Those that lie in one folder are asked about by it: how they are sorted into folders, the one choice that ends the
 * question for a folder, and who may read a folder's name.
 */
import { MAX_PROJECTS } from '@myco-server-worker/constants.js';
import { enterProjects } from './helpers/projects.js';
import { describe, expect, it } from 'bun:test';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { pruneUncaptured, UNCAPTURED_RETENTION_MS } from '@myco-server-worker/db/sessions/uncaptured-reports.js';
import { connectMachineRoot, disconnectMachineRoot } from '@myco-server-worker/core/machine-settings.js';
import { memberHeaders, memberPost, sqliteEnv } from './helpers/fixtures.js';
import { runnerCredential } from './helpers/worker-principal.js';
import { LINKED_SUB, MEMBER_PRINCIPAL, MEMBER_SUB, OWNER_ENV, PRINCIPAL, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

const KEY_A = 'a'.repeat(16);
const KEY_B = 'b'.repeat(16);

async function rig() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  seedMemberRoleAccount(fixture.sqlite);
  const now = Date.now();
  for (const [machine, member] of [['machine_1', PRINCIPAL.id], ['machine_2', MEMBER_PRINCIPAL.id]]) {
    fixture.sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at, label, folders_asked) VALUES (?, ?, ?, ?, 1)`, [machine, member, now, `${machine}-laptop`]);
  }
  const admin = (await issueMemberToken(fixture.db, { memberId: PRINCIPAL.id, machineId: 'machine_1' }, now)).token;
  const member = (await issueMemberToken(fixture.db, { memberId: MEMBER_PRINCIPAL.id, machineId: 'machine_2' }, now)).token;
  const machine = async (token: string, path: string, body: unknown) => (await worker.fetch(memberPost(token, body, path), env)).json() as Promise<Record<string, any>>;
  const dashboard = async (method: string, path: string, sub: string | undefined, body?: unknown) => {
    const res = await worker.fetch(new Request(`https://s${path}`, {
      method,
      headers: { cookie: await ownerCookie(fixture.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const projectsNamed = (name: string) => fixture.sqlite.query(`SELECT project_id FROM projects WHERE name = ?`).all(name) as Array<{ project_id: string }>;
  /** A Project the administrator's repository started, which the member is in. */
  const holder = async () => enterProjects(fixture.db, MEMBER_PRINCIPAL.id, (await machine(admin, '/members/projects/resolve', { rootKey: 'c'.repeat(16), label: 'holder', remote: 'https://github.com/acme/holder' })).projectId);
  return { fixture, admin, member, machine, dashboard, projectsNamed, holder };
}

describe('a machine resolving a repository', () => {
  it('creates one project between resolves of a new repository racing each other', async () => {
    const r = await rig();
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      r.machine(i % 2 === 0 ? r.member : r.admin, '/members/projects/resolve', { rootKey: KEY_A, label: 'racer', remote: 'https://github.com/acme/racer' })));
    expect(new Set(answers.map((a) => a.projectId)).size).toBe(1);
    expect(answers.filter((a) => a.created === true)).toHaveLength(1);
    expect(r.projectsNamed('racer')).toHaveLength(1);
  });

  it('creates nothing while the Deployment keeps project creation with admins, and records the repository for "Needs you"', async () => {
    const r = await rig();
    r.fixture.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('capture.auto_create_projects', 'false', 1, 'mem_machine_1')`);
    const answer = await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'widget', remote: 'https://github.com/acme/widget.git' });
    expect(answer).toMatchObject({ persisted: false, code: 'auto_create_off' });
    expect(r.projectsNamed('widget')).toEqual([]);
    expect(r.fixture.sqlite.query(`SELECT machine_id, root_key, member_id, label, reason, misses FROM uncaptured_roots`).all())
      .toEqual([{ machine_id: 'machine_2', root_key: KEY_A, member_id: MEMBER_PRINCIPAL.id, label: 'widget', reason: 'auto_create_off', misses: 1 }]);
    // Turned back on, the repository joins, and is no longer listed.
    r.fixture.sqlite.run(`DELETE FROM deployment_settings WHERE leaf = 'capture.auto_create_projects'`);
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'widget', remote: 'https://github.com/acme/widget.git' })).toMatchObject({ persisted: true, created: true });
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM uncaptured_roots`).get()).toEqual({ n: 0 });
  });

  it('refuses a repository whose project is archived, and one past the Deployment\'s project limit', async () => {
    const r = await rig();
    const made = await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'old', remote: 'https://github.com/acme/old' });
    r.fixture.sqlite.run(`UPDATE projects SET archived_at = 1 WHERE project_id = ?`, [made.projectId]);
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'old', remote: 'https://github.com/acme/old' })).toMatchObject({ persisted: false, code: 'archived' });
    const live = (r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM projects WHERE archived_at IS NULL`).get() as { n: number }).n;
    for (let i = live; i < MAX_PROJECTS; i += 1) r.fixture.sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, 1)`, [`proj_fill_${i}`, `fill ${i}`]);
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_B, label: 'new', remote: 'https://github.com/acme/new' })).toMatchObject({ persisted: false, code: 'refused' });
  });
});

describe('the dashboard', () => {
  async function seeded() {
    const r = await rig();
    await r.machine(r.admin, '/members/uncaptured', { rootKey: KEY_A, label: 'admins-repo', reason: 'outside_folders' });
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_B, label: 'members-repo', remote: 'https://github.com/acme/members-repo', reason: 'outside_folders' });
    return r;
  }

  it('lists each member, an administrator too, their own machines\' repositories alone, with the machine named', async () => {
    const r = await seeded();
    const mine = await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB);
    expect(mine.status).toBe(200);
    expect(mine.body.items).toEqual([expect.objectContaining({
      machineId: 'machine_2', machineName: 'machine_2-laptop', member: { id: MEMBER_PRINCIPAL.id, label: MEMBER_PRINCIPAL.label },
      rootKey: KEY_B, label: 'members-repo', remote: 'github.com/acme/members-repo', reason: 'outside_folders', misses: 1,
    })]);
    const admins = await r.dashboard('GET', '/api/uncaptured', undefined);
    expect(admins.body.items.map((i: { label: string; machineName: string | null }) => [i.label, i.machineName])).toEqual([['admins-repo', 'machine_1-laptop']]);
    // A folder with no git remote waits on its machine's page, and asks nobody.
    expect((await r.dashboard('GET', '/api/uncaptured?standing=needs_person', undefined)).body).toMatchObject({ items: [], waiting: { repositories: 0 } });
    expect((await r.dashboard('GET', '/api/uncaptured?standing=needs_person', MEMBER_SUB)).body.items).toEqual(mine.body.items);
    expect((await r.dashboard('GET', '/api/uncaptured?standing=noted', MEMBER_SUB)).status).toBe(400);
  });

  it('lets a member connect their own machine\'s repository and no other member\'s, and forgets it once connected', async () => {
    const r = await seeded();
    expect((await r.dashboard('POST', `/api/uncaptured/machine_1/${KEY_A}/connect`, MEMBER_SUB)).status).toBe(404);
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, undefined, { projectId: 'proj_1' })).status).toBe(404);
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB, { projectId: 'proj_missing' })).status).toBe(404);
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM machine_settings WHERE machine_id = 'machine_2' AND leaf = 'capture.connect_roots'`).get()).toEqual({ n: 0 });
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM project_remotes WHERE remote = 'github.com/acme/members-repo'`).get()).toEqual({ n: 0 });
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB)).status).toBe(200);
    expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toEqual([]);
    expect(r.fixture.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id = 'machine_2' AND leaf = 'capture.connect_roots'`).get()).toEqual({ value: JSON.stringify({ [KEY_B]: '' }) });
    expect((await r.dashboard('POST', `/api/uncaptured/machine_1/${KEY_A}/connect`, undefined)).status).toBe(200);
  });

  it('keeps the claimant check at the machine settings writer', async () => {
    const r = await seeded();
    expect(await connectMachineRoot(r.fixture.db, 'machine_2', KEY_B, 'proj_1', PRINCIPAL.id, Date.now())).toEqual({ applied: false, reason: 'absent' });
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM machine_settings WHERE machine_id = 'machine_2' AND leaf = 'capture.connect_roots'`).get()).toEqual({ n: 0 });
    expect(await connectMachineRoot(r.fixture.db, 'machine_2', KEY_B, 'proj_1', MEMBER_PRINCIPAL.id, Date.now())).toEqual({ applied: true, changed: true });
    expect(await disconnectMachineRoot(r.fixture.db, 'machine_2', KEY_B, PRINCIPAL.id, Date.now())).toEqual({ applied: false, reason: 'absent' });
    expect(r.fixture.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id = 'machine_2' AND leaf = 'capture.connect_roots'`).get())
      .toEqual({ value: JSON.stringify({ [KEY_B]: 'proj_1' }) });
  });

  it('connects a repository to a named project and binds its remote there, and refuses a remote another project holds', async () => {
    const r = await seeded();
    await r.holder();
    r.fixture.sqlite.run(`UPDATE uncaptured_roots SET remote = 'ssh.github.com/Acme/Holder' WHERE root_key = ?`, [KEY_B]);
    const bound = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB, { projectId: 'proj_1' });
    expect({ status: bound.status, error: bound.body.error }).toEqual({ status: 409, error: 'remote_bound' });
    r.fixture.sqlite.run(`UPDATE uncaptured_roots SET remote = 'github.com/Acme/Members-Repo' WHERE root_key = ?`, [KEY_B]);
    const named = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB, { projectId: 'proj_1' });
    expect(named.body).toEqual({ connected: true, machineId: 'machine_2', rootKey: KEY_B, projectId: 'proj_1' });
    expect(r.fixture.sqlite.query(`SELECT project_id FROM project_remotes WHERE remote = 'github.com/acme/members-repo'`).get()).toEqual({ project_id: 'proj_1' });
  });

  it('refuses to connect a repository whose remote an archived project holds, however it is asked, and keeps it waiting', async () => {
    const r = await seeded();
    await r.holder();
    const holder = (r.fixture.sqlite.query(`SELECT project_id FROM project_remotes WHERE remote = 'github.com/acme/holder'`).get() as { project_id: string }).project_id;
    r.fixture.sqlite.run(`UPDATE projects SET archived_at = 1 WHERE project_id = ?`, [holder]);
    r.fixture.sqlite.run(`UPDATE uncaptured_roots SET remote = 'github.com/acme/holder', reason = 'archived' WHERE root_key = ?`, [KEY_B]);
    for (const body of [undefined, { projectId: 'proj_1' }]) {
      const refused = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB, body);
      expect({ body, status: refused.status, error: refused.body.error }).toEqual({ body, status: 409, error: 'archived' });
    }
    expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items.map((i: { label: string }) => i.label)).toEqual(['members-repo']);
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM machine_settings WHERE leaf = 'capture.connect_roots'`).get()).toEqual({ n: 0 });
    expect(r.fixture.sqlite.query(`SELECT project_id FROM project_remotes WHERE remote = 'github.com/acme/holder'`).get()).toEqual({ project_id: holder });
  });

  it('never lets the dashboard write which repositories a machine is told to connect', async () => {
    const r = await seeded();
    const put = await r.dashboard('PUT', `/api/machines/machine_2/settings/capture.connect_roots`, MEMBER_SUB, { value: { [KEY_B]: '' } });
    expect(put.status).toBeGreaterThanOrEqual(400);
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM machine_settings WHERE leaf = 'capture.connect_roots'`).get()).toEqual({ n: 0 });
  });
});

describe('a repository a machine reported', () => {
  it('is forgotten when its member is revoked, and when no machine has reported it for a month', async () => {
    const r = await rig();
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'a', reason: 'outside_folders' });
    await r.machine(r.admin, '/members/uncaptured', { rootKey: KEY_B, label: 'b', reason: 'outside_folders' });
    expect(await revokeMember(r.fixture.db, MEMBER_PRINCIPAL.id, PRINCIPAL.id, Date.now())).toEqual({ ok: true });
    expect(r.fixture.sqlite.query(`SELECT label FROM uncaptured_roots`).all()).toEqual([{ label: 'b' }]);
    expect(await pruneUncaptured(r.fixture.db, Date.now() + UNCAPTURED_RETENTION_MS - 60_000, 100)).toBe(0);
    expect(await pruneUncaptured(r.fixture.db, Date.now() + UNCAPTURED_RETENTION_MS + 60_000, 100)).toBe(1);
  });

  it('joins only a project the machine\'s member can see, when it is told which one', async () => {
    const r = await rig();
    const made = await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_B, label: 'gone', remote: 'https://github.com/acme/gone' });
    r.fixture.sqlite.run(`UPDATE projects SET archived_at = 1 WHERE project_id = ?`, [made.projectId]);
    r.fixture.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_2', 'capture.connect_roots', ?, 1, 'mem_machine_2')`, [JSON.stringify({ [KEY_A]: made.projectId })]);
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'notes' })).toMatchObject({ persisted: false, code: 'archived' });
    // Told of a project that is not there, it joins nothing. Told to follow its remote, or told another, it does that.
    const told = async (project: string) => {
      r.fixture.sqlite.run("UPDATE machine_settings SET value = ? WHERE leaf = 'capture.connect_roots'", [JSON.stringify({ [KEY_A]: project })]);
      const { persisted, code, projectId } = await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'kept', remote: 'https://github.com/acme/kept' });
      return persisted ? projectId : code;
    };
    r.fixture.sqlite.run("INSERT INTO project_remotes (remote, project_id, first_seen_at) VALUES ('github.com/acme/kept', 'proj_1', 1)");
    expect([await told('proj_missing'), await told(''), await told('proj_2')]).toEqual(['no_project', 'proj_1', 'proj_2']);
  });
});

const keyOf = (n: number): string => n.toString(16).padStart(32, '0');
const folder = (name: string) => ({ key: Buffer.from(name.padEnd(16, '.')).toString('hex'), name });

async function folderRig() {
  const fixture = sqliteEnv();
  const { db } = fixture;
  const env = { ...fixture.env, ...OWNER_ENV, MYCO_DB: db }, now = Date.now();
  for (const [{ id, label, role }, account, machine] of [[PRINCIPAL, LINKED_SUB, 'machine_1'], [MEMBER_PRINCIPAL, MEMBER_SUB, 'machine_2']] as const) {
    await db.prepare('INSERT OR IGNORE INTO members(id,label,created_at,role) VALUES (?,?,0,?)').bind(id, label, role).run();
    await db.prepare('UPDATE members SET role=?, github_id=? WHERE id=?').bind(role, account, id).run();
    await db.prepare('INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES (?,?,?)').bind(machine, id, now).run();
  }
  await db.prepare("INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES ('proj_1','one',1)").run();
  const signIn = async (memberId: string, machineId: string) => (await issueMemberToken(db, { memberId, machineId }, now)).token;
  const mine = await signIn(MEMBER_PRINCIPAL.id, 'machine_2');
  const ask = async (request: Request, store = db) => { const res = await worker.fetch(request, { ...env, MYCO_DB: store }); return { status: res.status, body: await res.json() as Record<string, any> }; };
  const machine = async (path: string, body: object) => (await ask(memberPost(mine, body, path))).body;
  const browser = async (path: string, body?: object, sub = MEMBER_SUB, store = db) => ask(new Request(`https://s${path}`, { method: body === undefined ? 'GET' : 'POST', body: body && JSON.stringify(body),
    headers: { cookie: await ownerCookie(db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' } }), store);
  return {
    db, now, ask, mine, signIn, machine, browser, close: async () => { fixture.sqlite.close(); },
    report: (n: number, folders: object[], more: object = {}) => machine('/members/uncaptured', { rootKey: keyOf(n), label: `s${n}`, reason: 'outside_folders', folders, ...more }),
    /** What waits, as the machine's own person reads it: each folder with its count, and each repository alone. */
    waiting: async () => {
      const { body } = await browser('/api/uncaptured');
      const named = (name: string, within: string | null) => within === null ? name : `${name} in ${within}`;
      return { groups: body.groups.map((g: any) => [named(g.folder.name, g.within), g.repositories, g.losing]), alone: body.items.filter((i: any) => i.groups.length === 0).map((i: any) => named(i.label, i.within)).sort() };
    },
    choose: (n: number, body: object, sub?: string, store?: RelationalStore) => browser(`/api/uncaptured/machine_2/${keyOf(n)}/dismiss`, body, sub, store),
  };
}

describe('a repository whose sessions wait with no folder left', () => {
  const GONE = { rootKey: KEY_B, label: 'widget', remote: 'https://github.com/acme/widget', held: 'held', sessions: 3, reason: 'folder_gone' };
  const waits = async (r: Awaited<ReturnType<typeof rig>>) => (await r.dashboard('GET', '/api/uncaptured?standing=needs_person', MEMBER_SUB)).body.items as Array<Record<string, unknown>>;
  const holderOf = (r: Awaited<ReturnType<typeof rig>>) => (r.fixture.sqlite.query(`SELECT project_id AS id FROM project_remotes WHERE remote = 'github.com/acme/widget'`).get() as { id: string } | null)?.id;

  it('waits for its person with the sessions there now, and refuses one with no remote', async () => {
    const r = await rig();
    for (const sessions of [3, 4]) await r.machine(r.member, '/members/uncaptured', { ...GONE, sessions });
    expect(await waits(r)).toMatchObject([{ label: 'widget', reason: 'folder_gone', misses: 4 }]);
    expect(await r.machine(r.member, '/members/uncaptured', { ...GONE, remote: undefined })).toMatchObject({ persisted: false, code: 'invalid_field' });
  });

  it.each(['a new Project', 'one that is named'])('gives its remote %s at once when connected, and tells the machine to join nothing', async (to) => {
    const r = await rig();
    await r.machine(r.member, '/members/uncaptured', GONE);
    const connected = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB, to === 'a new Project' ? undefined : { projectId: 'proj_1' });
    expect([connected.status, connected.body.projectId, await waits(r)]).toEqual([200, holderOf(r), []]);
    if (to !== 'a new Project') expect(holderOf(r)).toBe('proj_1');
    expect((await r.machine(r.member, '/members/projects/by-remote', { remote: 'github.com/acme/widget' })).project).toMatchObject({ projectId: holderOf(r) });
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM machine_settings WHERE leaf = 'capture.connect_roots'`).get()).toEqual({ n: 0 });
  });

  it('creates nothing for a member while only administrators create Projects, and keeps waiting', async () => {
    const r = await rig();
    r.fixture.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('capture.auto_create_projects', 'false', 1, 'mem_machine_1')`);
    await r.machine(r.member, '/members/uncaptured', GONE);
    const refused = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB);
    expect([refused.status, refused.body.error, holderOf(r), (await waits(r)).length]).toEqual([400, 'auto_create_off', undefined, 1]);
  });

  it('is not asked about while a Project holds its remote, or a folder of it that is still there is asked about', async () => {
    const r = await rig();
    await r.holder();
    await r.machine(r.member, '/members/uncaptured', { ...GONE, remote: 'https://github.com/Acme/Holder' });
    expect(await waits(r)).toEqual([]);
    await r.machine(r.member, '/members/uncaptured', GONE);
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'work', remote: 'https://github.com/acme/widget.git', reason: 'outside_folders' });
    await r.machine(r.member, '/members/uncaptured', GONE);
    expect(await waits(r)).toMatchObject([{ label: 'work', reason: 'outside_folders' }]);
  });

  it('is not asked about once a Project its person is not in holds its remote', async () => {
    const r = await rig();
    await r.machine(r.member, '/members/uncaptured', GONE);
    expect(await waits(r)).toHaveLength(1);
    await r.holder();
    r.fixture.sqlite.run(`UPDATE project_remotes SET remote = 'github.com/acme/widget' WHERE remote = 'github.com/acme/holder'`);
    expect(await waits(r)).toEqual([]);
  });
});

describe('waiting repositories in one folder', () => {
  it('asks about forty as one, and one choice ends it for those there and any made later, until it is taken back', async () => {
    const r = await folderRig(), scratch = folder('claude'), around = [scratch, folder('work')];
    try {
      for (let n = 0; n < 40; n += 1) expect(await r.report(n, around, n === 7 ? { held: 'full' } : {})).toMatchObject({ persisted: true });
      await r.report(50, [folder('desk')], { label: 's1' });
      expect(await r.waiting()).toEqual({ groups: [['claude', 40, 1]], alone: ['s1 in desk'] });

      expect((await r.choose(0, { folderKey: scratch.key }, LINKED_SUB)).status).toBe(404);
      expect((await r.choose(0, { folderKey: folder('desk').key })).status).toBe(404);
      expect((await r.choose(0, { folderKey: scratch.key, folder: '~/x' })).status).toBe(400);
      expect((await r.waiting()).groups).toEqual([['claude', 40, 1]]);
      expect(await r.choose(0, { folderKey: scratch.key })).toEqual({ status: 200, body: { dismissed: true, machineId: 'machine_2', rootKey: keyOf(0), folder: 'claude' } });
      expect(await r.waiting()).toEqual({ groups: [], alone: ['s1'] });
      const leaf = async (name: string) => (await r.browser('/api/machines/machine_2/settings')).body.leaves.find((row: any) => row.leaf === name).value;
      expect([await leaf('capture.quiet_folders'), await leaf('capture.dismissed_roots')]).toEqual([{ [scratch.key]: 'claude in work' }, {}]);

      // A machine that has not heard of the choice yet reports one made since; a remote the Deployment can place still joins.
      expect(await r.report(41, around)).toEqual({ persisted: false });
      expect(await r.machine('/members/projects/resolve', { rootKey: keyOf(42), label: 's42', folders: around })).toMatchObject({ persisted: false, code: 'no_remote' });
      expect(await r.machine('/members/projects/resolve', { rootKey: keyOf(43), label: 's43', remote: 'https://github.com/acme/s43', asked: false })).toMatchObject({ persisted: true });
      expect(await r.waiting()).toEqual({ groups: [], alone: ['s1'] });

      expect((await r.browser(`/api/uncaptured/machine_2/${scratch.key}/restore`, { folder: true })).status).toBe(200);
      expect([await leaf('capture.quiet_folders'), await r.report(41, around)]).toEqual([{}, { persisted: true }]);
      expect((await r.waiting()).alone).toEqual(['s1', 's41']);
    } finally { await r.close(); }
  });

  it('tells a folder\'s name to the person the machine belongs to, and to no other caller', async () => {
    const r = await folderRig(), named = folder('unmistakable');
    try {
      for (let n = 0; n < 3; n += 1) await r.report(n, [named], { label: 'same' });
      await r.report(9, [folder('unmistakable-too')]);
      await r.choose(9, { folderKey: folder('unmistakable-too').key });
      const bound = await issueMemberToken(r.db, { memberId: MEMBER_PRINCIPAL.id, machineId: 'machine_box' }, r.now);
      await r.db.prepare("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='e' WHERE id=?").bind(bound.tokenId).run();
      const reads = ['/api/uncaptured', '/api/uncaptured?cursor=x', '/api/machines', '/api/machines/machine_2/settings', '/api/signals', '/api/status'];
      const toldOver = async (send: (path: string) => Promise<{ body: object }>, paths = reads) =>
        (await Promise.all(paths.map(async (path) => JSON.stringify((await send(path)).body).includes('unmistakable') ? [path] : []))).flat();
      const bearer = (token: string) => (path: string) => r.ask(path === '/members/settings' ? memberPost(token, {}, path) : new Request(`https://s${path}`, { headers: memberHeaders(token) }));
      const machineReads = [...reads, '/members/settings'];
      const asMember = async (role: string) => { await r.db.prepare('UPDATE members SET role=? WHERE id=?').bind(role, PRINCIPAL.id).run(); return toldOver((path) => r.browser(path, undefined, LINKED_SUB)); };
      expect({
        themselves: await toldOver((path) => r.browser(path)),
        theirMachine: await toldOver(bearer(r.mine), machineReads),
        administrator: await asMember('admin'),
        member: await asMember('member'),
        anothersMachine: await toldOver(bearer(await r.signIn(PRINCIPAL.id, 'machine_1')), machineReads),
        sandbox: await toldOver(bearer(bound.token), machineReads),
        runner: await toldOver(bearer((await runnerCredential(r.db, 'machine_2', r.now)).token), machineReads),
        accessKey: await toldOver(bearer((await issueExternalGrant(r.db, { projectId: 'proj_1' }, 'bot', PRINCIPAL.id, r.now)).key), machineReads),
      }).toEqual({ themselves: ['/api/uncaptured', '/api/machines/machine_2/settings'], theirMachine: ['/members/settings'], administrator: [], member: [], anothersMachine: [], sandbox: [], runner: [], accessKey: [] });
    } finally { await r.close(); }
  });
});
