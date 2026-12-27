/**
 * The People & machines page's server half: the machines a signed-in member reads and renames, the capture and workers
 * Status shows them, the names members take from GitHub, the Deployment's own member, the recovery status on a
 * Deployment with no producer, and the settings marked retired.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { refreshMemberToken, revokeMachineCredentialsAsMember } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { reportRunnerContact, runnerCredential } from './helpers/worker-principal.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { issueIdentityLinkAuthority } from '@myco-server-worker/auth/identity-link.js';
import { LINK_REQUIRES_ADMIN } from '@myco-server-worker/auth/members.js';
import { nameMemberFromLogin } from '@myco-server-worker/auth/members-admin.js';
import { LINK_REQUIRES_ADMIN_HINT } from '@myco/cli/member.js';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { displayName } from '@myco-server-worker/api/display-name.js';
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
  it('shows an admin every machine with its newest credential label and recent captures', async () => {
    const { env, now, sqlite } = await seeded();
    sqlite.run(`UPDATE machine_claims SET settings_cached_values = ? WHERE machine_id = 'm_admin'`, [JSON.stringify({ $updates: { release: '2.0.0-alpha.44' } })]);
    const read = await machines(env, ADMIN);
    expect(read.map((m) => m.machineId)).toEqual(['m_admin', 'm_gone', 'm_member']);
    expect(read.map((m) => m.release)).toEqual(['2.0.0-alpha.44', null, null]);
    const admin = read.find((m) => m.machineId === 'm_admin')!;
    const member = read.find((m) => m.machineId === 'm_member')!;
    const gone = read.find((m) => m.machineId === 'm_gone')!;
    expect(admin).toMatchObject({
      name: 'studio', live: true, member: { id: 'mem_machine_1', label: 'machine_1', revoked: false },
      lastCaptureAt: now - 10 * 60_000,
      capture: [{ agent: 'claude-code', lastEventAt: now - 10 * 60_000, projectId: 'proj_1' }, { agent: 'codex', lastEventAt: now - 40 * 60_000, projectId: 'proj_2' }],
    });
    // The newest credential carrying a label names the machine; an unnamed newer one does not hide it.
    expect(member).toMatchObject({ name: 'laptop', live: true, capture: [{ agent: 'claude-code', projectId: 'proj_2' }] });
    // A stopped machine keeps its name; its revoked credential makes nothing live.
    expect(gone).toMatchObject({ name: 'retired-box', live: false, capture: [], lastCaptureAt: null });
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

  it('pages claims without walking 5,000 credential rows and totals their standing on the server', async () => {
    const { env, sqlite, now } = await seeded();
    sqlite.exec('BEGIN');
    for (let i = 0; i < 5_000; i++) {
      sqlite.run(`INSERT INTO member_credentials
        (purpose,id, member_id, token_hash, machine_id, runtime_kind, issued_at, expires_at, lineage_root, lineage_started_at, bytes_written)
        VALUES ('person',?, 'mem_machine_2', ?, 'm_member', 'persistent', ?, ?, ?, ?, 1)`,
      [`history_${i}`, `hash_${i}`, now - i, now + HOUR, `history_${i}`, now - i]);
    }
    sqlite.exec('COMMIT');
    const first = await request(env, ADMIN, 'GET', '/api/machines?limit=1');
    expect(first.status).toBe(200);
    const head = await first.json() as { machines: Machine[]; cursor: string | null };
    expect(head.machines.map((m) => m.machineId)).toEqual(['m_admin']);
    expect(head.cursor).not.toBeNull();
    const second = await request(env, ADMIN, 'GET', `/api/machines?limit=1&cursor=${encodeURIComponent(head.cursor!)}`);
    const middle = await second.json() as { machines: Machine[]; cursor: string | null };
    expect(middle.machines.map((m) => m.machineId)).toEqual(['m_gone']);
    const third = await request(env, ADMIN, 'GET', `/api/machines?limit=1&cursor=${encodeURIComponent(middle.cursor!)}`);
    const tail = await third.json() as { machines: Array<Machine & { credentialCount: number; liveCredentialCount: number; bytesWritten: number; standing: string }>; cursor: string | null };
    expect(tail.cursor).toBeNull();
    expect(tail.machines[0]).toMatchObject({ machineId: 'm_member', credentialCount: 5_003, liveCredentialCount: 5_003, bytesWritten: 5_000, standing: 'allowed' });
    expect((await request(env, ADMIN, 'GET', '/api/machines?cursor=bad')).status).toBe(400);
  });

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

  it('counts carried bytes once per lineage and takes standing from the newest issued credential', async () => {
    const { env, sqlite, now } = await seeded();
    sqlite.run(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('m_rotation', 'mem_machine_2', ?)`, [now - HOUR]);
    const held = 100 * 1_048_576;
    sqlite.run(`INSERT INTO member_credentials
      (purpose,id, member_id, token_hash, machine_id, runtime_kind, issued_at, expires_at, revoked_at, revoked_by, lineage_root, lineage_started_at, bytes_written)
      VALUES ('person','z_predecessor', 'mem_machine_2', 'hash_predecessor', 'm_rotation', 'persistent', ?, ?, ?, 'mem_machine_2', 'z_predecessor', ?, ?),
             ('person','a_successor', 'mem_machine_2', 'hash_successor', 'm_rotation', 'persistent', ?, ?, NULL, NULL, 'z_predecessor', ?, ?)`,
    [now - HOUR, now - HOUR / 2, now - HOUR / 4, now - HOUR, held,
      now - HOUR / 2, now - 1, now - HOUR, held]);
    const machine = (await machines(env, ADMIN)).find((row) => row.machineId === 'm_rotation') as Machine & { bytesWritten: number; standing: string };
    expect(machine).toMatchObject({ bytesWritten: held, live: false, standing: 'expired' });
    const own = await request(env, MEMBER_SUB, 'GET', '/api/machines/m_rotation');
    expect([own.status, JSON.stringify([await own.json(), await machines(env, MEMBER_SUB)]).includes('bytesWritten')]).toEqual([200, false]);
    const bytes = async (sub: string) => ((await (await request(env, sub, 'GET', '/api/credentials')).json()) as { rows: Array<{ id: string; bytesWritten?: number }> })
      .rows.filter(row => row.id === 'a_successor').map(row => 'bytesWritten' in row && row.bytesWritten);
    expect([await bytes(ADMIN), await bytes(MEMBER_SUB)]).toEqual([[held], [false]]);
  });

  it('does not call a credential live after its member is removed', async () => {
    const { env, sqlite, now } = await seeded();
    sqlite.run(`UPDATE members SET revoked_at = ? WHERE id = 'mem_machine_2'`, [now]);
    const machine = (await machines(env, ADMIN)).find((row) => row.machineId === 'm_member');
    expect(machine).toMatchObject({ name: 'laptop', live: false, member: { revoked: true }, standing: 'stopped', stoppedBy: null });
  });
});

describe('renaming a machine', () => {
  const claimLabel = (sqlite: { query: (sql: string) => { get: (...a: unknown[]) => unknown } }, machine: string) =>
    (sqlite.query(`SELECT label FROM machine_claims WHERE machine_id = ?`).get(machine) as { label: string | null }).label;

  it('lets an admin rename any machine and a member only their own, in one write to the machine, and no credential', async () => {
    const { env, sqlite } = await seeded();
    const credentials = () => sqlite.query(`SELECT id, runtime_label FROM member_credentials ORDER BY id`).all();
    const before = credentials();
    expect((await (await request(env, ADMIN, 'PATCH', '/api/machines/m_member', { label: '  Chris’s laptop  ' })).json()) as Record<string, unknown>).toEqual({ machineId: 'm_member', name: 'Chris’s laptop' });
    expect(claimLabel(sqlite, 'm_member')).toBe('Chris’s laptop');
    expect(credentials()).toEqual(before);
    expect((await machines(env, MEMBER_SUB)).find((m) => m.machineId === 'm_member')!.name).toBe('Chris’s laptop');

    expect((await request(env, MEMBER_SUB, 'PATCH', '/api/machines/m_member', { label: 'mine' })).status).toBe(200);
    // Another member's machine answers as an unknown one does.
    const refused = await request(env, MEMBER_SUB, 'PATCH', '/api/machines/m_admin', { label: 'taken' });
    const unknown = await request(env, MEMBER_SUB, 'PATCH', '/api/machines/m_nobody', { label: 'taken' });
    expect({ status: refused.status, body: await refused.json() }).toEqual({ status: unknown.status, body: await unknown.json() });
    expect(refused.status).toBe(404);
    expect(claimLabel(sqlite, 'm_admin')).toBeNull();
    expect((await machines(env, ADMIN)).find((m) => m.machineId === 'm_admin')!.name).toBe('studio');
  });

  it('renames a machine with no live credential, and keeps the name through a refresh and a later sign-in', async () => {
    const { env, sqlite, db, now } = await seeded();
    expect((await request(env, MEMBER_SUB, 'PATCH', '/api/machines/m_gone', { label: 'back' })).status).toBe(200);
    expect((await machines(env, MEMBER_SUB)).find((m) => m.machineId === 'm_gone')).toMatchObject({ name: 'back', live: false });

    expect((await request(env, MEMBER_SUB, 'PATCH', '/api/machines/m_member', { label: 'Renamed' })).status).toBe(200);
    // A refresh mints a successor carrying the old credential's label: the machine's name is not the credential's.
    const held = sqlite.query(`SELECT id, expires_at, lineage_root, lineage_started_at, runtime_label, runtime_kind FROM member_credentials
      WHERE machine_id = 'm_member' AND revoked_at IS NULL AND runtime_label = 'laptop'`).get() as Record<string, any>;
    const refreshed = await refreshMemberToken(db, {
      memberId: 'mem_machine_2', tokenId: held.id, machineId: 'm_member', expiresAt: held.expires_at, lineageRoot: held.lineage_root,
      lineageStartedAt: held.lineage_started_at, runtime: { runtimeLabel: held.runtime_label, runtimeKind: held.runtime_kind },
    }, held.expires_at - 1000);
    expect(refreshed).toMatchObject({ refreshed: true });
    expect((await machines(env, MEMBER_SUB)).find((m) => m.machineId === 'm_member')!.name).toBe('Renamed');

    // A later sign-in sends its host name again, and the machine keeps the name it holds.
    const invite = await issueEnrollmentAuthority(db, now, { issuer: { kind: 'operator' }, role: 'member', memberId: 'mem_machine_2' });
    const again = await request(env, null, 'POST', '/members/join', { key: invite.key, machineId: 'm_member', runtimeLabel: 'laptop-again', runtimeKind: 'persistent' });
    expect(((await again.json()) as { joined: boolean }).joined).toBe(true);
    expect(claimLabel(sqlite, 'm_member')).toBe('Renamed');
    expect((await machines(env, MEMBER_SUB)).find((m) => m.machineId === 'm_member')!.name).toBe('Renamed');

    // A machine's first sign-in names it after the host it sends.
    const fresh = await issueEnrollmentAuthority(db, now, { issuer: { kind: 'operator' }, role: 'member', memberId: 'mem_machine_2' });
    await request(env, null, 'POST', '/members/join', { key: fresh.key, machineId: 'm_new', runtimeLabel: 'fresh-host', runtimeKind: 'persistent' });
    expect(claimLabel(sqlite, 'm_new')).toBe('fresh-host');
  });

  it('answers 404 for a machine nobody claims, and 400 for a name it does not take', async () => {
    const { env } = await seeded();
    expect((await request(env, ADMIN, 'PATCH', '/api/machines/m_nobody', { label: 'x' })).status).toBe(404);
    const refused = ['', '   ', 'x'.repeat(65), 'two\nlines', 'tab\there', 'zero​width', 'line sep', 'para sep', 'lone\ud800half', 'privateuse', 'unassigned͸', `e${'́'.repeat(5)}`, 42, null];
    for (const label of refused) {
      expect({ label, status: (await request(env, ADMIN, 'PATCH', '/api/machines/m_member', { label })).status }).toEqual({ label, status: 400 });
    }
    // Four marks on a letter are taken; a fifth is not.
    expect((await request(env, ADMIN, 'PATCH', '/api/machines/m_member', { label: `e${'́'.repeat(4)}` })).status).toBe(200);
    // Length is counted in characters, not UTF-16 units: 64 astral characters fit, 65 do not.
    expect((await request(env, ADMIN, 'PATCH', '/api/machines/m_member', { label: '🖥'.repeat(64) })).status).toBe(200);
    expect((await request(env, ADMIN, 'PATCH', '/api/machines/m_member', { label: '🖥'.repeat(65) })).status).toBe(400);
    expect(displayName('é'.repeat(64))).toBe('é'.repeat(64));
    expect(displayName('é'.repeat(65))).toBeNull();
    expect(displayName('ÉCOLE PC')).toBe('ÉCOLE PC');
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
  it('names a member labelled only by an id after the GitHub login it signs in with, to every member, and never replaces a name', async () => {
    const { env, sqlite, db } = rig();
    const listed = async (viewer: string, id: string) =>
      ((await (await request(env, viewer, 'GET', '/api/members')).json()) as { members: Array<{ id: string; label: string | null }> }).members.find((m) => m.id === id)?.label;
    const me = async (sub: string) => ((await (await request(env, sub, 'GET', '/auth/me')).json()) as { member: { label: string | null } }).member.label;
    sqlite.run(`UPDATE members SET label = id WHERE id = 'mem_machine_2'`);
    expect((await request(env, null, 'GET', '/api/members')).status).toBe(401);
    expect(await listed(ADMIN, 'mem_machine_2')).toBe('mem_machine_2');
    expect(await me(MEMBER_SUB)).toBe('octocat');
    expect(await listed(ADMIN, 'mem_machine_2')).toBe('octocat');
    // A member carried over from a machine is labelled with the machine's id, which names nobody either.
    expect(await listed(MEMBER_SUB, 'mem_machine_1')).toBe('machine_1');
    expect(await me(ADMIN)).toBe('octocat');
    expect(await listed(MEMBER_SUB, 'mem_machine_1')).toBe('octocat');
    // An admin's rename stands at every later sign-in, and against a write that races it.
    sqlite.run(`UPDATE members SET label = 'Dana' WHERE id = 'mem_machine_2'`);
    expect(await me(MEMBER_SUB)).toBe('Dana');
    expect(await nameMemberFromLogin(db, 'mem_machine_2', MEMBER_SUB, 'octocat')).toBeNull();
    expect(await listed(ADMIN, 'mem_machine_2')).toBe('Dana');
    // A login GitHub would not grant names nobody.
    sqlite.run(`UPDATE members SET label = NULL WHERE id = 'mem_machine_2'`);
    expect(await nameMemberFromLogin(db, 'mem_machine_2', MEMBER_SUB, 'not a login')).toBeNull();
    expect(await listed(ADMIN, 'mem_machine_2')).toBeNull();
    // A member who has left keeps the label they left with.
    sqlite.run(`UPDATE members SET label = id WHERE id = 'mem_machine_2'`);
    expect((await request(env, ADMIN, 'POST', '/api/members/mem_machine_2/revoke')).status).toBe(200);
    expect(await nameMemberFromLogin(db, 'mem_machine_2', MEMBER_SUB, 'octocat')).toBeNull();
    expect(await listed(ADMIN, 'mem_machine_2')).toBe('mem_machine_2');
  });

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

  it('names a member with no name after the account an admin\'s link connects to it', async () => {
    const { env, db, sqlite } = rig();
    const issued = await issueIdentityLinkAuthority(db, 'mem_anon', Date.now(), { issuedBy: 'mem_machine_1' });
    const linked = await request(env, '880001', 'POST', '/auth/link', { key: issued!.key, confirm: true });
    expect(await linked.json()).toMatchObject({ linked: true, member: { id: 'mem_anon', label: 'octocat' } });
    expect(sqlite.query(`SELECT label FROM members WHERE id = 'mem_anon'`).get()).toEqual({ label: 'octocat' });
  });

  it('marks the Deployment\'s own member as the system, and no person', async () => {
    const { env, sqlite } = rig();
    sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, revoked_at) VALUES ('mem_harness', 'harness runtime', 0, NULL)`);
    const { members } = (await (await request(env, ADMIN, 'GET', '/api/members')).json()) as { members: Array<{ id: string; system: boolean }> };
    expect(members.filter((m) => m.system).map((m) => m.id)).toEqual(['mem_harness']);
    expect(members.length).toBeGreaterThan(5);
  });

  it('names the page an admin links an account from as the dashboard names it', () => {
    expect(LINK_REQUIRES_ADMIN).toContain(`dashboard's ${INVITE_CONTROLS.page} page`);
    expect(LINK_REQUIRES_ADMIN_HINT).toContain(`dashboard's ${INVITE_CONTROLS.page} page`);
  });
});

describe('recovery and retired settings on the dashboard', () => {
  it('answers the recovery status 200 on a Deployment with no producer, saying so, with the schedule', async () => {
    const { env } = rig();
    const answer = await request(env, ADMIN, 'GET', '/api/recovery/exports');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ supported: false, reason: 'this server cannot make automatic backups', schedule: expect.anything() });
  });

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
