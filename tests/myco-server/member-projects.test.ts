/**
 * `POST /members/projects/list` and `POST /members/projects`: a member's own view of the Deployment's projects, and
 * the project it creates to connect a folder to (#1499). Any live member reaches both over its CLI credential.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MAX_PROJECTS } from '@myco-server-worker/constants.js';
import { PROJECT_LIMIT_REACHED } from '@goondocks/myco-shared/vocabulary';
import { OWN_SESSION_COUNT_MAX, OWN_SESSION_COUNT_PATH } from '@goondocks/myco-shared/member-protocol';
import { envelope, memberHeaders, memberPost, sqliteEnv } from './helpers/fixtures.js';

const post = (path: string, token: string, body: unknown) =>
  new Request(`https://s${path}`, { method: 'POST', headers: { ...memberHeaders(token), 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('a member\'s projects', () => {
  it('lists the projects that accept capture, and creates a named one a member (not only an admin) asks for', async () => {
    const e = sqliteEnv();
    e.sqlite.run(`UPDATE projects SET archived_at = 1, archived_by = 'mem_m' WHERE project_id = 'proj_2'`);
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const listed = await (await worker.fetch(post('/members/projects/list', t.token, {}), e.env)).json() as { persisted: boolean; projects: { projectId: string; name: string }[] };
    expect(listed.persisted).toBe(true);
    expect(listed.projects.map((p) => p.projectId)).toEqual(['proj_1']);

    const made = await (await worker.fetch(post('/members/projects', t.token, { name: '  billing-service ', projectId: 'proj_asked_for' }), e.env)).json() as { persisted: boolean; projectId: string; name: string };
    expect(made).toMatchObject({ persisted: true, name: 'billing-service' });
    expect(made.projectId).toMatch(/^proj_[0-9a-f]{32}$/);
    expect(e.sqlite.query('SELECT name FROM projects WHERE project_id = ?').get(made.projectId)).toEqual({ name: 'billing-service' });
    const again = await (await worker.fetch(post('/members/projects/list', t.token, {}), e.env)).json() as { projects: { projectId: string }[] };
    expect(again.projects.map((p) => p.projectId)).toContain(made.projectId);
  });

  it('joins the same Project from GitHub checkout spellings', async () => {
    const e = sqliteEnv();
    const { token } = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const resolve = async (remote: string, rootKey: string) =>
      (await worker.fetch(post('/members/projects/resolve', token, { remote, rootKey, label: 'engine' }), e.env)).json();
    const first = await resolve('https://github.com/Acme/Engine.git', '0123456789abcdef') as { projectId: string };
    expect(first).toMatchObject({ persisted: true, created: true });
    expect(await resolve('ssh://git@ssh.github.com:443/acme/engine.git', 'fedcba9876543210'))
      .toEqual({ persisted: true, projectId: first.projectId, name: 'engine', created: false });
    const lookup = async (presented = token) => (await worker.fetch(post('/members/projects/by-remote', presented, { remote: 'ssh.github.com/Acme/Engine' }), e.env)).json();
    expect(await lookup()).toEqual({ persisted: true, project: { projectId: first.projectId, name: 'engine' } });
    expect(e.sqlite.query('SELECT remote, project_id FROM project_remotes').all())
      .toEqual([{ remote: 'github.com/acme/engine', project_id: first.projectId }]);
    // A credential bound to another Project, and an archived Project, each answer as if nothing held the remote.
    const bound = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    e.sqlite.run(`UPDATE member_credentials SET rotates = 0, purpose = 'sandbox', bound_project_id = 'proj_2', source_enrollment_id = 'enr_1' WHERE id = ?`, [bound.tokenId]);
    expect(await lookup(bound.token)).toEqual({ persisted: true, project: null });
    e.sqlite.run('UPDATE projects SET archived_at = 1 WHERE project_id = ?', [first.projectId]);
    expect(await lookup()).toEqual({ persisted: true, project: null });
  });

  it('refuses a name it cannot hold and a Deployment at its ceiling, creating nothing', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const count = () => (e.sqlite.query('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n;
    const before = count();
    for (const name of ['', '   ', 'x'.repeat(201), 42]) {
      const refused = await (await worker.fetch(post('/members/projects', t.token, { name }), e.env)).json() as { persisted: boolean; code: string };
      expect({ name, persisted: refused.persisted, code: refused.code }).toEqual({ name, persisted: false, code: 'invalid_field' });
    }
    expect(count()).toBe(before);
    for (let i = count(); i < MAX_PROJECTS; i += 1) e.sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, 0)`, [`proj_fill_${i}`, `fill ${i}`]);
    const full = await (await worker.fetch(post('/members/projects', t.token, { name: 'one more' }), e.env)).json() as { persisted: boolean; reason: string };
    expect(full).toMatchObject({ persisted: false, reason: PROJECT_LIMIT_REACHED });
    expect(count()).toBe(MAX_PROJECTS);
    // An archived project no longer counts toward the ceiling.
    e.sqlite.run(`UPDATE projects SET archived_at = 1, archived_by = 'mem_m' WHERE project_id = 'proj_fill_${MAX_PROJECTS - 1}'`);
    const made = await (await worker.fetch(post('/members/projects', t.token, { name: 'one more' }), e.env)).json() as { persisted: boolean };
    expect(made.persisted).toBe(true);
  });

  it('counts the sessions the asking member uploaded to one project and still has there, and answers nothing else', async () => {
    const e = sqliteEnv();
    const now = Date.now();
    const mine = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const replaced = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const theirs = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
    const start = async (token: string, sessionId: string, project: string) => expect(await (await worker.fetch(memberPost(token, envelope({ sessionId, eventId: crypto.randomUUID(), kind: 'prompt', payload: { promptId: crypto.randomUUID(), text: 'hello', origin: 'user' } }), '/events', { 'x-myco-project': project }), e.env)).json()).toMatchObject({ persisted: true });
    for (const [token, session, project] of [[mine.token, 'a', 'proj_1'], [mine.token, 'b', 'proj_1'], [replaced.token, 'c', 'proj_1'], [theirs.token, 'd', 'proj_1'], [mine.token, 'e', 'proj_2']] as const) await start(token, session, project);
    e.sqlite.run('UPDATE member_credentials SET revoked_at = ? WHERE id = ?', [now, replaced.tokenId]);
    const count = async (token: string, project: string, body: unknown = {}) => (await worker.fetch(memberPost(token, body, OWN_SESSION_COUNT_PATH, { 'x-myco-project': project }), e.env)).json();
    expect([await count(mine.token, 'proj_1'), await count(mine.token, 'proj_2'), await count(theirs.token, 'proj_1')])
      .toEqual([3, 1, 1].map(held => ({ persisted: true, count: held })));
    e.sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES ('proj_1', 'a', ?, 'mem_m')`, [now]);
    expect(await count(mine.token, 'proj_1')).toEqual({ persisted: true, count: 2 });
    // An archived project still holds what was sent to it; one the server does not have is refused, not counted.
    e.sqlite.run(`UPDATE projects SET archived_at = 1 WHERE project_id = 'proj_1'`);
    expect([await count(mine.token, 'proj_1'), await count(mine.token, 'proj_none'), await count(mine.token, 'proj_1', { member: 'mem_machine_2' })])
      .toEqual([{ persisted: true, count: 2 }, { persisted: false, code: 'no_project', reason: 'Project not found' }, { persisted: false, code: 'unknown_field', reason: 'unknown field member' }]);
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, holds_content)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= ${OWN_SESSION_COUNT_MAX}) SELECT 'proj_2', 'many-' || i, 'machine_1', ?, 1, 1, 1 FROM n`, [mine.tokenId]);
    expect(await count(mine.token, 'proj_2')).toEqual({ persisted: true, count: OWN_SESSION_COUNT_MAX });
    // A session whose credential is gone is somebody's: never left out of a number, and no hindrance to who it is known not to be.
    e.sqlite.run('DELETE FROM member_credentials WHERE id = ?', [replaced.tokenId]);
    expect([await count(mine.token, 'proj_1'), await count(theirs.token, 'proj_1')]).toEqual([null, 1].map(held => ({ persisted: true, count: held })));
    e.sqlite.run('DELETE FROM raw_credentials WHERE token_id = ?', [replaced.tokenId]);
    expect(await count(theirs.token, 'proj_1')).toEqual({ persisted: true, count: null });
  });
});
