/**
 * Repositories a member's machine joins by itself, or cannot (#1547): `POST /members/projects/resolve` and
 * `POST /members/uncaptured` from the machine, `GET /api/uncaptured` and its connect from the dashboard.
 *
 * A repository joins the project its remote names, or one created for it while the Deployment lets machines create
 * projects; racing resolves create one project; and a member reads and connects only their own machines' repositories.
 *
 * Those that lie in one folder are asked about by it: how they are sorted into folders, the one choice that ends the
 * question for a folder, and who may read a folder's name, on the self-hosted store and on D1.
 */
import { enterProjects } from './helpers/projects.js';
import { describe, expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { tellingFolder, waitingGroups } from '@myco-server-worker/core/waiting-folders.js';
import type { WaitingRoot } from '@myco-server-worker/db/sessions/uncaptured-roots.js';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MAX_PROJECTS } from '@myco-server-worker/constants.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { pruneUncaptured, UNCAPTURED_RETENTION_MS } from '@myco-server-worker/db/sessions/uncaptured-reports.js';
import { connectMachineRoot, disconnectMachineRoot } from '@myco-server-worker/core/machine-settings.js';
import { memberHeaders, memberPost, sqliteEnv } from './helpers/fixtures.js';
import { schemaD1Root } from './helpers/schema-template.js';
import { interleaveAt } from './helpers/store-faults.js';
import { runnerCredential } from './helpers/worker-principal.js';
import { MACHINE_SETTING_SPECS } from '@goondocks/myco-shared/member-protocol';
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

/** Refuse every connection write after its snapshot, as an edit that continually loses its compare-and-set. */
function contendRoots(r: Awaited<ReturnType<typeof rig>>): void {
  for (const operation of ['INSERT', 'UPDATE']) r.fixture.sqlite.exec(`CREATE TEMP TRIGGER contend_roots_${operation}
    BEFORE ${operation} ON machine_settings WHEN NEW.leaf = 'capture.connect_roots'
    BEGIN SELECT RAISE(IGNORE); END`);
}

describe('a machine resolving a repository', () => {
  it('creates a project named for the folder, binds its remote, and joins every other clone of it to the same project', async () => {
    const r = await rig();
    const first = await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'widget', remote: 'https://github.com/acme/widget.git' });
    expect(first).toMatchObject({ persisted: true, name: 'widget', created: true });
    const clone = await r.machine(r.admin, '/members/projects/resolve', { rootKey: KEY_B, label: 'widget-fork', remote: 'git@github.com:acme/widget.git' });
    expect(clone).toEqual({ persisted: true, projectId: first.projectId, name: 'widget', created: false });
    expect(r.projectsNamed('widget')).toEqual([{ project_id: first.projectId }]);
  });

  it('answers a no-remote resolve conflict without claiming the connection persisted or forgetting the repository', async () => {
    const r = await rig();
    try {
      await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'local', reason: 'no_remote' });
      r.fixture.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by)
        VALUES ('machine_2', 'capture.connect_roots', ?, 1, 'mem_machine_2')`, [JSON.stringify({ [KEY_A]: '' })]);
      contendRoots(r);
      const res = await worker.fetch(memberPost(r.member, { rootKey: KEY_A, label: 'local' }, '/members/projects/resolve'), { ...r.fixture.env, ...OWNER_ENV });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ persisted: false, code: 'conflict', reason: expect.any(String) });
      expect(r.fixture.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id='machine_2' AND leaf='capture.connect_roots'`).get()).toEqual({ value: JSON.stringify({ [KEY_A]: '' }) });
      expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toHaveLength(1);
      expect(r.projectsNamed('local')).toEqual([]);
    } finally { r.fixture.sqlite.close(); }
  });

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

  it('joins a repository with no remote only once it is connected, and the same project every time after', async () => {
    const r = await rig();
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'notes' })).toMatchObject({ persisted: false, code: 'no_remote' });
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_A}/connect`, MEMBER_SUB)).body).toEqual({ connected: true, machineId: 'machine_2', rootKey: KEY_A, projectId: null });
    const joined = await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'notes' });
    expect(joined).toMatchObject({ persisted: true, name: 'notes', created: true });
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'notes' })).toMatchObject({ persisted: true, projectId: joined.projectId, created: false });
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

  it('refuses a key that is not a repository key, and a folder name that is a path', async () => {
    const r = await rig();
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: 'nope', label: 'widget' })).toMatchObject({ persisted: false, code: 'invalid_field' });
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: '/Users/me/widget' })).toMatchObject({ persisted: false, code: 'invalid_field' });
  });
});

describe('a machine reporting a repository', () => {
  it('records one outside its folders, counting each report, and refuses a reason only the Deployment gives', async () => {
    const r = await rig();
    for (let i = 0; i < 2; i += 1) expect(await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'gadget', reason: 'outside_folders' })).toMatchObject({ persisted: true });
    expect(await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'gadget', reason: 'refused' })).toMatchObject({ persisted: false, code: 'invalid_field' });
    r.fixture.sqlite.run("DELETE FROM machine_claims WHERE machine_id='machine_2'");
    expect(await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'gadget', reason: 'outside_folders' })).toMatchObject({ persisted: false, code: 'not_admin' });
    expect(r.fixture.sqlite.query(`SELECT reason, misses FROM uncaptured_roots`).all()).toEqual([{ reason: 'outside_folders', misses: 2 }]);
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
  });

  it('answers an exhausted connection edit with 409 and keeps the repository waiting', async () => {
    const r = await seeded();
    try {
      contendRoots(r);
      const answer = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB, { projectId: 'proj_1' });
      expect(answer).toEqual({ status: 409, body: { error: 'conflict', reason: expect.any(String) } });
      expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toHaveLength(1);
      expect(r.fixture.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id='machine_2' AND leaf='capture.connect_roots'`).get()).toBeNull();
      expect(r.fixture.sqlite.query('SELECT remote FROM project_remotes').all()).toEqual([]);
    } finally { r.fixture.sqlite.close(); }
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

  it('lets a member dismiss their own machine\'s repository, alone or with a folder never asked about, and keeps it dismissed', async () => {
    const r = await seeded();
    const dismiss = (body: unknown) => r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/dismiss`, MEMBER_SUB, body);
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/dismiss`, undefined, {})).status).toBe(404);
    const refused = await dismiss({ folder: 'scratch' });
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toMatch(/^Nothing was dismissed: .*Next call: POST \/api\/uncaptured\/machine_2\//);
    expect(await dismiss({ folder: '~/scratch' })).toEqual({ status: 200, body: { dismissed: true, machineId: 'machine_2', rootKey: KEY_B, folder: '~/scratch' } });
    expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toEqual([]);
    // Reported again, by the machine or by a refused join, it is not asked about.
    expect(await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_B, label: 'members-repo', reason: 'outside_folders' })).toEqual({ persisted: false });
    await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_B, label: 'members-repo' });
    expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toEqual([]);
    const leaves = (await r.dashboard('GET', '/api/machines/machine_2/settings', MEMBER_SUB)).body.leaves as Array<{ leaf: string; value: unknown }>;
    expect(leaves.filter((leaf) => leaf.leaf === 'capture.quiet_roots' || leaf.leaf === 'capture.dismissed_roots').map((leaf) => leaf.value)).toEqual([['~/scratch'], { [KEY_B]: 'members-repo' }]);
    // The machine forgets a report under a folder it never asks about.
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'other', reason: 'outside_folders' });
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_A, state: 'quiet' })).toEqual({ persisted: true, changed: true });
    // Already forgotten, a quiet is still accepted.
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_A, state: 'quiet' })).toEqual({ persisted: true, changed: false });
    expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toEqual([]);
  });

  it('saves nothing of a refused dismissal, names how to make room, and asks again about a restored repository', async () => {
    const r = await seeded();
    const full = Object.fromEntries(Array.from({ length: MACHINE_SETTING_SPECS['capture.dismissed_roots'].maxItems }, (_, i) => [i.toString(16).padStart(16, '0'), `old-${i}`]));
    r.fixture.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_2', 'capture.dismissed_roots', ?, 1, ?)`, [JSON.stringify(full), MEMBER_PRINCIPAL.id]);
    const refused = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/dismiss`, MEMBER_SUB, { folder: '~/scratch' });
    expect(refused.status).toBe(400);
    expect(refused.body.reason).toContain(`POST /api/uncaptured/machine_2/{rootKey}/restore`);
    expect([refused.body.error, refused.body.reason]).toEqual(['dismissed_list', expect.not.stringContaining('{}')]);
    const leaves = async () => Object.fromEntries(((await r.dashboard('GET', '/api/machines/machine_2/settings', MEMBER_SUB)).body.leaves as Array<{ leaf: string; value: unknown }>).map((leaf) => [leaf.leaf, leaf.value]));
    expect((await leaves())['capture.quiet_roots']).toEqual([]);
    expect((await r.dashboard('GET', '/api/uncaptured', MEMBER_SUB)).body.items).toHaveLength(1);
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${'0'.repeat(16)}/restore`, undefined, {})).status).toBe(404);
    expect(await r.dashboard('POST', `/api/uncaptured/machine_2/${'0'.repeat(16)}/restore`, MEMBER_SUB, {})).toEqual({ status: 200, body: { restored: true, machineId: 'machine_2', rootKey: '0'.repeat(16) } });
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/dismiss`, MEMBER_SUB, { folder: '~/scratch' })).status).toBe(200);
    // Connected by its machine, it is dismissed no more.
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_B, state: 'connected' })).toEqual({ persisted: true });
    expect((await leaves())['capture.dismissed_roots']).not.toHaveProperty(KEY_B);
  });

  it('reports a disconnect that changed the stored connections as changed', async () => {
    const r = await seeded();
    expect(await connectMachineRoot(r.fixture.db, 'machine_2', KEY_B, 'proj_1', MEMBER_PRINCIPAL.id, Date.now())).toEqual({ applied: true, changed: true });
    expect(await disconnectMachineRoot(r.fixture.db, 'machine_2', KEY_B, MEMBER_PRINCIPAL.id, Date.now())).toEqual({ applied: true, changed: true });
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

  it('asks for a named project while machines may not create projects, unless the machine\'s own member is an admin or a project holds the remote', async () => {
    const r = await seeded();
    r.fixture.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('capture.auto_create_projects', 'false', 1, 'mem_machine_1')`);
    const asked = await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB);
    expect({ status: asked.status, error: asked.body.error }).toEqual({ status: 400, error: 'auto_create_off' });
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, undefined)).status).toBe(404);
    expect((await r.dashboard('POST', `/api/uncaptured/machine_1/${KEY_A}/connect`, undefined)).status).toBe(200);
    // A remote a live project holds joins it, which starts no project: leaving the choice to Myco connects it.
    await r.holder();
    r.fixture.sqlite.run(`UPDATE uncaptured_roots SET remote = 'github.com/acme/holder' WHERE root_key = ?`, [KEY_B]);
    expect((await r.dashboard('POST', `/api/uncaptured/machine_2/${KEY_B}/connect`, MEMBER_SUB)).status).toBe(200);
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

describe('the switch that keeps project creation with admins', () => {
  async function off() {
    const r = await rig();
    r.fixture.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('capture.auto_create_projects', 'false', 1, 'mem_machine_1')`);
    return r;
  }

  it('refuses a member creating a project by name, and not an admin', async () => {
    const r = await off();
    expect(await r.machine(r.member, '/members/projects', { name: 'mine' })).toMatchObject({ persisted: false, code: 'auto_create_off' });
    expect(r.projectsNamed('mine')).toEqual([]);
    expect(await r.machine(r.admin, '/members/projects', { name: 'mine' })).toMatchObject({ persisted: true });
  });

  it('creates nothing for a member\'s repository even where the machine is told to connect it to whatever its remote names', async () => {
    const r = await off();
    r.fixture.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_2', 'capture.connect_roots', ?, 1, 'mem_machine_2')`, [JSON.stringify({ [KEY_A]: '' })]);
    expect(await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'widget', remote: 'https://github.com/acme/widget' })).toMatchObject({ persisted: false, code: 'auto_create_off' });
    expect(await r.machine(r.admin, '/members/projects/resolve', { rootKey: KEY_B, label: 'gizmo', remote: 'https://github.com/acme/gizmo' })).toMatchObject({ persisted: true, created: true });
  });
});

describe('a repository a machine reported', () => {
  it('is forgotten when the machine says it connected it, and says when the machine holds its capture no more', async () => {
    const r = await rig();
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'a', reason: 'outside_folders' });
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_B, label: 'b', reason: 'outside_folders' });
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_A, state: 'full' })).toEqual({ persisted: true });
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_B, state: 'connected' })).toEqual({ persisted: true });
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_B, state: 'gone' })).toMatchObject({ persisted: false, code: 'invalid_field' });
    // Another machine's report is not this machine's to change.
    expect(await r.machine(r.admin, '/members/uncaptured/state', { rootKey: KEY_A, state: 'connected' })).toEqual({ persisted: false });
    expect(r.fixture.sqlite.query(`SELECT root_key, held FROM uncaptured_roots`).all()).toEqual([{ root_key: KEY_A, held: 'full' }]);
    // The machine is the hold's authority: a later report says what it holds, and the row keeps it.
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'a', reason: 'outside_folders', held: 'full', sessions: 0 });
    expect(r.fixture.sqlite.query(`SELECT held, misses FROM uncaptured_roots`).get()).toEqual({ held: 'full', misses: 1 });
    await r.machine(r.member, '/members/projects/resolve', { rootKey: KEY_A, label: 'a', held: 'expired', sessions: 2 });
    expect(r.fixture.sqlite.query(`SELECT reason, held, misses FROM uncaptured_roots`).get()).toEqual({ reason: 'no_remote', held: 'expired', misses: 3 });
    expect(await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'a', reason: 'outside_folders', held: 'gone' })).toMatchObject({ persisted: false, code: 'invalid_field' });
    expect(await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'a', reason: 'outside_folders', sessions: -1 })).toMatchObject({ persisted: false, code: 'invalid_field' });
  });

  it('is forgotten, and the machine told to connect it no more, when the machine left it', async () => {
    const r = await rig();
    await r.machine(r.member, '/members/uncaptured', { rootKey: KEY_A, label: 'a', reason: 'outside_folders' });
    r.fixture.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_2', 'capture.connect_roots', ?, 1, 'mem_machine_2')`, [JSON.stringify({ [KEY_A]: '', [KEY_B]: 'proj_1' })]);
    expect(await r.machine(r.member, '/members/uncaptured/state', { rootKey: KEY_A, state: 'left' })).toEqual({ persisted: true });
    expect(r.fixture.sqlite.query(`SELECT COUNT(*) AS n FROM uncaptured_roots`).get()).toEqual({ n: 0 });
    expect(r.fixture.sqlite.query(`SELECT value FROM machine_settings WHERE leaf = 'capture.connect_roots'`).get()).toEqual({ value: JSON.stringify({ [KEY_B]: 'proj_1' }) });
  });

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

describe('sorting waiting repositories into folders', () => {
  const repo = (n: number, ...folders: string[]): WaitingRoot => ({ machineId: 'm', rootKey: keyOf(n), label: `r${n}`, remote: null, held: 'held', folders: folders.map(folder) });
  const sorted = (roots: WaitingRoot[]) => waitingGroups(roots).map(({ folder: { name }, within, roots }) => [within === null ? name : `${name} in ${within}`, roots.length]);
  const many = (count: number, from: number, ...folders: string[]) => Array.from({ length: count }, (_, i) => repo(from + i, ...folders));
  it.each([
    ['folders that hold the same are asked about by the nearest', many(3, 0, 'near', 'far', 'farther'), [['near in far', 3]]],
    ['one or two more beside it never widen the question', [...many(20, 0, 'claude', 'work', 'code'), repo(30, 'client', 'work', 'code'), repo(31, 'code')], [['claude in work', 20]]],
    ['three more beside it do, at once for every folder inside', [...many(14, 0, 'a', 'work'), ...many(14, 20, 'b', 'work'), ...many(14, 40, 'c', 'work')], [['work', 42]]],
    ['what a nested folder leaves is asked about by the outer one, which counts all it holds', [...many(5, 0, 'in', 'mid', 'out'), ...many(2, 10, 'mid', 'out'), ...many(2, 20, 'out')], [['in in mid', 5], ['out', 9]]],
    ['a nested folder whose repositories lie too deep to name the outer one stands beside it', [...many(4, 0, 'outer'), ...many(3, 10, 'inner', 'between', 'below')], [['outer', 4], ['inner in between', 3]]],
    ['repositories that share nothing are no group', [repo(0, 'a'), repo(1, 'b'), repo(2), repo(3)], []],
  ] as const)('%s, in any order', (_name, roots, groups) => {
    const last = [...roots].reverse() as WaitingRoot[], mixed = [...last.filter((_, n) => n % 2 === 0), ...last.filter((_, n) => n % 2 === 1)];
    for (const order of [[...roots], last, mixed]) expect(sorted(order as WaitingRoot[])).toEqual(groups as never);
  });

  it.each([
    ['the nearest folder no other has', ['work/alpha', 'work/beta', 'desk'], ['alpha', 'beta', 'desk']],
    ['never a name another has farther out', ['work/alpha', 'tmp/work/beta', 'tmp/desk'], ['alpha', 'beta', 'desk']],
    ['the nearest one left where another lies in all of them', ['work', 'work/tmp', 'work/tmp/desk', ''], ['work', 'tmp', 'desk', null]],
    ['two together where no one folder does', ['work/tmp', 'tmp/work', 'tmp', 'work'], ['tmp/work', 'work/tmp', 'tmp', 'work']],
    ['one name for those in the same folders alone', ['a', 'a/a/a', 'a/a/a', 'a/a/a', 'work', 'work'], ['a', 'a/a', 'a/a', 'a/a', 'work', 'work']],
  ])('tells repositories of one name apart by %s, in any order', (_name, lists, shown) => {
    const all = lists.map((folders, n) => ({ ...repo(n, ...folders.split('/').filter(Boolean)), label: 'scratch' })), other = { ...repo(9, 'work'), label: 'other' };
    for (const order of [[...all, other], [other, ...all].reverse()]) expect([...all, other].map(tellingFolder(order))).toEqual([...shown, null]);
  });

  it('never puts two machines\' repositories in one folder', () => {
    expect(waitingGroups([...many(2, 0, 'same'), { ...repo(5, 'same'), machineId: 'n' }])).toEqual([]);
  });
});

async function folderRig(target: 'self-hosted' | 'D1') {
  const fixture = sqliteEnv();
  const mf = target === 'self-hosted' ? null : new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response(null); } }',
    compatibilityDate: '2026-08-01', d1Databases: ['DB'], resourcePersistencePath: await schemaD1Root() }));
  const db = mf === null ? fixture.db : await mf.getD1Database('DB') as unknown as RelationalStore;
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
    db, now, ask, mine, signIn, machine, browser, close: async () => { await mf?.dispose(); fixture.sqlite.close(); },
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

for (const target of ['self-hosted', 'D1'] as const) describe(`${target}: waiting repositories in one folder`, () => {
  it('asks about forty as one, and one choice ends it for those there and any made later, until it is taken back', async () => {
    const r = await folderRig(target), scratch = folder('claude'), around = [scratch, folder('work')];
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
  }, 60_000);

  it('tells the folders with no git remote apart from the rest, and one choice dismisses them all', async () => {
    const r = await folderRig(target), scratch = folder('claude');
    try {
      for (let n = 0; n < 3; n += 1) await r.report(n, n === 0 ? [] : [scratch, folder('work')], n === 2 ? { held: 'full' } : {});
      await r.report(9, [scratch], { remote: 'https://github.com/acme/s9' });
      const { items, groups, remoteless } = (await r.browser('/api/uncaptured')).body;
      expect(Object.fromEntries(items.map((item: any) => [item.label, item.place]))).toEqual({ s0: null, s1: 'work/claude', s2: 'work/claude', s9: 'claude' });
      expect([groups.map((group: any) => [group.repositories, group.withoutRemote]), remoteless.map((group: any) => [group.machineId, group.repositories, group.losing])]).toEqual([[[3, 2]], [['machine_2', 3, 1]]]);

      expect((await r.choose(0, { withoutRemote: true }, LINKED_SUB)).status).toBe(404);
      expect((await r.choose(9, { withoutRemote: true })).status).toBe(404);
      expect((await r.choose(0, { withoutRemote: true, folder: '~/x' })).status).toBe(400);
      expect((await r.choose(0, { withoutRemote: true })).status).toBe(200);
      expect(await r.report(1, [scratch])).toEqual({ persisted: false });
      expect(await r.waiting()).toEqual({ groups: [], alone: ['s9'] });

      // One that gains a remote while the choice is made is asked about still.
      for (let calls = 0, inside = true; inside; calls += 1) {
        for (const n of [0, 1]) await r.browser(`/api/uncaptured/machine_2/${keyOf(n)}/restore`, {});
        for (const n of [0, 1]) await r.report(n, []);
        const raced = await interleaveAt(r.db, store => r.choose(0, { withoutRemote: true }, undefined, store), () => r.report(1, [], { remote: 'https://github.com/acme/s1' }), calls);
        ({ inside } = raced);
        expect((await r.waiting()).alone.includes('s1')).toBe(raced.results[1].persisted);
      }
    } finally { await r.close(); }
  }, 60_000);

  it('asks one by one again below three, and forgets one whose machine says it is not asked about', async () => {
    const r = await folderRig(target), lab = [folder('lab')];
    try {
      for (let n = 0; n < 4; n += 1) await r.report(n, lab);
      expect((await r.browser(`/api/uncaptured/machine_2/${keyOf(0)}/connect`, {})).status).toBe(200);
      expect(await r.waiting()).toEqual({ groups: [['lab', 3, 0]], alone: [] });
      expect(await r.machine('/members/projects/resolve', { rootKey: keyOf(1), label: 's1', asked: false })).toMatchObject({ persisted: false, code: 'no_remote' });
      expect(await r.waiting()).toEqual({ groups: [], alone: ['s2', 's3'] });
      // A report that names no folder, as the previous release sends it, waits alone.
      for (const n of [5, 6, 7]) await r.machine('/members/uncaptured', { rootKey: keyOf(n), label: `s${n}`, reason: 'outside_folders' });
      expect(await r.waiting()).toEqual({ groups: [], alone: ['s2', 's3', 's5', 's6', 's7'] });
    } finally { await r.close(); }
  }, 60_000);

  it('tells folders of one name apart by the folder around each, and by a repository in it where that is the same too', async () => {
    const r = await folderRig(target), same = (n: number) => ({ key: keyOf(900 + n), name: 'worktrees' });
    try {
      for (const [at, around] of ['alpha', 'beta', 'beta'].entries()) for (let n = 0; n < 3; n += 1) await r.report(at * 10 + n, [same(at), { key: keyOf(950 + at), name: around }]);
      expect((await r.waiting()).groups).toEqual([['worktrees in alpha', 3, 0], ['worktrees in beta', 3, 0], ['worktrees in beta', 3, 0]]);
      for (const at of [0, 1, 2]) expect((await r.choose(at * 10, { folderKey: same(at).key })).status).toBe(200);
      const { value } = (await r.browser('/api/machines/machine_2/settings')).body.leaves.find((row: any) => row.leaf === 'capture.quiet_folders');
      expect(value).toEqual({ [same(0).key]: 'worktrees in alpha', [same(1).key]: 'worktrees in beta', [same(2).key]: 'worktrees in beta (with s20)' });
    } finally { await r.close(); }
  }, 60_000);

  it('gives a folder the number its choice clears, and counts each repository once in all', async () => {
    const r = await folderRig(target), inner = folder('in'), mid = folder('mid'), out = folder('out');
    try {
      for (let n = 0; n < 9; n += 1) await r.report(n, n < 5 ? [inner, mid, out] : n < 7 ? [mid, out] : [out], n === 0 ? { held: 'full' } : {});
      await r.report(20, []);
      expect([await r.waiting(), (await r.browser('/api/uncaptured')).body.waiting]).toEqual([{ groups: [['in', 5, 1], ['out', 9, 1]], alone: ['s20'] }, { repositories: 10, losing: 1 }]);
      await r.choose(8, { folderKey: out.key });
      expect(await r.waiting()).toEqual({ groups: [], alone: ['s20'] });
    } finally { await r.close(); }
  }, 60_000);

  it('counts a folder over every page, and refuses a folder past the most a machine holds', async () => {
    const r = await folderRig(target), big = folder('big'), most = MACHINE_SETTING_SPECS['capture.quiet_folders'].maxItems;
    try {
      await r.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 129) INSERT INTO uncaptured_roots
        (machine_id,root_key,member_id,label,reason,held,first_seen_at,last_seen_at,folders) SELECT 'machine_2',printf('%032x',i),?1,'s'||i,'no_remote','held',?2,?2-i,?3 FROM n`)
        .bind(MEMBER_PRINCIPAL.id, r.now, JSON.stringify([big])).run();
      const first = (await r.browser('/api/uncaptured')).body, next = (await r.browser(`/api/uncaptured?cursor=${encodeURIComponent(first.cursor)}`)).body;
      expect([first.items.length, next.items.length, first.groups[0].repositories]).toEqual([100, 30, 130]);
      expect(next.groups).toEqual(first.groups);
      const full = Object.fromEntries(Array.from({ length: most }, (_, n) => [keyOf(n), `old-${n}`]));
      await r.db.prepare("INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES ('machine_2','capture.quiet_folders',?,1,'test')").bind(JSON.stringify(full)).run();
      const refused = await r.choose(0, { folderKey: big.key });
      expect([refused.status, refused.body.reason]).toEqual([400, expect.stringMatching(new RegExp(`already holds ${most} folders .*/restore.* the same request`))]);
      expect((await r.waiting()).groups).toEqual([['big', 130, 0]]);
    } finally { await r.close(); }
  }, 60_000);

  it('tells a folder\'s name to the person the machine belongs to, and to no other caller', async () => {
    const r = await folderRig(target), named = folder('unmistakable');
    try {
      for (let n = 0; n < 3; n += 1) await r.report(n, [named], { label: 'same' });
      await r.report(9, [folder('unmistakable-too')]);
      await r.choose(9, { folderKey: folder('unmistakable-too').key });
      const bound = await issueMemberToken(r.db, { memberId: MEMBER_PRINCIPAL.id, machineId: 'machine_box' }, r.now);
      await r.db.prepare("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='e' WHERE id=?").bind(bound.tokenId).run();
      const reads = ['/api/uncaptured', '/api/uncaptured?cursor=x', '/api/machines', '/api/machines/machine_2/settings', '/api/attention', '/api/status'];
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
  }, 60_000);
});

it('refuses a folder that is a path, carries a control character, is too long or is one too many, and records nothing', async () => {
  const r = await folderRig('self-hosted');
  try {
    const ok = folder('ok');
    for (const folders of [[{ ...ok, name: 'a/b' }], [{ ...ok, name: 'a\\b' }], [{ ...ok, name: 'a\nb' }], [{ ...ok, name: 'a\u0085b' }], [{ ...ok, name: 'x'.repeat(129) }], [{ ...ok, name: '' }], [{ ...ok, key: 'nope' }], [1, 2, 3, 4].map((n) => folder(`f${n}`)), 'claude']) {
      for (const path of ['/members/uncaptured', '/members/projects/resolve']) {
        expect({ folders, answer: await r.machine(path, { rootKey: keyOf(1), label: 's1', reason: 'no_remote', folders }) }).toMatchObject({ folders, answer: { persisted: false, code: 'invalid_field' } });
      }
    }
    expect(await r.waiting()).toEqual({ groups: [], alone: [] });
  } finally { await r.close(); }
});
