/**
 * The Project a request names, and the four ways one comes to exist. A request naming a Project creates none: an event
 * for one its sender may not see is answered as for one that never was. A creation commits the Project, its address
 * and its creator's membership together.
 */
import { describe, expect, it } from 'bun:test';
import { PROJECT_LIMIT_REACHED } from '@goondocks/myco-shared/vocabulary';
import { commit } from '@myco-server-worker/db/index.js';
import { pruneHeldPeople } from '@myco-server-worker/db/identity/held-people.js';
import { nameFromLogin } from '@myco-server-worker/db/identity/member-naming.js';
import { membershipChange } from '@myco-server-worker/db/identity/project-memberships.js';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MAX_PROJECTS, PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { envelope, memberPost, RETIRED_BYTE_CEILING, sqliteEnv, uuid } from './helpers/fixtures.js';
import { LINKED_SUB, MEMBER_SUB, OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { seedProjects } from './helpers/projects.js';
import { interleaveAt, sweep } from './helpers/store-race.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

// A session belongs to one machine, so a second machine writing into a Project uses
// a session of its own; sharing one would be an identity mismatch, correctly.
const post = (token: string, project: string, n: number, sessionId = 'sess_1') =>
  memberPost(token, envelope({ eventId: uuid(n), sessionId, payload: { promptId: uuid(500 + n), text: 'hi', origin: 'user' } }), '/events', { [PROJECT_HEADER]: project });

const ADMIN = 'mem_machine_1', MEMBER = 'mem_machine_2';

/** An administrator and a member, each with a machine and a browser. With `deferring`, work left for after an answer runs, and `settled` waits for it. */
const rig = async ({ deferring = false } = {}) => {
  const e = sqliteEnv(), now = Date.now(), later = (deferring ? e.deferred : undefined) as never;
  e.sqlite.run('UPDATE members SET role=CASE id WHEN ? THEN ? ELSE ? END, github_id=CASE id WHEN ? THEN ? WHEN ? THEN ? END', [ADMIN, 'admin', 'member', ADMIN, LINKED_SUB, MEMBER, MEMBER_SUB]);
  const tokens = {
    [ADMIN]: await issueMemberToken(e.db, { memberId: ADMIN, machineId: 'machine_1' }, now),
    [MEMBER]: await issueMemberToken(e.db, { memberId: MEMBER, machineId: 'machine_2' }, now),
  };
  e.sqlite.run('INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES(?,?,1),(?,?,1)', ['machine_1', ADMIN, 'machine_2', MEMBER]);
  const cookies = { [ADMIN]: await ownerCookie(e.db, now, LINKED_SUB), [MEMBER]: await ownerCookie(e.db, now, MEMBER_SUB) };
  const env = { ...e.env, ...OWNER_ENV };
  type Person = typeof ADMIN | typeof MEMBER;
  const rows = (sql: string, ...values: (string | number)[]) => e.sqlite.query(sql).all(...values) as Record<string, unknown>[];
  return {
    ...e, env, rows, token: tokens[ADMIN].token, tokens,
    send: (person: Person, path: string, body: unknown, db = env.MYCO_DB) => worker.fetch(memberPost(tokens[person].token, body, path, { [PROJECT_HEADER]: '' }), { ...env, MYCO_DB: db }, later),
    browse: (person: Person, path: string, body?: unknown, method = 'POST') => worker.fetch(new Request(`https://s${path}`, { method, body: JSON.stringify(body),
      headers: { cookie: cookies[person], origin: 'https://s', 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' } }), env, later),
    settled: () => Promise.all(e.deferred.pending.splice(0)),
    held: () => rows('SELECT member_id AS person, project_id AS project FROM project_held_people'),
    count: () => Number(rows('SELECT COUNT(*) AS n FROM projects')[0]!.n),
    /** Everything a placement may write. */
    placed: () => ['projects', 'project_remotes', 'project_memberships', 'project_membership_history', 'machine_settings', 'uncaptured_roots'].map(table => rows(`SELECT * FROM ${table}`))
      .concat([rows('SELECT id, membership_revision FROM members')]),
    bind: (person: Person = MEMBER) => e.sqlite.run("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='enr_1' WHERE id=?", [tokens[person].tokenId]),
    join: (memberId: Person, projectId: string, revision = 0) => commit(e.db, ...membershipChange({ via: 'add', actorId: ADMIN, memberId, projectId, revision, now })),
    full: () => e.sqlite.run('UPDATE active_project_count SET active=?', [MAX_PROJECTS]),
    closed: () => e.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('capture.auto_create_projects','false',0,'test')"),
  };
};
type Rig = Awaited<ReturnType<typeof rig>>;
const ROOT = 'a'.repeat(16), REMOTE = 'https://github.com/acme/engine.git', ADDRESS = 'github.com/acme/engine';
const REPOSITORY_HELD = 'That repository is already connected to a Project you are not in. Ask an administrator to add you.';
const held = { persisted: false, code: 'repository_held', reason: REPOSITORY_HELD };

/** The member's machine is told to join this repository whatever its remote names. */
const told = (r: Rig, machine: string) => r.sqlite.run("INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES(?,'capture.connect_roots',?,1,'mem_machine_1')", [machine, JSON.stringify({ [ROOT]: '' })]);
const reported = (r: Rig, remote: string | null) => r.sqlite.run("INSERT INTO uncaptured_roots(machine_id,root_key,member_id,label,remote,reason,held,first_seen_at,last_seen_at) VALUES('machine_2',?,?,'engine',?,'outside_folders','held',1,1)", [ROOT, MEMBER, remote]);

describe('a Project named by a request', () => {
  it('answers an event for one its sender may not see as for one that never was, and stores nothing', async () => {
    for (const bound of [false, true]) {
      const r = await rig();
      await seedProjects(r.db, 'proj_archived');
      r.sqlite.run("UPDATE projects SET archived_at=1 WHERE project_id='proj_archived'");
      if (bound) r.bind();
      const before = r.placed(), answers = [];
      for (const project of ['proj_2', 'proj_archived', 'proj_never']) {
        const res = await worker.fetch(post(r.tokens[MEMBER].token, project, 1), r.env);
        answers.push({ status: res.status, protocol: res.headers.get(PROTOCOL_HEADER), body: await json(res) });
      }
      expect(answers).toEqual(Array(3).fill({ status: 200, protocol: String(SERVER_PROTOCOL), body: { persisted: false, code: 'no_project', final: false, reason: expect.any(String) } }));
      expect(new Set(answers.map(({ body }) => body.reason)).size).toBe(1);
      expect([r.placed(), r.rows('SELECT event_id FROM events')]).toEqual([before, []]);
    }
  });

  it('creates none for an administrator, who is told the same', async () => {
    const r = await rig(), before = r.count();
    expect(await json(await worker.fetch(post(r.token, 'proj_new', 1), { ...r.env, MYCO_DB: r.db }))).toMatchObject({ persisted: false, code: 'no_project' });
    expect(r.count()).toBe(before);
  });

  it('takes capture whatever the credential has stored, past the retired 1 GiB ceiling (#1416)', async () => {
    const r = await rig();
    r.sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE machine_id = 'machine_1'`).run(RETIRED_BYTE_CEILING);
    expect((await json(await worker.fetch(post(r.token, 'proj_1', 9), { ...r.env, MYCO_DB: r.db }))).persisted).toBe(true);
  });
});

/** The four ways a Project is created, each with the name and the address it asks for. */
const PATHS: Record<string, { remote: string | null; ask: (r: Rig, person: typeof ADMIN | typeof MEMBER) => Promise<Response> }> = {
  'the dashboard': { remote: null, ask: (r, person) => r.browse(person, '/api/projects', { name: ' engine ', projectId: 'proj_chosen' }) },
  'a command-line join': { remote: ADDRESS, ask: (r, person) => r.send(person, '/members/projects', { name: 'engine', remote: REMOTE }) },
  'a repository with an address': { remote: ADDRESS, ask: (r, person) => r.send(person, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote: REMOTE }) },
  'a repository with none': { remote: null, ask: (r, person) => { told(r, person === ADMIN ? 'machine_1' : 'machine_2'); return r.send(person, '/members/projects/resolve', { rootKey: ROOT, label: 'engine' }); } },
};

describe('a Project created', () => {
  for (const [path, { remote, ask }] of Object.entries(PATHS)) for (const person of [ADMIN, MEMBER] as const) {
    it(`by ${person === ADMIN ? 'an administrator' : 'a member'} through ${path} holds its creator, its address and its history, and takes the creator’s next request`, async () => {
      const r = await rig(), answer = await ask(r, person), { projectId, name } = await json(answer) as { projectId: string; name: string };
      expect([answer.status < 300, name, projectId]).toEqual([true, 'engine', expect.stringMatching(/^proj_[0-9a-f]{32}$/)]);
      expect(await json(await worker.fetch(post(r.tokens[person].token, projectId, 7), r.env))).toMatchObject({ persisted: true });
      expect(r.rows('SELECT member_id, via, start_revision, added_by FROM project_memberships WHERE project_id=?', projectId)).toEqual([{ member_id: person, via: 'create', start_revision: 1, added_by: person }]);
      expect(r.rows('SELECT member_id, revision, kind, via FROM project_membership_history WHERE project_id=?', projectId)).toEqual([{ member_id: person, revision: 1, kind: 'start', via: 'create' }]);
      expect(r.rows('SELECT membership_revision AS revision FROM members WHERE id=?', person)).toEqual([{ revision: 1 }]);
      expect(r.rows('SELECT remote, bound_by FROM project_remotes WHERE project_id=?', projectId)).toEqual(remote === null ? [] : [{ remote, bound_by: person }]);
    });
  }

  it('is refused to a member where only administrators create, and to everyone at the ceiling, with no number said', async () => {
    const limit = { persisted: false, code: 'refused', reason: PROJECT_LIMIT_REACHED };
    for (const [path, { ask }] of Object.entries(PATHS)) {
      const closed = await rig();
      closed.closed();
      const projects = closed.count(), refused = await ask(closed, MEMBER);
      expect([path, refused.status, await json(refused)]).toEqual([path, path === 'the dashboard' ? 403 : 200, expect.objectContaining(path === 'the dashboard' ? { error: 'auto_create_off' } : { code: 'auto_create_off' })]);
      expect([closed.count(), closed.rows('SELECT * FROM project_memberships')]).toEqual([projects, []]);
      const full = await rig();
      full.full();
      for (const person of [ADMIN, MEMBER] as const) {
        if (path === 'a repository with none') full.sqlite.run('DELETE FROM machine_settings');
        const answer = await ask(full, person);
        expect([path, answer.status, await json(answer)]).toEqual([path, ...path === 'the dashboard' ? [409, { error: 'project_limit', reason: PROJECT_LIMIT_REACHED }] as const : [200, limit] as const]);
        expect([...answer.headers].filter(([, value]) => value.includes(String(MAX_PROJECTS)))).toEqual([]);
      }
      expect([full.count(), full.rows('SELECT * FROM project_memberships')]).toEqual([projects, []]);
    }
  });
});

describe('a Project moved here from Myco 1.4', () => {
  const move = (r: Rig, person: typeof ADMIN | typeof MEMBER, legacyProjectId: unknown, db?: RelationalStore) => r.send(person, '/members/projects', { name: 'engine', remote: REMOTE, legacyProjectId }, db as never);
  /** One Project held, one archived, and two deleted: one left a membership behind, the other a session. */
  const used = async () => {
    const r = await rig();
    await seedProjects(r.db, 'proj_archived', 'proj_gone', 'proj_lost');
    await r.join(ADMIN, 'proj_gone');
    await worker.fetch(post(r.token, 'proj_lost', 1), r.env);
    r.sqlite.run("UPDATE projects SET archived_at=1 WHERE project_id='proj_archived'");
    r.sqlite.run('PRAGMA foreign_keys=OFF');
    r.sqlite.run("DELETE FROM projects WHERE project_id IN ('proj_gone','proj_lost')");
    r.sqlite.run('PRAGMA foreign_keys=ON');
    return r;
  };

  it('keeps its id for an administrator, and an id this server ever used creates nothing and adds nobody', async () => {
    const r = await used(), before = r.placed();
    for (const id of ['proj_2', 'proj_archived', 'proj_gone', 'proj_lost']) {
      expect({ id, answer: await json(await move(r, ADMIN, id)) }).toEqual({ id, answer: { persisted: false, code: 'used', reason: expect.stringContaining('already used') } });
      expect({ id, placed: r.placed() }).toEqual({ id, placed: before });
    }
    for (const id of [null, '', 'not an id', 7]) expect(await json(await move(r, ADMIN, id))).toMatchObject({ persisted: false, code: 'invalid_field' });
    expect(r.placed()).toEqual(before);
    expect(await json(await move(r, ADMIN, 'proj_from_1_4'))).toEqual({ persisted: true, projectId: 'proj_from_1_4', name: 'engine', created: true });
    expect(r.rows("SELECT remote, bound_by FROM project_remotes WHERE project_id='proj_from_1_4'")).toEqual([{ remote: ADDRESS, bound_by: ADMIN }]);
    expect(r.rows("SELECT member_id, via FROM project_memberships WHERE project_id='proj_from_1_4'")).toEqual([{ member_id: ADMIN, via: 'create' }]);
    // Its address now held, the next id is not created in that Project's place, and the answer names the holder.
    expect(await json(await move(r, ADMIN, 'proj_also_1_4'))).toMatchObject({ projectId: 'proj_from_1_4', created: false });
    expect(r.rows("SELECT 1 FROM projects WHERE project_id='proj_also_1_4'")).toEqual([]);
  });

  for (const [who, person, bound] of [['a member', MEMBER, false], ['a member’s sandbox', MEMBER, true], ['an administrator’s sandbox', ADMIN, true]] as const)
    it(`is refused to ${who} in one answer, whatever the id, and nothing is written`, async () => {
      const r = await used();
      await r.join(MEMBER, 'proj_1');
      if (bound) r.bind(person);
      const before = r.placed(), answers = [];
      for (const id of ['proj_1', 'proj_2', 'proj_archived', 'proj_gone', 'proj_never', 'not an id', null]) {
        const res = await move(r, person, id);
        answers.push({ status: res.status, headers: [...res.headers].filter(([name]) => name !== 'date'), body: await json(res) });
      }
      expect(answers).toEqual(Array(7).fill(answers[0]));
      expect(answers[0]!.body).toMatchObject({ persisted: false, code: 'not_admin' });
      expect(r.placed()).toEqual(before);
    });

  it('asked for twice at once is one Project with one member, and the other request is told the id is used', async () => {
    const r = await rig();
    r.sqlite.run("UPDATE members SET role='admin'");
    const ask = (person: typeof ADMIN | typeof MEMBER) => (run: number) => async (db: RelationalStore) =>
      json(await r.send(person, '/members/projects', { name: 'engine', legacyProjectId: `proj_twice_${run}` }, db as never));
    await sweep(r.env.MYCO_DB, { left: ask(ADMIN), right: ask(MEMBER), after: async (run, answers, at) => {
      const won = answers.findIndex(answer => answer.persisted === true);
      expect({ at, won: answers[won], lost: answers[1 - won] }).toEqual({ at, won: expect.objectContaining({ projectId: `proj_twice_${run}`, created: true }), lost: expect.objectContaining({ persisted: false, code: 'used' }) });
      expect({ at, members: r.rows('SELECT member_id AS id FROM project_membership_history WHERE project_id=?', `proj_twice_${run}`) }).toEqual({ at, members: [{ id: [ADMIN, MEMBER][won] }] });
    } });
  });
});

describe('a repository’s address', () => {
  it('held by a Project the caller is not in is answered alike whether that Project is active or archived, on connect, resolve and join, and recorded for an administrator only while it is active and its person may be asked about it', async () => {
    const asked: Record<string, [(r: Rig) => Promise<Response>, number, Record<string, unknown>]> = {
      connect: [r => r.browse(MEMBER, `/api/uncaptured/machine_2/${ROOT}/connect`, {}), 409, { error: 'repository_held', reason: REPOSITORY_HELD }],
      'connect to a Project they are in': [r => r.browse(MEMBER, `/api/uncaptured/machine_2/${ROOT}/connect`, { projectId: 'proj_1' }), 409, { error: 'repository_held', reason: REPOSITORY_HELD }],
      resolve: [r => r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote: REMOTE }), 200, held],
      'resolve, never asked about': [r => r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote: REMOTE, asked: false }), 200, held],
      'join by name': [r => r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote: REMOTE, projectId: 'proj_1' }), 200, held],
      'join with a new Project': [r => r.send(MEMBER, '/members/projects', { name: 'engine', remote: REMOTE }), 200, held],
    };
    for (const [route, [ask, status, body]] of Object.entries(asked)) for (const archived of [false, true]) {
      const r = await rig({ deferring: true });
      reported(r, ADDRESS);
      await r.join(MEMBER, 'proj_1');
      r.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES(?,'proj_2',1)", [ADDRESS]);
      if (archived) r.sqlite.run("UPDATE projects SET archived_at=1 WHERE project_id='proj_2'");
      const before = r.placed(), answer = await ask(r);
      expect({ route, archived, status: answer.status, body: await json(answer) }).toEqual({ route, archived, status, body });
      expect(r.placed()).toEqual(before);
      await r.settled();
      expect({ route, archived, held: r.held() }).toEqual({ route, archived, held: archived || route === 'resolve, never asked about' ? [] : [{ person: MEMBER, project: 'proj_2' }] });
    }
  });

  it('refused to a person needs an administrator until the person is added or it is dismissed, and changes nothing the person is told', async () => {
    const r = await rig(), day = 86_400_000, hour = 3_600_000;
    r.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES(?,'proj_2',1)", [ADDRESS]);
    const refuse = async (env: object = r.env) => {
      const answer = await worker.fetch(memberPost(r.tokens[MEMBER].token, { rootKey: ROOT, label: 'engine', remote: REMOTE }, '/members/projects/resolve', { [PROJECT_HEADER]: '' }), env as typeof r.env, r.deferred as never);
      await Promise.all(r.deferred.pending.splice(0));
      return { status: answer.status, headers: [...answer.headers].filter(([name]) => name !== 'date'), body: await answer.text() };
    };
    const kept = () => r.rows('SELECT * FROM project_held_people'), aged = (ms: number) => r.sqlite.run('UPDATE project_held_people SET first_refused_at=first_refused_at-?1,last_refused_at=last_refused_at-?1', [ms]);
    const call = async (person: typeof ADMIN | typeof MEMBER, path: string, method: string) => {
      const answer = await worker.fetch(new Request(`https://s${path}`, { method, body: method === 'GET' ? undefined : '{}', headers: { cookie: await ownerCookie(r.db, Date.now(), person === ADMIN ? LINKED_SUB : MEMBER_SUB), origin: 'https://s', 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' } }), r.env);
      return { status: answer.status, body: await json(answer) };
    };
    const needs = async () => ((await call(ADMIN, '/api/attention', 'GET')).body.items as { kind: string }[]).filter(item => item.kind === 'person_held');
    const PLACE = `/api/projects/proj_2/members/${MEMBER}`, DISMISS = `${PLACE}/held-work/dismiss`;

    // A server that cannot write the record answers as one that did, and so does each later refusal.
    r.sqlite.run("CREATE TRIGGER unwritable BEFORE INSERT ON project_held_people BEGIN SELECT RAISE(ABORT,'unwritable'); END");
    const answered = await refuse();
    expect([JSON.parse(answered.body), kept()]).toEqual([held, []]);
    r.sqlite.run('DROP TRIGGER unwritable');
    expect(await refuse()).toEqual(answered);
    const [first] = kept();
    expect(await needs()).toEqual([{ kind: 'person_held', tone: 'warn', memberId: MEMBER, memberLabel: expect.anything(), projectId: 'proj_2', projectName: expect.any(String), since: first!.first_refused_at, latestAt: first!.last_refused_at }] as never);
    expect(await refuse()).toEqual(answered);
    expect(kept()).toEqual([first!]);
    aged(2 * 3_600_000);
    expect(await refuse()).toEqual(answered);
    expect(kept()).toMatchObject([{ first_refused_at: Number(first!.first_refused_at) - 2 * 3_600_000, last_refused_at: expect.any(Number) }]);
    expect(Number(kept()[0]!.last_refused_at)).toBeGreaterThanOrEqual(Number(first!.last_refused_at));

    // A member neither reads it nor dismisses it, and nothing they may read moves with it.
    expect([(await call(MEMBER, '/api/attention', 'GET')).status, (await call(MEMBER, DISMISS, 'POST')).status, (await needs()).length]).toEqual([403, 403, 1]);

    // Dismissed, it stays away while the refusals go on, and comes back only after a week without one.
    expect(await call(ADMIN, DISMISS, 'POST')).toEqual({ status: 200, body: { dismissed: true } });
    aged(6 * day);
    expect([await refuse(), await needs()]).toEqual([answered, []]);
    expect(kept()).toMatchObject([{ dismissed_by: ADMIN }]);
    aged(7 * day + hour);
    expect([await refuse(), (await needs()).length]).toEqual([answered, 1]);
    // A refusal within the hour after the one written is not written, so the week counts from the end of that hour.
    for (const [ms, items] of [[7 * day, 1], [hour, 0]] as const) {
      aged(ms);
      await pruneHeldPeople(r.db, Date.now(), 10);
      expect([(await needs()).length, kept().length]).toEqual([items, items]);
    }

    // Archived, a Project needs nobody added; back again, it does until the person is in it or gone.
    for (const [archived, items] of [[1, 0], [null, 1]] as const) {
      r.sqlite.run("UPDATE projects SET archived_at=? WHERE project_id='proj_2'", [archived]);
      expect([await refuse(), kept().length, (await needs()).length]).toEqual([answered, items, items]);
    }
    expect((await call(ADMIN, PLACE, 'PUT')).status).toBe(200);
    expect([kept(), await needs()]).toEqual([[], []]);
    expect(JSON.parse((await refuse()).body)).toMatchObject({ persisted: true, projectId: 'proj_2' });
    r.sqlite.run('INSERT INTO project_held_people(member_id,project_id,first_refused_at,last_refused_at) VALUES(?,?,?,?)', [MEMBER, 'proj_1', Date.now(), Date.now()]);
    expect([(await needs()).length, (await call(ADMIN, `/api/members/${MEMBER}/revoke`, 'POST')).status, kept()]).toEqual([1, 200, []]);
  });

  it('taken by another Project while its answer is made is recorded as one held all along', async () => {
    for (const asked of [true, false]) {
      const r = await rig({ deferring: true }), seen = new Set<unknown>();
      for (let calls = 0, inside = true; inside; calls += 1) {
        const ask = async (db: RelationalStore) => json(await r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote: `https://github.com/acme/late-${calls}`, asked }, db as never));
        const raced = await interleaveAt(r.env.MYCO_DB, ask, async () => r.sqlite.run("INSERT OR IGNORE INTO project_remotes(remote,project_id,first_seen_at) VALUES(?,'proj_2',1)", [`github.com/acme/late-${calls}`]), calls);
        await r.settled();
        expect({ asked, calls, held: r.held() }).toEqual({ asked, calls, held: asked && raced.results[0].code === 'repository_held' ? [{ person: MEMBER, project: 'proj_2' }] : [] });
        r.sqlite.run('DELETE FROM project_held_people');
        seen.add(raced.results[0].code);
        inside = raced.inside;
      }
      expect(seen).toContain('repository_held');
    }
  });

  it('held from a person is read again by an open page when their name, their role or the Project’s name or state changes', async () => {
    const r = await rig(), mark = async () => ((await json(await r.browse(ADMIN, '/api/work/now', undefined, 'GET'))).marks as { attention: string }).attention;
    r.sqlite.run('UPDATE deployment_ownership SET member_id=?', [ADMIN]);
    r.sqlite.run('INSERT INTO project_held_people(member_id,project_id,first_refused_at,last_refused_at) VALUES(?,?,?,?)', [MEMBER, 'proj_2', Date.now(), Date.now()]);
    for (const [path, body, method, moves] of [['projects/proj_2', { name: 'Atlas' }, 'PATCH', true], ['projects/proj_2/archive', {}, 'POST', true], ['projects/proj_2/unarchive', {}, 'POST', true],
      ['projects/proj_1', { name: 'Other' }, 'PATCH', false], [`members/${MEMBER}/role`, { role: 'admin', expected_revision: '0' }, 'POST', true]] as const) {
      const before = await mark(), { status } = await r.browse(ADMIN, `/api/${path}`, body, method);
      expect({ path, status, moved: await mark() !== before }).toEqual({ path, status: 200, moved: moves });
    }
    const before = await mark();
    expect([await nameFromLogin(r.db, MEMBER, MEMBER_SUB, 'lin'), await mark() !== before]).toEqual(['lin', true]);
  });

  it('is placed by no credential bound to another Project, which is told nothing of who holds it', async () => {
    const r = await rig();
    await r.join(MEMBER, 'proj_1');
    r.bind();
    r.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/held','proj_2',1),('github.com/acme/own','proj_1',1)");
    const before = r.placed(), asks = [['https://github.com/acme/held', undefined], [REMOTE, undefined], [REMOTE, 'proj_2']] as const, answers = [];
    for (const [remote, projectId] of asks) answers.push(await json(await r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote, projectId })));
    expect(answers).toEqual(Array(3).fill(answers[0]));
    expect(answers[0]).toMatchObject({ persisted: false, code: 'no_project', reason: expect.not.stringContaining('connected') });
    for (const ask of [{ remote: 'https://github.com/acme/own' }, { remote: REMOTE, projectId: 'proj_1' }])
      expect(await json(await r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', ...ask }))).toMatchObject({ persisted: true, projectId: 'proj_1', created: false });
    expect(r.placed()).toEqual(before);
  });

  it('is bound by an explicit join to the Project it names, and stays where it was once held', async () => {
    const r = await rig(), join = (projectId: string) => r.send(MEMBER, '/members/projects/resolve', { rootKey: ROOT, label: 'engine', remote: REMOTE, projectId }, r.db);
    for (const [revision, projectId] of ['proj_1', 'proj_2'].entries()) {
      await r.join(MEMBER, projectId, revision);
      expect(await json(await join(projectId))).toMatchObject({ persisted: true, projectId, created: false });
      expect(r.rows('SELECT remote, project_id, bound_by FROM project_remotes')).toEqual([{ remote: ADDRESS, project_id: 'proj_1', bound_by: MEMBER }]);
    }
  });

  it('raced for by two people has one creator, and the other is told it is held and joins nothing', async () => {
    for (const open of [false, true]) {
      const r = await rig(), address = (run: number) => `github.com/acme/raced-${run}`;
      r.sqlite.run('UPDATE members SET role=?', [open ? 'admin' : 'member']);
      const asks = (person: typeof ADMIN | typeof MEMBER, path: string) => (run: number) => async (db: RelationalStore) =>
        json(await r.send(person, path, { name: 'engine', label: 'engine', rootKey: ROOT, remote: `https://${address(run)}` }, db as never));
      for (const path of ['/members/projects', '/members/projects/resolve']) {
        const offset = path.endsWith('resolve') ? 1_000 : 0;
        await sweep(r.env.MYCO_DB, {
          left: run => asks(ADMIN, path)(run + offset), right: run => asks(MEMBER, path)(run + offset),
          after: async (run, answers, at) => {
            const [project, ...others] = r.rows('SELECT project_id AS id, bound_by AS by FROM project_remotes WHERE remote=?', address(run + offset));
            const created = answers.filter(answer => answer.created === true), lost = answers.filter(answer => answer.created !== true);
            expect({ at, others, created, lost }).toEqual({ at, others: [], created: [expect.objectContaining({ projectId: project!.id })],
              lost: [open ? { persisted: true, projectId: project!.id, name: 'engine', created: false } : held] });
            expect({ at, members: r.rows('SELECT member_id AS id FROM project_memberships WHERE project_id=?', project!.id as string) }).toEqual({ at, members: [{ id: project!.by }] });
          },
        });
      }
      // Each loser created nothing under another address either.
      expect(r.rows('SELECT p.project_id FROM projects p LEFT JOIN project_remotes r ON r.project_id=p.project_id WHERE r.remote IS NULL').length).toBe(2);
    }
  });

  it('raced for by a join that names a Project and by a new Project goes to one, and the join that lost it is told so', async () => {
    const r = await rig(), address = (run: number) => `github.com/acme/named-${run}`;
    await r.join(MEMBER, 'proj_1');
    const ask = (person: typeof ADMIN | typeof MEMBER, path: string, projectId?: string) => (run: number) => async (db: RelationalStore) =>
      json(await r.send(person, path, { name: 'engine', label: 'engine', rootKey: ROOT, remote: `https://${address(run)}`, projectId }, db as never));
    const won = new Set<boolean>();
    await sweep(r.env.MYCO_DB, {
      left: ask(MEMBER, '/members/projects/resolve', 'proj_1'), right: ask(ADMIN, '/members/projects'),
      after: async (run, answers, at) => {
        const joined = answers.find(answer => answer.projectId === 'proj_1');
        const holders = r.rows('SELECT project_id AS id FROM project_remotes WHERE remote=?', address(run)).map(row => row.id);
        expect({ at, count: holders.length, named: holders[0] === 'proj_1' }).toEqual({ at, count: 1, named: joined !== undefined });
        won.add(joined !== undefined);
      },
    });
    expect([...won].sort()).toEqual([false, true]);
  });

  it('and another, asked for at once by one person, each have their Project', async () => {
    const r = await rig(), ask = (side: string) => (run: number) => async (db: RelationalStore) => json(await r.send(MEMBER, '/members/projects', { name: side, remote: `https://github.com/acme/${side}-${run}` }, db as never));
    await sweep(r.env.MYCO_DB, { left: ask('left'), right: ask('right'), after: async (_run, answers, at) => {
      expect({ at, created: answers.map(answer => answer.created) }).toEqual({ at, created: [true, true] });
    } });
    const [{ revision, joined }] = r.rows('SELECT membership_revision AS revision, (SELECT COUNT(*) FROM project_memberships WHERE member_id=m.id) AS joined FROM members m WHERE id=?', MEMBER) as [{ revision: number; joined: number }];
    expect(revision).toBe(joined);
  });
});

describe('attribution', () => {
  it('resolves a member for every row a member wrote, through the credential that wrote it', async () => {
    // `events.token_id` is the durable attribution key and credentials are never
    // deleted, so the member behind any row is a join rather than a guess. Revoking a
    // credential must not break that: revocation ends what a credential can do, not
    // the record of what it did.
    const r = await rig();
    await r.join(MEMBER, 'proj_1');
    const second = await issueMemberToken(r.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    expect((await json(await worker.fetch(post(r.token, 'proj_1', 20), { ...r.env, MYCO_DB: r.db }))).persisted).toBe(true);
    expect((await json(await worker.fetch(post(second.token, 'proj_1', 21, 'sess_2'), { ...r.env, MYCO_DB: r.db }))).persisted).toBe(true);
    r.sqlite.query(`UPDATE member_credentials SET revoked_at = ? WHERE id = ?`).run(Date.now(), second.tokenId);

    const rows = r.sqlite.query(`
      SELECT e.event_id, c.member_id
        FROM events e LEFT JOIN member_credentials c ON c.id = e.token_id
       ORDER BY e.event_id`).all() as Array<{ event_id: string; member_id: string | null }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.member_id !== null)).toBe(true);
    expect(rows.map((x) => x.member_id).sort()).toEqual(['mem_machine_1', 'mem_machine_2']);
  });
});
