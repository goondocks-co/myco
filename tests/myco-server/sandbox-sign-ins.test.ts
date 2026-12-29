/** What a sandbox's sign-in admits, what it hands its successor, and what ends it. */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { MEMBER_TOKEN_REFRESH_WINDOW_MS } from '@myco-server-worker/auth/tokens.js';
import { changeMemberRole } from '@myco-server-worker/db/identity/ownership.js';
import { changeMembership } from '@myco-server-worker/db/identity/project-memberships.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { envelope, memberPost, sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { changingAtStatement } from './helpers/store-faults.js';

const NOW = Date.now(), OWNER = 'mem_machine_1', SPONSOR = 'mem_machine_2', IN = 'proj_1', OTHER = 'proj_2';
type Answer = Record<string, unknown> & { token: string; tokenId: string };

/** A Deployment with an owner, and a sponsor who is a member of both Projects and of no administration. */
async function rig() {
  const e = sqliteEnv(), { sqlite, db } = e;
  sqlite.run("UPDATE members SET role='member' WHERE id=?", [SPONSOR]);
  sqlite.run('UPDATE deployment_ownership SET member_id=? WHERE id=1', [OWNER]);
  const post = async (path: string, body: unknown, token?: string, projectId = IN): Promise<{ status: number; body: Answer }> => {
    const response = await worker.fetch(token === undefined ? new Request(`https://s${path}`, { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json' }, body: JSON.stringify(body) })
      : memberPost(token, body, path, { [PROJECT_HEADER]: projectId }), e.env);
    return { status: response.status, body: await response.json() as Answer };
  };
  const code = (projectId = IN, memberId = SPONSOR) => issueEnrollmentAuthority(db, NOW, { issuer: { kind: 'operator' }, projectId, memberId });
  const spend = (key: string, forProject?: true, machineId = 'machine_box') => post('/members/join', { key, machineId, forProject, runtimeKind: 'sandbox' });
  const revision = () => (sqlite.query('SELECT membership_revision AS at FROM members WHERE id=?').get(SPONSOR) as { at: number }).at;
  const enter = (projectId: string) => changeMembership(db, { via: 'add', memberId: SPONSOR, actorId: OWNER, projectId, now: NOW, revision: revision() });
  const leave = (projectId: string) => changeMembership(db, { via: 'remove', memberId: SPONSOR, actorId: OWNER, projectId, now: NOW, revision: revision(),
    startRevision: (sqlite.query('SELECT start_revision AS at FROM project_memberships WHERE member_id=? AND project_id=?').get(SPONSOR, projectId) as { at: number }).at });
  /** Lets the credential renew now, as its last days do. */
  const due = (tokenId: string) => sqlite.run('UPDATE member_credentials SET expires_at=? WHERE id=?', [NOW + MEMBER_TOKEN_REFRESH_WINDOW_MS / 2, tokenId]);
  const held = (tokenId: string) => sqlite.query('SELECT purpose,bound_project_id AS project,source_enrollment_id AS source,binding_ended_at IS NOT NULL AS ended FROM member_credentials WHERE id=?').get(tokenId);
  const capture = async ({ token, tokenId }: { token: string; tokenId: string }, projectId = IN) => {
    const { machine } = sqlite.query('SELECT machine_id AS machine FROM member_credentials WHERE id=?').get(tokenId) as { machine: string };
    return (await post('/events', envelope({ eventId: crypto.randomUUID(), sessionId: `s_${machine}`, payload: { promptId: crypto.randomUUID(), text: 'hi', origin: 'user' } }), token, projectId)).body.persisted;
  };
  const list = async (token: string) => (await post('/members/projects/list', {}, token)).body.projects as { projectId: string }[] | undefined;
  /** Connects one repository of the sandbox's machine to each Project, and reads what is left of that. */
  const connect = () => sqlite.run(`INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES ('machine_box','capture.connect_roots','{"aaaaaaaaaaaaaaaa":"${IN}","bbbbbbbbbbbbbbbb":"${OTHER}"}',1,?)`, [OWNER]);
  const connected = () => JSON.parse((sqlite.query("SELECT value FROM machine_settings WHERE leaf='capture.connect_roots'").get() as { value: string }).value) as unknown;
  for (const projectId of [IN, OTHER]) await enter(projectId);
  return { ...e, post, code, spend, enter, leave, due, held, capture, list, connect, connected };
}

describe('a sandbox code', () => {
  it('signs a sandbox in as its sponsor, bound to its one Project, and makes no person, membership or role', async () => {
    const r = await rig(), standing = () => r.sqlite.query('SELECT (SELECT COUNT(*) FROM members) AS people,(SELECT COUNT(*) FROM project_memberships) AS memberships,(SELECT role FROM members WHERE id=?) AS role').get(SPONSOR);
    const before = standing(), issued = await r.code();
    expect((await r.spend(issued.key)).body).toMatchObject({ joined: false, code: 'enrollment_unknown' });
    const { body } = await r.spend(issued.key, true);
    expect(body).toMatchObject({ joined: true, memberId: SPONSOR, projectId: IN });
    expect(r.held(body.tokenId)).toEqual({ purpose: 'sandbox', project: IN, source: issued.id, ended: 0 });
    expect((await r.list(body.token))?.map(({ projectId }) => projectId)).toEqual([IN]);
    expect(standing()).toEqual(before);
  });

  it('spent twice at once signs one sandbox in', async () => {
    const r = await rig(), { key } = await r.code();
    const answers = (await Promise.all(['machine_a', 'machine_b'].map(machine => r.spend(key, true, machine)))).map(({ body }) => body.joined === true ? 'joined' : body.code);
    expect(answers.sort()).toEqual(['enrollment_used', 'joined']);
    expect(r.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get()).toEqual({ n: 1 });
  });

  it('whose sponsor leaves the Project before the spend commits signs nobody in', async () => {
    const r = await rig(), { key } = await r.code(), raced = changingAtStatement(r.db, 'enrollment.joinSpend', () => r.leave(IN));
    const { joinMember } = await import('@myco-server-worker/auth/join.js');
    expect(await joinMember({ db: raced.store, now: NOW }, { key, machineId: 'machine_box', forProject: true })).toMatchObject({ joined: false, code: 'enrollment_revoked' });
    expect({ landed: raced.landed(), credentials: r.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get() }).toEqual({ landed: true, credentials: { n: 0 } });
  });
});

describe('what a successor is issued', () => {
  it('is what its predecessor holds, an ended binding included', async () => {
    const r = await rig(), issued = await r.code(), sandbox = (await r.spend(issued.key, true)).body;
    const person = await issueMemberToken(r.db, { memberId: SPONSOR, machineId: 'machine_p' }, NOW);
    const successors: Answer[] = [];
    for (const { token, tokenId } of [sandbox, person]) {
      r.due(tokenId);
      const { body } = await r.post('/tokens/refresh', {}, token);
      expect(body.refreshed).toBe(true);
      expect(r.held(body.tokenId)).toEqual(r.held(tokenId));
      expect(await r.capture(body)).toBe(true);
      successors.push(body);
    }
    await r.leave(IN);
    const { tokenId } = await issueMemberToken(r.db, { memberId: SPONSOR, machineId: 'machine_box' }, NOW, { predecessorId: successors[0]!.tokenId, lineageRoot: sandbox.tokenId, lineageStartedAt: NOW });
    expect(r.held(tokenId)).toEqual({ purpose: 'sandbox', project: IN, source: issued.id, ended: 1 });
  });
});

describe('the end of a person’s standing in a Project', () => {
  it('ends their sandboxes there, a successor not yet used included, revokes unspent codes and clears connections; coming back revives nothing', async () => {
    const r = await rig(), sandbox = (await r.spend((await r.code()).key, true)).body, elsewhere = (await r.spend((await r.code(OTHER)).key, true, 'machine_else')).body;
    r.due(sandbox.tokenId);
    const banked = (await r.post('/tokens/refresh', {}, sandbox.token)).body, [unspent, kept] = [await r.code(), await r.code(OTHER)];
    r.connect();
    await r.leave(IN);
    await r.enter(IN);
    for (const ended of [sandbox, banked]) {
      expect(r.held(ended.tokenId)).toMatchObject({ ended: 1 });
      for (const path of ['/events', '/members/projects/list']) expect((await r.post(path, {}, ended.token)).body).toMatchObject({ persisted: false, code: 'no_project' });
      expect((await r.post('/tokens/refresh', {}, ended.token)).body).toMatchObject({ refreshed: false, code: 'lineage_expired' });
    }
    // The successor never came into use, so nothing ended the sign-in it was to follow.
    expect(r.sqlite.query('SELECT first_used_at AS used FROM member_credentials WHERE id=?').get(banked.tokenId)).toEqual({ used: null });
    expect(r.sqlite.query('SELECT revoked_at AS revoked FROM member_credentials WHERE id=?').get(sandbox.tokenId)).toEqual({ revoked: null });
    expect((await r.spend(unspent.key, true)).body).toMatchObject({ joined: false, code: 'enrollment_revoked' });
    expect(r.connected()).toEqual({ bbbbbbbbbbbbbbbb: OTHER });
    expect(await r.capture(elsewhere, OTHER)).toBe(true);
    expect((await r.spend(kept.key, true, 'machine_else')).body.joined).toBe(true);
  });

  it('is a demotion’s too, for the Projects an administrator is no member of and for no other', async () => {
    const r = await rig();
    await changeMemberRole(r.db, OWNER, SPONSOR, 'admin', '0', NOW);
    await r.leave(OTHER);
    const [inside, outside] = [(await r.spend((await r.code()).key, true)).body, (await r.spend((await r.code(OTHER)).key, true, 'machine_else')).body];
    expect(await r.capture(outside, OTHER)).toBe(true);
    const unspent = await r.code(OTHER);
    r.connect();
    // A server whose people are still to be placed, with no placement begun, answers as any other.
    r.sqlite.run("UPDATE project_membership_upgrade SET phase='pending'");
    expect(await r.capture(inside, 'proj_absent')).toBe(false);
    await changeMemberRole(r.db, OWNER, SPONSOR, 'member', '1', NOW);
    expect(r.connected()).toEqual({ aaaaaaaaaaaaaaaa: IN });
    expect([r.held(inside.tokenId), r.held(outside.tokenId)]).toMatchObject([{ ended: 0 }, { ended: 1 }]);
    expect(await r.capture(inside)).toBe(true);
    expect(await r.capture(outside, OTHER)).not.toBe(true);
    await r.enter(OTHER);
    expect((await r.spend(unspent.key, true)).body.code).toBe('enrollment_revoked');
  });

  it('is asked at every request, whatever took it', async () => {
    const r = await rig();
    await changeMemberRole(r.db, OWNER, SPONSOR, 'admin', '0', NOW);
    await r.leave(IN);
    const sandbox = (await r.spend((await r.code()).key, true)).body;
    expect((await r.list(sandbox.token))?.map(({ projectId }) => projectId)).toEqual([IN]);
    r.sqlite.run("UPDATE members SET role='member' WHERE id=?", [SPONSOR]);
    expect(r.held(sandbox.tokenId)).toMatchObject({ ended: 0 });
    expect(await r.capture(sandbox)).not.toBe(true);
    expect(await r.list(sandbox.token)).toEqual([]);
  });

  it('arriving as a successor is first used leaves that successor unused', async () => {
    const r = await rig(), sandbox = (await r.spend((await r.code()).key, true)).body;
    r.due(sandbox.tokenId);
    const banked = (await r.post('/tokens/refresh', {}, sandbox.token)).body, raced = changingAtStatement(r.db, 'credential.stampFirstUse', () => r.leave(IN));
    r.env.MYCO_DB = raced.store as never;
    expect(await r.capture(banked)).not.toBe(true);
    r.env.MYCO_DB = r.db as never;
    expect(raced.landed()).toBe(true);
    expect((await r.post('/tokens/refresh', {}, sandbox.token)).body).toMatchObject({ refreshed: false, code: 'lineage_expired' });
  });

  it('refuses a write decided before it and committed after, which stores nothing', async () => {
    const r = await rig(), sandbox = (await r.spend((await r.code()).key, true)).body;
    const raced = changingAtStatement(r.db, 'capture.memberReceipt', () => r.leave(IN));
    r.env.MYCO_DB = raced.store as never;
    expect(await r.capture(sandbox)).not.toBe(true);
    expect({ landed: raced.landed(), events: r.sqlite.query('SELECT COUNT(*) AS n FROM events').get(), sessions: r.sqlite.query('SELECT COUNT(*) AS n FROM sessions').get() }).toEqual({ landed: true, events: { n: 0 }, sessions: { n: 0 } });
  });
});
