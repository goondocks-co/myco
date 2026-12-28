/**
 * The People & machines page's server half: the machines a signed-in member reads and renames, the capture and workers
 * Status shows them, the names members take from GitHub, the Deployment's own member, the recovery status on a
 * Deployment with no producer, and the settings marked retired.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { revokeMachineCredentialsAsMember } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { reportRunnerContact, runnerCredential } from './helpers/worker-principal.js';

import { sqliteEnv } from './helpers/fixtures.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';

const HOUR = 60 * 60 * 1000;

/**
 * Three machines: `m_admin` the admin's (two agents capturing), `m_member`
 * the member's (two live credentials, the newer one named), and `m_gone` the member's too, with no live credential.
 */
function rig() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV, db: fixture.db };
  const { sqlite, db } = fixture;
  seedMemberRoleAccount(sqlite);
  const now = Date.now();
  const claim = (machine: string, member: string) => sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES (?, ?, ?)`, [machine, member, now - 10 * HOUR]);
  claim('m_admin', 'mem_machine_1');
  claim('m_member', 'mem_machine_2');
  claim('m_gone', 'mem_machine_2');
  const credential = async (member: string, machine: string, label: string | null, issuedAt: number) =>
    (await issueMemberToken(db, { memberId: member, machineId: machine }, issuedAt, null, { runtimeLabel: label, runtimeKind: 'persistent' })).tokenId;
  return { fixture, env, sqlite, db, now, credential };
}

async function seeded() {
  const r = rig();
  const { sqlite, now, credential } = r;
  await credential('mem_machine_1', 'm_admin', 'studio', now - 2 * HOUR);
  await credential('mem_machine_2', 'm_member', 'laptop-old', now - 3 * HOUR);
  await credential('mem_machine_2', 'm_member', 'laptop', now - HOUR);
  await credential('mem_machine_2', 'm_member', null, now - HOUR / 2);
  const gone = await credential('mem_machine_2', 'm_gone', 'retired-box', now - 5 * HOUR);
  sqlite.run(`UPDATE member_credentials SET revoked_at = ? WHERE id = ?`, [now - 4 * HOUR, gone]);
  const session = (id: string, machine: string, agent: string, project: string, at: number) =>
    sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent) VALUES (?, ?, ?, 'tok', ?, ?, ?)`, [project, id, machine, at, at, agent]);
  session('s1', 'm_admin', 'claude-code', 'proj_1', now - 10 * 60_000);
  session('s2', 'm_admin', 'codex', 'proj_2', now - 40 * 60_000);
  session('s3', 'm_member', 'claude-code', 'proj_2', now - 50 * 60_000);
  return r;
}

const request = async (env: unknown, sub: string | null, method: string, path: string, body?: unknown): Promise<Response> => {
  const headers: Record<string, string> = { 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' };
  if (sub !== null) headers.cookie = await ownerCookie((env as { db: RelationalStore }).db, Date.now(), sub);
  return worker.fetch(new Request(`https://s${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env as never);
};
const ADMIN = '583231';

type Machine = { release: string | null; machineId: string; name: string | null; live: boolean; member: { id: string }; capture: Array<{ agent: string | null; projectId: string }>; lastCaptureAt: number | null };
const machines = async (env: unknown, sub: string): Promise<Machine[]> => ((await (await request(env, sub, 'GET', '/api/machines')).json()) as { machines: Machine[] }).machines;

describe('the machines a member reads', () => {

  it('merges activity through one bounded machine cursor and refuses another member\'s machine', async () => {
    const { env, sqlite, now } = await seeded();
    sqlite.exec('BEGIN');
    for (let i = 0; i < 500; i++) {
      sqlite.run(`INSERT INTO member_credentials
        (purpose,id, member_id, token_hash, machine_id, runtime_kind, issued_at, expires_at, lineage_root, lineage_started_at, bytes_written)
        VALUES ('person',?, 'mem_machine_2', ?, 'm_member', 'persistent', ?, ?, ?, ?, 0)`,
      [`activity_${i}`, `activity_hash_${i}`, now - i, now + HOUR, `activity_${i}`, now - i]);
      if (i < 75) sqlite.run(`INSERT INTO events
        (project_id, event_id, session_id, token_id, kind, channel, payload, envelope_hash, created_at, received_at)
        VALUES ('proj_1', ?, 's1', ?, 'prompt', 'cli', '{}', ?, ?, ?)`,
      [`event_${i}`, `activity_${i}`, `event_hash_${i}`, now - i, now - i]);
    }
    sqlite.exec('COMMIT');
    const path = '/api/machines/m_member/activity?limit=50';
    const first = await request(env, MEMBER_SUB, 'GET', path);
    expect(first.status).toBe(200);
    const head = await first.json() as { rows: Array<{ eventId: string }>; cursor: string | null };
    expect(head.rows).toHaveLength(50);
    expect(head.rows[0]!.eventId).toBe('event_0');
    expect(head.cursor).not.toBeNull();
    const second = await request(env, MEMBER_SUB, 'GET', `${path}&cursor=${encodeURIComponent(head.cursor!)}`);
    const tail = await second.json() as { rows: Array<{ eventId: string }>; cursor: string | null };
    expect(tail.rows).toHaveLength(25);
    expect(tail.rows.at(-1)!.eventId).toBe('event_74');
    expect(tail.cursor).toBeNull();
    const denied = await request(env, MEMBER_SUB, 'GET', '/api/machines/m_admin/activity');
    const absent = await request(env, MEMBER_SUB, 'GET', '/api/machines/m_unknown/activity');
    expect({ status: denied.status, body: await denied.json() }).toEqual({ status: absent.status, body: await absent.json() });
    expect((await request(env, MEMBER_SUB, 'GET', `${path}&cursor=1:bad`)).status).toBe(400);
  });

  it('stops every live credential on its own machine in one attributed operation', async () => {
    const { env, sqlite, now } = await seeded();
    const denied = await request(env, MEMBER_SUB, 'POST', '/api/machines/m_admin/stop');
    expect(denied.status).toBe(404);
    const stop = await request(env, MEMBER_SUB, 'POST', '/api/machines/m_member/stop');
    expect(stop.status).toBe(200);
    expect(await stop.json()).toMatchObject({ revokedBy: 'mem_machine_2' });
    expect((await machines(env, MEMBER_SUB)).find((m) => m.machineId === 'm_member')).toMatchObject({ live: false, standing: 'stopped' });
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials WHERE machine_id = 'm_member' AND revoked_at IS NULL`).get()).toEqual({ n: 0 });
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials WHERE machine_id = 'm_member' AND revoked_by = 'mem_machine_2' AND revoked_at >= ?`).get(now)).toEqual({ n: 3 });
  });

  it('protects owner control credentials in both the machine stop route and its guarded writer', async () => {
    const { env, sqlite, db, now } = await seeded();
    try {
      sqlite.run("UPDATE deployment_ownership SET member_id='mem_machine_1', revision=1 WHERE id=1");
      sqlite.run("UPDATE members SET role='admin', github_id='770003' WHERE id='mem_machine_3'");
      expect((await request(env, '770003', 'POST', '/api/machines/m_admin/stop')).status).toBe(404);
      expect(await revokeMachineCredentialsAsMember(db, 'mem_machine_3', 'm_admin', now)).toEqual({ revoked: 0, revokedBy: 'mem_machine_3' });
      expect(sqlite.query("SELECT COUNT(*) AS n FROM member_credentials WHERE machine_id='m_admin' AND revoked_at IS NULL").get()).toEqual({ n: 1 });
      expect((await request(env, '583231', 'POST', '/api/machines/m_admin/stop')).status).toBe(200);
      expect(sqlite.query("SELECT COUNT(*) AS n FROM member_credentials WHERE machine_id='m_admin' AND revoked_at IS NULL").get()).toEqual({ n: 0 });
    } finally { sqlite.close(); }
  });

  it('does not call a credential live after its member is removed', async () => {
    const { env, sqlite, now } = await seeded();
    sqlite.run(`UPDATE members SET revoked_at = ? WHERE id = 'mem_machine_2'`, [now]);
    const machine = (await machines(env, ADMIN)).find((row) => row.machineId === 'm_member');
    expect(machine).toMatchObject({ name: 'laptop', live: false, member: { revoked: true }, standing: 'stopped', stoppedBy: null });
  });

  it('answers a member their own machines alone, one by one as in the list, and another member\'s as one with no sign-in', async () => {
    const { env } = await seeded();
    const listed = await machines(env, MEMBER_SUB);
    expect(listed.map((m) => m.machineId)).toEqual(['m_gone', 'm_member']);
    expect((await request(env, null, 'GET', '/api/machines')).status).toBe(401);
    const one = await request(env, MEMBER_SUB, 'GET', '/api/machines/m_member');
    expect(one.status).toBe(200);
    expect(((await one.json()) as { machine: Machine }).machine).toEqual(listed.find((m) => m.machineId === 'm_member')!);
    for (const other of ['m_admin', 'm_unknown']) expect(await (await request(env, MEMBER_SUB, 'GET', `/api/machines/${other}`)).json()).toEqual({ machine: null, contactFacts: 'ready' });
  });
});

describe('Status to a member', () => {
  it('scopes member capture to their machines and shows the registered runner fleet', async () => {
    const { env, db } = await seeded();
    const runner = await runnerCredential(db, 'm_admin', Date.now());
    await reportRunnerContact(db, { credentialId: runner.tokenId, machineId: 'm_admin', now: Date.now() });
    const status = async (sub: string) => (await (await request(env, sub, 'GET', '/api/status')).json()) as { capture: Array<{ machineId: string }>; workers?: { fleet: Array<{ machineId: string | null }> } };
    const admin = await status(ADMIN);
    expect(admin.capture.map((row) => row.machineId).sort()).toEqual(['m_admin', 'm_admin', 'm_member']);
    expect(admin.workers!.fleet.map((row) => row.machineId)).toEqual(['m_admin']);
    const member = await status(MEMBER_SUB);
    expect(member.capture.map((row) => row.machineId)).toEqual(['m_member']);
    const fleet = await (await request(env, MEMBER_SUB, 'GET', '/api/runners')).json() as { runners: Array<{ id: string }> };
    expect([member.workers, 'queue' in fleet, fleet.runners.map(row => row.id)]).toEqual([undefined, false, [runner.principal.runnerId]]);
  });
});

describe('a member\'s name and kind', () => {

  it('reads the people here to a member by name alone, page by page, and nobody who was removed', async () => {
    const { env, sqlite } = rig();
    sqlite.run(`INSERT INTO members (id, label, created_at, revoked_at) VALUES ('mem_twin_1', 'Sam', 90, NULL), ('mem_twin_2', 'Sam', 91, NULL), ('mem_left', 'Lee', 92, 93)`);
    const people: unknown[] = [];
    for (let cursor = ''; ;) {
      const page = await (await request(env, MEMBER_SUB, 'GET', `/api/members?limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).json() as { members: unknown[]; cursor: string | null };
      people.push(...page.members);
      if (page.cursor === null) break;
      cursor = page.cursor;
    }
    expect(people).toEqual(sqlite.query('SELECT id, label FROM members WHERE revoked_at IS NULL ORDER BY created_at, id').all());
    expect(people).toEqual(expect.arrayContaining([{ id: 'mem_twin_1', label: 'Sam' }, { id: 'mem_twin_2', label: 'Sam' }]));
  });
});

describe('recovery and retired settings on the dashboard', () => {

  it('omits retired Deployment leaves and offers no retired secret slot', async () => {
    const { env } = rig();
    const { leaves } = (await (await request(env, ADMIN, 'GET', '/api/settings')).json()) as { leaves: Array<{ leaf: string; retired: boolean }> };
    expect(leaves.find((l) => l.leaf === 'agent.reasoningLevel')).toBeUndefined();
    expect(leaves.every((l) => typeof l.retired === 'boolean')).toBe(true);
    expect(leaves.every((l) => !l.retired)).toBe(true);
    const { secrets } = (await (await request(env, ADMIN, 'GET', '/api/secrets')).json()) as { secrets: Array<{ name: string }> };
    expect(secrets.map((s) => s.name)).not.toContain('github');
  });
});
