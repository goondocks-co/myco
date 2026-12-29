import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { ENROLLMENT_TTL_MS, issueEnrollmentAuthority, revokeEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { joinMember } from '@myco-server-worker/auth/join.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { SHARING_TERMS_LEAF, SHARING_TERMS_MAX_CHARS, SHARING_TEXT } from '@goondocks/myco-shared/sharing';
import { acceptOf } from '../helpers/accepting.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, asOwnerPut, OWNER_ENV, ownerCookie, MEMBER_SUB, seedMemberRoleAccount } from './helpers/owner.js';
import { seedProjects } from './helpers/projects.js';
import { createIngestThrottle } from './helpers/throttle.js';

type Json = Record<string, any>;
const ADMIN = 'mem_machine_1', TEAMMATE = 'mem_machine_2';

async function rig() {
  const e = sqliteEnv();
  e.sqlite.run(`UPDATE deployment_ownership SET member_id = '${ADMIN}', revision = 1 WHERE id = 1`);
  await seedProjects(e.db, 'proj_a', 'proj_b', 'proj_c');
  const env = { ...e.env, ...OWNER_ENV };
  const post = async (path: string, body: unknown): Promise<Json> =>
    (await worker.fetch(new Request(`https://s${path}`, { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json' }, body: JSON.stringify(body) }), env)).json() as Promise<Json>;
  const mint = async (body: Json) => { const res = await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', body), env); return { status: res.status, body: await res.json() as Json }; };
  const setTerms = async (value: unknown) => (await worker.fetch(await asOwnerPut(e.db, `/api/settings/${SHARING_TERMS_LEAF}`, { value }), env)).status;
  const archive = (id: string) => e.sqlite.run('UPDATE projects SET archived_at = 1 WHERE project_id = ?', [id]);
  const memberships = (memberId: string) => e.sqlite.query('SELECT project_id FROM project_memberships WHERE member_id = ? ORDER BY project_id').all(memberId).map((row: any) => row.project_id);
  const unspent = (id: string) => (e.sqlite.query('SELECT used_at FROM enrollment_authorities WHERE id = ?').get(id) as { used_at: number | null }).used_at === null;
  return { e, env, post, mint, setTerms, archive, memberships, unspent, get: async (path: string) => (await worker.fetch(await asOwner(e.db, path), env)).json() as Promise<Json> };
}

describe('an invitation that names projects', () => {
  it('puts the person in those projects as they join, leaves out one archived since, and keeps what they accepted', async () => {
    const r = await rig();
    const { status, body: invited } = await r.mint({ role: 'member', projects: ['proj_a', 'proj_b', 'proj_a'] });
    expect(status).toBe(201);
    expect((await r.get('/api/enrollment')).invitations[0].projects.map((project: Json) => project.projectId)).toEqual(['proj_a', 'proj_b']);
    r.archive('proj_b');
    const shown = await r.post('/members/invitation', { key: invited.key });
    const [name] = shown.projects;
    expect(shown).toEqual({ open: true, for: 'person', role: 'member', projects: [expect.any(String)], text: SHARING_TEXT, terms: null, accept: expect.any(String) });
    const joined = await r.post('/members/join', { key: invited.key, machineId: 'machine_new', accepted: shown.accept });
    expect(joined).toMatchObject({ joined: true, role: 'member' });
    expect(r.memberships(joined.memberId)).toEqual(['proj_a']);
    expect(r.e.sqlite.query('SELECT via, actor_id FROM project_membership_history WHERE member_id = ?').all(joined.memberId)).toEqual([{ via: 'invite', actor_id: ADMIN }]);
    const person = (await r.get('/api/members')).members.find((member: Json) => member.id === joined.memberId);
    expect(person.acceptedAt).toBe(person.createdAt);
    const kept = r.e.sqlite.query('SELECT accepted FROM members WHERE id = ?').get(joined.memberId) as { accepted: string };
    expect(JSON.parse(kept.accepted)).toEqual({ role: 'member', text: SHARING_TEXT, terms: null, projects: [name] });
  });

  it('lets the person leave a project it put them in, and a new one joins them to it again', async () => {
    const r = await rig();
    const join = async (machineId: string) => {
      const { body: invited } = await r.mint({ projects: ['proj_a', 'proj_b'] });
      return { id: invited.id, answer: await r.post('/members/join', { key: invited.key, machineId, accepted: await acceptOf(r.e.db, invited.key) }) };
    };
    const { answer: first } = await join('machine_new');
    r.e.sqlite.run("UPDATE members SET github_id = '770009' WHERE id = ?", [first.memberId]);
    const left = await worker.fetch(new Request('https://s/api/projects/proj_a/membership', { method: 'DELETE', body: JSON.stringify({ startRevision: 1 }),
      headers: { cookie: await ownerCookie(r.e.db, Date.now(), '770009'), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' } }), r.env);
    expect({ status: left.status, still: r.memberships(first.memberId) }).toEqual({ status: 200, still: ['proj_b'] });
    // Their computer stays theirs, so an invitation for someone new is not spent on it; on another computer it is good.
    const same = await join('machine_new');
    expect({ code: same.answer.code, unspent: r.unspent(same.id) }).toEqual({ code: 'identity_claimed', unspent: true });
    const { answer: again } = await join('machine_other');
    expect(again).toMatchObject({ joined: true });
    expect(r.memberships(again.memberId)).toEqual(['proj_a', 'proj_b']);
  });

  it('gives a raced link to one machine, with one member and its memberships once', async () => {
    const r = await rig();
    const { body: invited } = await r.mint({ projects: ['proj_a', 'proj_b'] });
    const accepted = await acceptOf(r.e.db, invited.key);
    const answers = await Promise.all(['machine_x', 'machine_y'].map(machineId => r.post('/members/join', { key: invited.key, machineId, accepted })));
    expect(answers.map(answer => answer.joined).sort()).toEqual([false, true]);
    expect(answers.find(answer => !answer.joined)!.code).toBe('enrollment_used');
    expect(r.e.sqlite.query("SELECT COUNT(*) c FROM project_memberships WHERE project_id IN ('proj_a','proj_b') AND member_id NOT LIKE 'mem_machine_%'").get()).toEqual({ c: 2 });
  });

  it('is refused for a project that takes nobody new, an administrator, a machine link and a sandbox code', async () => {
    const r = await rig();
    r.archive('proj_c');
    const refused = await Promise.all([{ projects: ['proj_c'] }, { projects: ['proj_nowhere'] }, { projects: ['proj_a'], role: 'admin' }, { projects: ['proj_a'], memberId: TEAMMATE },
      { projects: ['proj_a'], projectId: 'proj_a' }, { projects: 'proj_a' }].map(r.mint));
    expect(refused.map(answer => answer.status)).toEqual([409, 409, 400, 400, 400, 400]);
    // The operator's own code puts nobody in a project, so it may name none.
    await expect(issueEnrollmentAuthority(r.e.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member', projects: ['proj_a'] })).rejects.toThrow();
  });

  it('opens nothing once whoever made it is no longer an administrator', async () => {
    const r = await rig();
    r.e.sqlite.run(`UPDATE members SET role = 'admin' WHERE id = '${TEAMMATE}'`);
    const invited = await issueEnrollmentAuthority(r.e.db, Date.now(), { issuer: { kind: 'member', memberId: TEAMMATE }, role: 'member', projects: ['proj_a'] });
    const accepted = await acceptOf(r.e.db, invited.key);
    await revokeMember(r.e.db, TEAMMATE, ADMIN, Date.now());
    expect(await r.post('/members/invitation', { key: invited.key })).toMatchObject({ open: false, code: 'enrollment_revoked' });
    expect(await r.post('/members/join', { key: invited.key, machineId: 'machine_new', accepted })).toMatchObject({ joined: false, code: 'enrollment_revoked' });
  });
});

describe('what a new person accepts', () => {
  it('stands for one invitation: no other is opened by it, one for an administrator least of all', async () => {
    const r = await rig();
    const [first, second, administrator] = await Promise.all([{ projects: ['proj_a'] }, { projects: ['proj_a'] }, { role: 'admin' }].map(async body => (await r.mint(body)).body));
    const plain = (await r.mint({})).body;
    for (const [shown, opened] of [[first, second], [plain, administrator]]) {
      expect(await r.post('/members/join', { key: opened!.key, machineId: 'machine_new', accepted: await acceptOf(r.e.db, shown!.key) })).toMatchObject({ joined: false, code: 'sharing_changed' });
      expect(r.unspent(opened!.id)).toBe(true);
    }
  });

  it('refuses to join without it, or once the terms or the projects changed, and leaves the invitation unspent', async () => {
    const r = await rig();
    const { body: invited } = await r.mint({ projects: ['proj_a', 'proj_b'] });
    const join = (accepted?: string) => r.post('/members/join', { key: invited.key, machineId: 'machine_new', accepted });
    const none = await join();
    expect(none).toMatchObject({ joined: false, code: 'sharing_unaccepted' });
    expect(none.reason).toContain('myco update');
    for (const change of [() => r.setTerms('  Ask Dana first.  '), () => r.setTerms('https://example.com/terms'),
      async () => { r.e.sqlite.run("UPDATE projects SET name = 'Renamed' WHERE project_id = 'proj_a'"); }, async () => { r.archive('proj_b'); },
      // Another project of the same name in its place reads the same and is not the same.
      async () => { r.archive('proj_a'); r.e.sqlite.run("UPDATE projects SET name = 'Renamed', archived_at = NULL WHERE project_id = 'proj_b'"); }]) {
      const before = await acceptOf(r.e.db, invited.key);
      await change();
      expect(await join(before)).toMatchObject({ joined: false, code: 'sharing_changed' });
    }
    expect({ unspent: r.unspent(invited.id), members: r.e.sqlite.query('SELECT COUNT(*) c FROM members WHERE accepted_at IS NOT NULL').get() }).toEqual({ unspent: true, members: { c: 0 } });
    const now = await r.post('/members/invitation', { key: invited.key });
    expect(now.terms).toBe('https://example.com/terms');
    expect(await join(now.accept)).toMatchObject({ joined: true });
  });

  it('refuses a change that lands after the invitation was read and before the join commits', async () => {
    const r = await rig();
    const { body: invited } = await r.mint({ projects: ['proj_a', 'proj_b'] });
    const accepted = await acceptOf(r.e.db, invited.key);
    const batch = r.e.db.batch.bind(r.e.db);
    let raced = false;
    const db = Object.assign(Object.create(r.e.db), { // The join commits its statements together; every read before it goes alone.
      batch: (...args: Parameters<typeof batch>) => { if (args[0].length > 1 && !raced) { raced = true; r.archive('proj_b'); } return batch(...args); } });
    expect(await joinMember({ db, now: Date.now() }, { key: invited.key, machineId: 'machine_new', accepted })).toMatchObject({ joined: false, code: 'sharing_changed' });
    expect({ raced, unspent: r.unspent(invited.id) }).toEqual({ raced: true, unspent: true });
  });

  it('asks nothing of a member adding a machine', async () => {
    const r = await rig();
    const { body: link } = await r.mint({ memberId: TEAMMATE });
    expect(await r.post('/members/invitation', { key: link.key })).toEqual({ open: true, for: 'machine' });
    expect(await r.post('/members/join', { key: link.key, machineId: 'machine_new' })).toMatchObject({ joined: true, memberId: TEAMMATE });
  });
});

describe('reading an invitation', () => {
  it('tells the holder of a key that opens nothing only which kind it is, as joining does', async () => {
    const r = await rig(), now = Date.now(), invite = { issuer: { kind: 'member', memberId: ADMIN }, role: 'member', projects: ['proj_a'] } as const;
    const used = await issueEnrollmentAuthority(r.e.db, now, invite), withdrawn = await issueEnrollmentAuthority(r.e.db, now, invite);
    await r.post('/members/join', { key: used.key, machineId: 'machine_used', accepted: await acceptOf(r.e.db, used.key) });
    await revokeEnrollmentAuthority(r.e.db, withdrawn.id, now, ADMIN);
    const expired = await issueEnrollmentAuthority(r.e.db, now - ENROLLMENT_TTL_MS * 2, invite);
    const sandbox = await issueEnrollmentAuthority(r.e.db, now, { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: ADMIN });
    for (const [key, code] of [['n'.repeat(43), 'enrollment_unknown'], [used.key, 'enrollment_used'], [expired.key, 'enrollment_expired'], [withdrawn.key, 'enrollment_revoked'], [sandbox.key, 'enrollment_unknown']] as const) {
      const read = await r.post('/members/invitation', { key });
      const joining = await r.post('/members/join', { key, machineId: 'machine_new' });
      expect(read).toEqual({ open: false, code, reason: joining.reason });
      expect(joining.code).toBe(code);
      expect(read.reason).not.toContain(key);
    }
  });

  it('is counted against the source with joining, before the key is looked at', async () => {
    const r = await rig();
    r.env.SOURCE_LIMIT = createIngestThrottle(1, 60_000, 100, () => 0);
    expect(await r.post('/members/invitation', { key: 'n'.repeat(43) })).toMatchObject({ open: false });
    expect(await r.post('/members/invitation', { key: 'n'.repeat(43) })).toEqual({ error: 'rate limited' });
  });
});

describe('a server’s own terms', () => {
  it('are set by an administrator within their length, read by every member, and cleared', async () => {
    const r = await rig();
    seedMemberRoleAccount(r.e.sqlite);
    const asMember = async (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://s${path}`, { ...init, headers: { cookie: await ownerCookie(r.e.db, Date.now(), MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' } }), r.env);
    expect(await r.setTerms('x'.repeat(SHARING_TERMS_MAX_CHARS + 1))).toBe(400);
    expect(await r.setTerms('😀'.repeat(SHARING_TERMS_MAX_CHARS / 2))).toBe(200);
    for (const hidden of ['\u001b[31mred', 'red\u009b31m', 'shown\rhidden', 'https://trusted.example/\u202emoc.live', 'a\u2066b']) expect(await r.setTerms(hidden)).toBe(400);
    expect(await r.setTerms('One:\r\n\tא\u200dtwo\n')).toBe(200);
    expect(await r.setTerms('Client work stays off this server.')).toBe(200);
    expect(await (await asMember('/api/sharing')).json()).toEqual({ text: SHARING_TEXT, terms: 'Client work stays off this server.' });
    expect((await asMember(`/api/settings/${SHARING_TERMS_LEAF}`, { method: 'PUT', body: JSON.stringify({ value: 'mine' }) })).status).toBe(403);
    expect(await r.setTerms('  ')).toBe(200);
    expect((await r.get('/api/sharing')).terms).toBeNull();
  });
});
