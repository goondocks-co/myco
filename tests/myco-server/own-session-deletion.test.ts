/** Who may delete a session: an administrator any, and a member one that is theirs alone. */
import { describe, expect, it } from 'bun:test';
import type { Database } from 'bun:sqlite';
import worker from '@myco-server-worker/index.js';
import { advanceSessionDeletions } from '@myco-server-worker/db/sessions/deletion.js';
import { EARLIER_PLANS_STEP } from '@myco-server-worker/db/schema-steps-plan-contributors.js';
import { ingestEvent } from './helpers/capture.js';
import { count, envelope, memberPost, publishFixture, sqliteEnv, uuid } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { LINKED_SUB, MEMBER_PRINCIPAL, MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

const ME = MEMBER_PRINCIPAL.id;
const PLAN = uuid(50);
const SESSION = '/api/projects/proj_1/sessions';
const OWN = '/api/projects/proj_1/own-sessions/deletion';
type Json = Record<string, any>;

/** A session `mine` of a member who is no administrator, with a plan, beside a session `theirs` of somebody else, an administrator. */
async function rig(onSql?: (sql: string, sqlite: Database) => void) {
  const now = Date.now();
  const e = sqliteEnv({ onSql });
  seedMemberRoleAccount(e.sqlite);
  const me = await issueMemberToken(e.serverEnv.db, { memberId: ME, machineId: 'machine_2' }, now);
  const other = await issueMemberToken(e.serverEnv.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  for (const [machine, member] of [['machine_1', 'mem_machine_1'], ['machine_2', ME]]) e.sqlite.run('INSERT INTO machine_claims (machine_id,member_id,claimed_at) VALUES (?,?,1)', [machine!, member!]);
  let next = 100;
  const send = (who: 'me' | 'other', sessionId: string, kind: string, payload: Json, createdAt = now + next + 1) => ingestEvent(e.serverEnv.db,
    { projectId: 'proj_1', machineId: who === 'me' ? 'machine_2' : 'machine_1', tokenId: (who === 'me' ? me : other).tokenId, bodyBytes: 10, now },
    envelope({ sessionId, eventId: uuid(next += 1), kind, payload, createdAt }));
  const plan = (who: 'me' | 'other', sessionId: string, content: string, planKey = PLAN) => send(who, sessionId, 'plan', { planKey, content, status: 'active', tags: ['plan'] });
  for (const [who, session] of [['me', 'mine'], ['other', 'theirs']] as const) {
    await send(who, session, 'session.start', { agent: 'claude-code', startedAt: now });
    await send(who, session, 'prompt', { promptId: uuid(next += 1), text: 'hello', origin: 'user' });
  }
  await plan('me', 'mine', '# mine');
  const whole = async (sub: string, path: string, body?: unknown) => {
    const res = await worker.fetch(new Request(`https://s${path}`, { method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: await ownerCookie(e.serverEnv.db, Date.now(), sub), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' } }), { ...e.env, ...OWNER_ENV });
    return { status: res.status, headers: [...res.headers].filter(([name]) => name !== 'date'), body: await res.text() };
  };
  const ask = async (sub: string, path: string, body?: unknown) => {
    const answer = await whole(sub, path, body);
    return { status: answer.status, body: JSON.parse(answer.body) as Json };
  };
  const row = (sql: string, ...values: (string | number)[]) => { e.sqlite.query(sql).run(...values); };
  return { ...e, me, other, send, plan, ask, whole, row, now,
    remove: (sub: string, session: string) => ask(sub, `${SESSION}/${session}/tombstone`, {}),
    offer: async (sub: string, session: string) => (await ask(sub, `${SESSION}/${session}`)).body.deletion,
    transcript: (token: string, machine: string, role = 'primary') => row(`INSERT INTO transcripts (project_id,transcript_id,session_id,machine_id,role,size,first_received_at,last_received_at,token_id,prompt_identity_scheme)
      VALUES ('proj_1',?,'mine',?,?,0,1,1,?,'offset-v1')`, `tx-${next += 1}`, machine, role, token),
    attachment: (token: string) => row(`INSERT INTO attachments (project_id,attachment_id,session_id,event_id,blob_key,media_type,byte_size,created_at,token_id,received_at)
      VALUES ('proj_1',?,'mine','e',?,'image/png',1,1,?,1)`, `att-${next += 1}`, 'c'.repeat(64), token),
  };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const REFUSED = { status: 403, body: { error: 'not_admin' } };

describe('a session is a member\'s alone', () => {
  const others: Record<string, (r: Rig) => unknown> = {
    'its first credential is somebody else\'s': r => r.row("UPDATE sessions SET created_by_token_id=? WHERE session_id='mine'", r.other.tokenId),
    'its first credential is unknown': r => r.row("UPDATE sessions SET created_by_token_id='gone' WHERE session_id='mine'"),
    'its machine is unknown': r => r.row("UPDATE sessions SET machine_id=NULL WHERE session_id='mine'"),
    'somebody else has a credential on its machine': r => r.row(`INSERT INTO member_credentials (purpose,id,member_id,machine_id,token_hash,issued_at,expires_at,lineage_root,lineage_started_at)
      VALUES ('person','old','mem_machine_1','machine_2','old',1,2,'old',1)`),
    'a transcript came by another credential': r => r.transcript(r.other.tokenId, 'machine_2'),
    'a helper agent\'s transcript came from another machine': r => r.transcript(r.me.tokenId, 'machine_1', 'subagent'),
    'an attachment came by another credential': r => r.attachment(r.other.tokenId),
    'somebody else reported what it made': r => r.row(`INSERT INTO session_artifacts (project_id,id,session_id,kind,artifact_id,url,author,reported_at)
      VALUES ('proj_1','a','mine','pr','1','https://example.com/1','mem_machine_1',1)`),
    'somebody else\'s session wrote its plan last': r => r.plan('other', 'theirs', '# theirs'),
    'somebody else changed its plan\'s status': r => r.ask(LINKED_SUB, `${SESSION}/mine/plans/${PLAN}/status`, { status: 'completed' }),
    'somebody else changed its plan\'s status before the member wrote it again': async r => {
      await r.ask(LINKED_SUB, `${SESSION}/mine/plans/${PLAN}/status`, { status: 'completed' });
      await r.send('me', 'mine', 'plan', { planKey: PLAN, content: '# mine again' }, r.now + 60_000);
    },
    'somebody else changed its plan\'s status before Myco settled it': async r => {
      await r.ask(LINKED_SUB, `${SESSION}/mine/plans/${PLAN}/status`, { status: 'in_progress' }); r.row("UPDATE plans SET updated_by='curation'");
    },
    'somebody else\'s session wrote its plan before the member wrote it again': async r => {
      await r.plan('other', 'theirs', '# theirs'); await r.plan('me', 'mine', '# mine again');
    },
    'its plan is older than the record of who worked on it': r => r.sqlite.run(EARLIER_PLANS_STEP.statements[0]!),
    'somebody else\'s session wrote its plan with an earlier time': r => r.send('other', 'theirs', 'plan', { planKey: PLAN, content: '# theirs' }, r.now),
  };
  for (const [part, add] of Object.entries(others)) it(`not where ${part}`, async () => {
    const r = await rig();
    expect(await r.offer(MEMBER_SUB, 'mine')).toMatchObject({ by: 'you' });
    await add(r);
    expect(await r.offer(MEMBER_SUB, 'mine')).toEqual({ by: 'administrator' });
    expect(await r.remove(MEMBER_SUB, 'mine')).toMatchObject(REFUSED);
    expect(count(r.sqlite, 'session_tombstones')).toBe(0);
    expect((await r.remove(LINKED_SUB, 'mine')).status).toBe(202);
  });

  it('where every part is theirs, whichever of their sessions and machines it came through and however Myco settled its plan', async () => {
    const r = await rig();
    await r.send('me', 'second', 'session.start', { agent: 'claude-code', startedAt: r.now });
    await r.plan('me', 'second', '# from my other session');
    await publishFixture(r);
    r.transcript(r.me.tokenId, 'machine_2', 'subagent');
    r.attachment(r.me.tokenId);
    r.row("UPDATE plans SET updated_by='curation'");
    r.row("INSERT INTO agents (id,name,created_at) VALUES ('a','a',1)");
    r.row(`INSERT INTO spores (project_id,id,agent_id,session_id,observation_type,status,content,created_at) VALUES ('proj_1','sp','a','mine','gotcha','active','kept',1)`);
    const offer = { by: 'you', contents: { subagents: 1, plans: 1, attachments: 1, spores: 1 } };
    expect(await r.offer(MEMBER_SUB, 'mine')).toEqual(offer);
    expect(await r.offer(LINKED_SUB, 'mine')).toEqual(offer);
    expect(await r.remove(MEMBER_SUB, 'mine')).toMatchObject({ status: 202, body: { persisted: true } });
    expect((await r.remove(MEMBER_SUB, 'mine')).status).toBe(202);
    expect((await r.ask(MEMBER_SUB, `${SESSION}/mine`)).status).toBe(404);
    expect(count(r.sqlite, 'spores')).toBe(1);
  });

  it('answers alike for somebody else\'s session, one an administrator deleted and one that was never there', async () => {
    const r = await rig();
    expect(await r.offer(MEMBER_SUB, 'theirs')).toBeNull();
    const refusal = await r.remove(MEMBER_SUB, 'theirs');
    expect(refusal).toMatchObject(REFUSED);
    await r.remove(LINKED_SUB, 'mine');
    for (const session of ['mine', 'never-here']) expect(await r.remove(MEMBER_SUB, session)).toEqual(refusal);
    expect(count(r.sqlite, 'session_tombstones')).toBe(1);
  });

  it('and a person outside the Project gets one answer for every session of it, their own too', async () => {
    const r = await rig();
    for (const [session, machine, token] of [['mine_p2', 'machine_2', r.me.tokenId], ['theirs_p2', 'machine_1', r.other.tokenId]] as const)
      r.row(`INSERT INTO sessions (project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES ('proj_2',?,?,?,1,1)`, session, machine, token);
    r.row(`INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
      SELECT m.id,m.membership_revision+1,'proj_2','end','remove',m.id,2,c.start_revision FROM members m JOIN project_memberships c ON c.member_id=m.id AND c.project_id='proj_2' WHERE m.id=?`, ME);
    r.row("DELETE FROM project_memberships WHERE member_id=? AND project_id='proj_2'", ME);
    r.row('UPDATE members SET membership_revision=membership_revision+1 WHERE id=?', ME);
    const [mine, ...others] = await Promise.all(['mine_p2', 'theirs_p2', 'never-here'].map(id => r.whole(MEMBER_SUB, `/api/projects/proj_2/sessions/${id}/tombstone`, {})));
    expect(mine).toMatchObject({ status: 404, body: '{"error":"not_found"}' });
    expect(others).toEqual([mine, mine]);
  });

  it('and no machine\'s credential deletes it', async () => {
    const r = await rig();
    for (const [path, body] of [[`${SESSION}/mine/tombstone`, {}], [OWN, { sessionIds: ['mine'] }]] as const)
      expect((await worker.fetch(memberPost(r.me.token, body, path), { ...r.env, ...OWNER_ENV })).ok).toBe(false);
    expect(count(r.sqlite, 'session_tombstones')).toBe(0);
  });
});

describe('capture that lands as a session is deleted', () => {
  it('refuses the deletion when it comes first, and is refused when it comes after', async () => {
    let first: ((sqlite: Database) => void) | undefined;
    const r = await rig((sql, sqlite) => {
      if (!sql.includes('INTO session_tombstones')) return;
      first?.(sqlite); first = undefined;
    });
    first = sqlite => { sqlite.run("UPDATE sessions SET created_by_token_id=? WHERE session_id='mine'", [r.other.tokenId]); };
    expect(await r.remove(MEMBER_SUB, 'mine')).toMatchObject(REFUSED);
    expect(first).toBeUndefined();
    expect([count(r.sqlite, 'session_tombstones'), count(r.sqlite, 'session_deletion_jobs')]).toEqual([0, 0]);
    r.row("UPDATE sessions SET created_by_token_id=? WHERE session_id='mine'", r.me.tokenId);
    expect((await r.remove(MEMBER_SUB, 'mine')).status).toBe(202);
    expect((await r.ask(LINKED_SUB, `${SESSION}/mine/plans/${PLAN}/status`, { status: 'completed' })).status).toBe(404);
    expect((await r.send('me', 'mine', 'prompt', { promptId: uuid(900), text: 'late', origin: 'user' })).persisted).toBe(false);
  });
});

describe('a plan of a deleted session', () => {
  it('moves whole to the live session that saves it before the cleanup, and is refused a status until then', async () => {
    const r = await rig();
    expect((await r.remove(LINKED_SUB, 'mine')).status).toBe(202);
    const status = (session: string) => r.ask(LINKED_SUB, `${SESSION}/${session}/plans/${PLAN}/status`, { status: 'completed' });
    expect(await status('mine')).toMatchObject({ status: 404 });
    expect(await r.send('other', 'theirs', 'plan', { planKey: PLAN, content: '# Cobalt outline', tags: ['kept'] }, 1)).toMatchObject({ persisted: true, projected: true });
    for (let wake = 0; wake < 100 && (await advanceSessionDeletions(r.db, Date.now())).more; wake += 1) { /* drain */ }
    expect((await r.ask(LINKED_SUB, `/api/projects/proj_1/plans/${PLAN}`)).body).toMatchObject({ plan: { sessionId: 'theirs', content: '# Cobalt outline', tags: ['kept'] } });
    expect((await r.ask(LINKED_SUB, '/api/projects/proj_1/search?q=cobalt&type=plan&mode=fts')).body.hits).toMatchObject([{ id: PLAN }]);
    expect(await r.offer(LINKED_SUB, 'theirs')).toMatchObject({ contents: { plans: 1 } });
    expect((await status('theirs')).status).toBe(200);
  });

  it('keeps what is known of it where another session saves it during the cleanup, though that one is deleted too', async () => {
    let during: ((sqlite: Database) => void) | undefined;
    const r = await rig((sql, sqlite) => { if (sql.includes('DELETE FROM tags')) { during?.(sqlite); during = undefined; } });
    during = sqlite => {
      sqlite.run("UPDATE plans SET session_id='theirs'");
      sqlite.run("INSERT INTO session_tombstones (project_id,session_id,created_at,created_by) VALUES ('proj_1','theirs',1,'admin')");
    };
    expect((await r.remove(LINKED_SUB, 'mine')).status).toBe(202);
    for (let wake = 0; wake < 100 && (await advanceSessionDeletions(r.db, Date.now())).more; wake += 1) { /* drain */ }
    expect(during).toBeUndefined();
    expect(['plans', 'plan_contributors', 'tags'].map(table => count(r.sqlite, table))).toEqual([1, 1, 1]);
  });
});

describe('several sessions at once', () => {
  it('deletes those that are the member\'s alone and counts the others by why, for an administrator too', async () => {
    const r = await rig();
    for (const session of ['second', 'mixed']) await r.send('me', session, 'session.start', { agent: 'claude-code', startedAt: r.now });
    await r.plan('me', 'mixed', '# mixed', uuid(51));
    await r.ask(LINKED_SUB, `${SESSION}/mixed/plans/${uuid(51)}/status`, { status: 'completed' });
    const sessionIds = ['mine', 'second', 'mixed', 'theirs', 'never-here'];
    const query = sessionIds.map(id => `session=${id}`).join('&');
    expect((await r.ask(MEMBER_SUB, `${OWN}?${query}`)).body).toEqual({ own: ['mine', 'second'], shared: 1, absent: 2, contents: { subagents: 0, plans: 1, attachments: 0, spores: 0 } });
    expect(await r.ask(MEMBER_SUB, OWN, { sessionIds })).toEqual({ status: 202, body: { deleted: 2, shared: 1, absent: 2 } });
    expect(await r.ask(LINKED_SUB, OWN, { sessionIds: ['mixed', 'theirs'] })).toEqual({ status: 202, body: { deleted: 1, shared: 1, absent: 0 } });
    expect(r.sqlite.query('SELECT session_id FROM session_tombstones ORDER BY session_id').all()).toEqual([{ session_id: 'mine' }, { session_id: 'second' }, { session_id: 'theirs' }]);
  });

  it('refuses a request that names none, or more than one request may, before deleting any', async () => {
    const r = await rig();
    for (const sessionIds of [[], [''], ['mine', ...Array.from({ length: 20 }, (_, i) => `s${i}`)]]) expect((await r.ask(MEMBER_SUB, OWN, { sessionIds })).status).toBe(400);
    expect(count(r.sqlite, 'session_tombstones')).toBe(0);
  });
});
