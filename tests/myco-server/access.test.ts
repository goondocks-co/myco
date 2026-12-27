/**
 * Deployment Access: members, invitations, credentials. Membership is flat and
 * every revocation names who; revoking a member is one transaction that ends
 * everything live that is theirs and never leaves the Deployment empty.
 */
import { jsonBody } from '../helpers/json-body.js';
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import worker from '@myco-server-worker/index.js';
import { issueEnrollmentAuthority, type InvitationRow } from '@myco-server-worker/auth/enrollment.js';
import { joinMember } from '@myco-server-worker/auth/join.js';
import { issueIdentityLinkAuthority, spendIdentityLinkAuthority } from '@myco-server-worker/auth/identity-link.js';
import { commit } from '@myco-server-worker/db/index.js';
import { memberAccountBind } from '@myco-server-worker/db/identity/member-standing.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { authenticateServerMemberToken } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { LINKED_SUB, OWNER_ENV, ownerCookie, PRINCIPAL, asOwner, asOwnerPost } from './helpers/owner.js';

const NOW = 1_800_000_000_000;

describe('membership is a boundary at authentication', () => {
  it('refuses a credential of a revoked member on every route, including one issued after the revocation by direct store access', async () => {
    const e = sqliteEnv();
    const env = { ...e.env, ...OWNER_ENV };
    const token = (await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now())).token;
    expect((await worker.fetch(new Request('https://s/health'), env)).status).toBe(200);
    const before = await worker.fetch(new Request('https://s/tokens/refresh', { method: 'POST', headers: memberHeaders(token), body: '{}' }), env);
    expect(before.status).toBe(200);
    e.sqlite.query(`UPDATE members SET revoked_at = ?, revoked_by = 'mem_machine_1' WHERE id = 'mem_machine_2'`).run(Date.now());
    const after = await worker.fetch(new Request('https://s/tokens/refresh', { method: 'POST', headers: memberHeaders(token), body: '{}' }), env);
    expect(after.status).toBe(401);
    const late = (await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now())).token;
    expect(await authenticateServerMemberToken(e.db, await sha256Hex(late), Date.now())).toBeNull();
  });

  it('voids an invitation for a member revoked after the mint, and names it revoked', async () => {
    const e = sqliteEnv();
    const issued = await issueEnrollmentAuthority(e.db, NOW, { issuer: { kind: 'operator' }, role: 'member', memberId: 'mem_machine_2' });
    e.sqlite.query(`UPDATE members SET revoked_at = ? WHERE id = 'mem_machine_2'`).run(NOW);
    expect(await joinMember({ db: e.db, now: NOW + 1 }, { key: issued.key, machineId: 'runtime' })).toMatchObject({ joined: false, code: 'enrollment_revoked' });
  });
});

async function linkedOwner() {
  const e = sqliteEnv();
  await bootstrapOwnership(e.db, PRINCIPAL.id, PRINCIPAL.id, '0', NOW);
  return { ...e, ownerEnv: { ...e.env, ...OWNER_ENV } };
}

describe('revoking a member', () => {
  it('ends everything live that is theirs in one attributed transaction, and leaves machine claims alone', async () => {
    const e = await linkedOwner();
    e.sqlite.run("UPDATE members SET role = 'admin' WHERE id = 'mem_machine_2'");
    e.sqlite.run("UPDATE members SET role = 'member' WHERE id = 'mem_machine_3'");
    const cred = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, NOW);
    const forThem = await issueEnrollmentAuthority(e.db, NOW, { issuer: { kind: 'operator' }, role: 'member', memberId: 'mem_machine_2' });
    const byThem = await issueEnrollmentAuthority(e.db, NOW, { role: 'member', issuer: { kind: 'member', memberId: 'mem_machine_2' } });
    const byThemForOther = await issueEnrollmentAuthority(e.db, NOW, { role: 'member', issuer: { kind: 'member', memberId: 'mem_machine_2' }, memberId: 'mem_machine_3' });
    const link = (await issueIdentityLinkAuthority(e.db, 'mem_machine_2', NOW, { issuedBy: PRINCIPAL.id }))!;
    e.sqlite.query(`INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_2', 'mem_machine_2', ?)`).run(NOW);

    const res = await worker.fetch(await asOwnerPost(e.db, '/api/members/mem_machine_2/revoke'), e.ownerEnv);
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { revoked: true, revokedBy: PRINCIPAL.id } });

    expect(e.sqlite.query(`SELECT revoked_by FROM members WHERE id = 'mem_machine_2'`).get()).toEqual({ revoked_by: PRINCIPAL.id });
    expect(e.sqlite.query(`SELECT revoked_by FROM member_credentials WHERE id = ?`).get(cred.tokenId)).toEqual({ revoked_by: PRINCIPAL.id });
    expect(e.sqlite.query(`SELECT id, revoked_by FROM enrollment_authorities WHERE revoked_by = ? ORDER BY id`).all(PRINCIPAL.id))
      .toEqual([forThem.id, byThem.id, byThemForOther.id].sort().map((id) => ({ id, revoked_by: PRINCIPAL.id })));
    expect(e.sqlite.query(`SELECT revoked_by FROM identity_link_authorities WHERE id = ?`).get(link.id)).toEqual({ revoked_by: PRINCIPAL.id });
    expect(e.sqlite.query(`SELECT member_id FROM machine_claims WHERE machine_id = 'machine_2'`).get()).toEqual({ member_id: 'mem_machine_2' });
    expect(await joinMember({ db: e.db, now: NOW + 1 }, { key: byThem.key, machineId: 'runtime' })).toMatchObject({ joined: false, code: 'enrollment_revoked' });
  });

  it('refuses to leave the Deployment with no live linked member, changing nothing', async () => {
    const e = await linkedOwner();
    const cred = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
    const res = await worker.fetch(await asOwnerPost(e.db, '/api/members/mem_machine_1/revoke'), e.ownerEnv);
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 409, body: { error: 'active_owner' } });
    expect(e.sqlite.query(`SELECT revoked_at FROM members WHERE id = 'mem_machine_1'`).get()).toEqual({ revoked_at: null });
    expect(e.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(cred.tokenId)).toEqual({ revoked_at: null });
  });

  it('preserves the owner when two linked administrators revoke concurrently', async () => {
    const e = await linkedOwner();
    e.sqlite.query(`UPDATE members SET github_id = '9002' WHERE id = 'mem_machine_2'`).run();
    e.sqlite.run("UPDATE members SET role = 'admin' WHERE id = 'mem_machine_2'");
    const [a, b] = await Promise.all([revokeMember(e.db, 'mem_machine_2', 'mem_machine_1', NOW), revokeMember(e.db, 'mem_machine_1', 'mem_machine_2', NOW)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(e.sqlite.query(`SELECT COUNT(*) AS c FROM members WHERE revoked_at IS NULL AND github_id IS NOT NULL`).get()).toEqual({ c: 1 });
  });

  it('rolls the whole transaction back when a later statement fails', async () => {
    const e = await linkedOwner();
    e.sqlite.query(`UPDATE members SET github_id = '9002' WHERE id = 'mem_machine_2'`).run();
    e.sqlite.run(`DROP TABLE identity_link_authorities`);
    await expect(revokeMember(e.db, 'mem_machine_2', 'mem_machine_1', NOW)).rejects.toThrow();
    expect(e.sqlite.query(`SELECT revoked_at FROM members WHERE id = 'mem_machine_2'`).get()).toEqual({ revoked_at: null });
  });

  it('refuses to remove the owner while a linked plain member remains and keeps link bootstrap closed', async () => {
    const e = await linkedOwner();
    e.sqlite.query(`UPDATE members SET github_id = '9002', role = 'member' WHERE id = 'mem_machine_2'`).run();
    const res = await worker.fetch(await asOwnerPost(e.db, '/api/members/mem_machine_1/revoke'), e.ownerEnv);
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 409, body: { error: 'active_owner' } });
    expect(e.sqlite.query(`SELECT revoked_at FROM members WHERE id = 'mem_machine_1'`).get()).toEqual({ revoked_at: null });
    expect(await revokeMember(e.db, 'mem_machine_1', 'mem_machine_2', NOW)).toEqual({ ok: false, reason: 'active_owner' });

    const token = (await issueMemberToken(e.db, { memberId: 'mem_machine_3', machineId: 'machine_3' }, Date.now())).token;
    const link = await worker.fetch(new Request('https://s/members/link-github', { method: 'POST', headers: memberHeaders(token), body: '{}' }), e.ownerEnv);
    expect(await link.json()).toMatchObject({ persisted: false, code: 'link_requires_admin' });
    expect(e.sqlite.query(`SELECT COUNT(*) AS c FROM identity_link_authorities`).get()).toEqual({ c: 0 });
  });

  it('lets the owner remove another linked admin and retains the owner', async () => {
    const e = await linkedOwner();
    e.sqlite.query(`UPDATE members SET github_id = '9002' WHERE id = 'mem_machine_2'`).run();
    e.sqlite.query(`UPDATE members SET github_id = '9003', role = 'member' WHERE id = 'mem_machine_3'`).run();
    expect(await revokeMember(e.db, 'mem_machine_2', 'mem_machine_1', NOW)).toEqual({ ok: true });
    expect(await revokeMember(e.db, 'mem_machine_1', 'mem_machine_1', NOW)).toEqual({ ok: false, reason: 'active_owner' });
    expect(await revokeMember(e.db, 'mem_machine_3', 'mem_machine_1', NOW)).toEqual({ ok: true });
  });

  it('manages a member whose id lacks the prefix like any other, and answers 404 for an absent member and 409 for one already revoked', async () => {
    const e = await linkedOwner();
    e.sqlite.run("INSERT INTO members(id,label,created_at,role) VALUES('cleanup-sandbox','cleanup-sandbox',0,'member')");
    expect((await worker.fetch(await asOwnerPost(e.db, '/api/members/mem_nobody/revoke'), e.ownerEnv)).status).toBe(404);
    expect(await (await worker.fetch(await asOwnerPost(e.db, '/api/members/cleanup-sandbox/link-github'), e.ownerEnv)).json()).toMatchObject({ key: expect.any(String) });
    expect((await worker.fetch(await asOwnerPost(e.db, '/api/members/cleanup-sandbox/revoke'), e.ownerEnv)).status).toBe(200);
    const again = await worker.fetch(await asOwnerPost(e.db, '/api/members/cleanup-sandbox/revoke'), e.ownerEnv);
    expect({ status: again.status, body: await again.json() }).toEqual({ status: 409, body: { error: 'already_revoked' } });
  });
});

describe('members and invitations', () => {
  it('lists members with whether an account is connected, never the account, and live runtimes', async () => {
    const e = sqliteEnv();
    await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const res = await worker.fetch(await asOwner(e.db, '/api/members'), { ...e.env, ...OWNER_ENV });
    const { members } = await res.json() as { members: { id: string; linked: boolean; liveCredentials: number }[] };
    for (const member of members) {
      expect(Object.keys(member).sort()).toEqual([
        'awaitingAdmission', 'createdAt', 'effectiveRole', 'id', 'label', 'linked', 'liveCredentials', 'liveMachines',
        'projects', 'revokedAt', 'revokedBy', 'role', 'roleRevision', 'runtimeFreshness', 'system',
      ]);
      for (const [field, value] of Object.entries(member)) {
        if (field !== 'createdAt' && field !== 'revokedAt') expect(String(value)).not.toContain(LINKED_SUB);
      }
    }
    expect(members.find((m) => m.id === 'mem_machine_1')).toMatchObject({ linked: true, liveCredentials: 1, liveMachines: 1 });
    expect(members.find((m) => m.id === 'mem_machine_2')).toMatchObject({ linked: false, liveCredentials: 0, liveMachines: 0 });
  });

  it('mints an attributed invitation once, bounds its life, validates its member, lists it live, and revokes it naming who', async () => {
    const e = sqliteEnv();
    e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = 1 WHERE id = 1");
    const env = { ...e.env, ...OWNER_ENV };
    const minted = await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', { memberId: 'mem_machine_2', ttlMinutes: 30 }), env);
    expect(minted.status).toBe(201);
    const body = await minted.json() as { key: string; id: string; expiresAt: number };
    expect(e.sqlite.query(`SELECT created_by_member, member_id FROM enrollment_authorities WHERE id = ?`).get(body.id)).toEqual({ created_by_member: PRINCIPAL.id, member_id: 'mem_machine_2' });
    expect(JSON.stringify(e.sqlite.query(`SELECT * FROM enrollment_authorities`).all())).not.toContain(body.key);

    expect((await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', { memberId: 'mem_nobody' }), env)).status).toBe(404);
    expect((await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', { ttlMinutes: 1441 }), env)).status).toBe(400);
    e.sqlite.query(`UPDATE members SET revoked_at = ? WHERE id = 'mem_machine_3'`).run(Date.now());
    expect((await worker.fetch(await asOwnerPost(e.db, '/api/enrollment', { memberId: 'mem_machine_3' }), env)).status).toBe(409);
    for (const body of ['null', '[]', '"x"']) {
      const res = await worker.fetch(new Request('https://s/api/enrollment', { method: 'POST', headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' }, body }), env);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }

    const listed = await worker.fetch(await asOwner(e.db, '/api/enrollment'), env);
    const { invitations } = await jsonBody<{ invitations: InvitationRow[] }>(listed);
    expect(invitations).toEqual([{ id: body.id, memberId: 'mem_machine_2', createdBy: PRINCIPAL.id, createdAt: expect.any(Number), expiresAt: body.expiresAt, name: null, role: 'member', projectId: null }]);

    const revoked = await worker.fetch(await asOwnerPost(e.db, `/api/enrollment/${body.id}/revoke`), env);
    expect(await jsonBody(revoked)).toEqual({ revoked: true, revokedBy: PRINCIPAL.id });
    expect(e.sqlite.query(`SELECT revoked_by FROM enrollment_authorities WHERE id = ?`).get(body.id)).toEqual({ revoked_by: PRINCIPAL.id });
    expect((await (await worker.fetch(await asOwner(e.db, '/api/enrollment'), env)).json() as { invitations: unknown[] }).invitations).toEqual([]);
  });
});

describe('a person’s name', () => {
  it('is the one their invitation gives from the moment they join, and an administrator can change it', async () => {
    const e = sqliteEnv();
    e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = 1 WHERE id = 1");
    const env = { ...e.env, ...OWNER_ENV };
    const invite = async (body: object) => worker.fetch(await asOwnerPost(e.db, '/api/enrollment', body), env);
    const members = async () => (await (await worker.fetch(await asOwner(e.db, '/api/members'), env)).json() as { members: { id: string; label: string }[] }).members;
    for (const name of ['', ' ', 'two\nlines', 'x'.repeat(65), 42, null]) expect({ name, status: (await invite({ name })).status }).toEqual({ name, status: 400 });
    // Someone already here has a name, and a sandbox is nobody.
    expect((await invite({ memberId: 'mem_machine_2', name: 'Lin' })).status).toBe(400);
    expect((await invite({ projectId: 'proj_1', name: 'Lin' })).status).toBe(400);

    const { key } = await (await invite({ name: ' Lin Ortega ' })).json() as { key: string };
    expect(await (await worker.fetch(await asOwner(e.db, '/api/enrollment'), env)).json()).toMatchObject({ invitations: [{ name: 'Lin Ortega', memberId: null }] });
    const joined = await joinMember({ db: e.db, now: Date.now() }, { key, machineId: 'lin-laptop' });
    if (!joined.joined) throw new Error(joined.code);
    const lin = (await members()).find((member) => member.label === 'Lin Ortega')!;
    expect(lin.id).toBe(joined.memberId);

    const rename = async (id: string, name: unknown) => worker.fetch(new Request(`https://s/api/members/${id}`, { method: 'PATCH', headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' }, body: JSON.stringify({ name }) }), env);
    expect((await rename(lin.id, 'tab\there')).status).toBe(400);
    expect((await rename('mem_nobody', 'Lin')).status).toBe(404);
    expect((await rename(lin.id, 'Lin O.')).status).toBe(200);
    expect((await members()).find((member) => member.id === lin.id)!.label).toBe('Lin O.');
    // The owner's name is the owner's own to change.
    e.sqlite.query('UPDATE deployment_ownership SET member_id = ? WHERE id = 1').run(lin.id);
    expect((await rename(lin.id, 'Lin')).status).toBe(403);
    e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1' WHERE id = 1");
    e.sqlite.query('UPDATE members SET revoked_at = 1 WHERE id = ?').run(lin.id);
    expect((await rename(lin.id, 'Lin')).status).toBe(404);
  });
});

describe('a revoked minter', () => {
  it('voids the invitations it minted and hides them, whether revoked through the API or the store', async () => {
    const e = sqliteEnv();
    const env = { ...e.env, ...OWNER_ENV };
    e.sqlite.query(`UPDATE members SET github_id = '9002' WHERE id = 'mem_machine_2'`).run();
    const minted = await issueEnrollmentAuthority(e.db, NOW, { role: 'member', issuer: { kind: 'member', memberId: 'mem_machine_2' } });
    e.sqlite.query(`UPDATE members SET revoked_at = ? WHERE id = 'mem_machine_2'`).run(NOW);
    expect((await (await worker.fetch(await asOwner(e.db, '/api/enrollment'), env)).json() as { invitations: unknown[] }).invitations).toEqual([]);
    expect(await joinMember({ db: e.db, now: NOW + 1 }, { key: minted.key, machineId: 'runtime' })).toMatchObject({ joined: false, code: 'enrollment_revoked' });
    const credentials = await (await worker.fetch(await asOwner(e.db, '/api/credentials'), env)).json() as { rows: { memberId: string; live: boolean }[] };
    expect(credentials.rows.filter((r) => r.memberId === 'mem_machine_2').every((r) => r.live === false)).toBe(true);
  });
});

describe('the old project-pathed token surface is gone', () => {
  it('answers 401 to a session on the retired paths, as any absent path does', async () => {
    const e = sqliteEnv();
    for (const path of ['/api/projects/proj_1/tokens', '/api/projects/proj_1/tokens/mt_x/activity']) {
      const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(e.db), 'cf-connecting-ip': '1.2.3.4' } }), { ...e.env, ...OWNER_ENV });
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
  });
});

describe('the Deployment keeps a linked admin (#1448)', () => {
  const ROOT = fileURLToPath(new URL('../../packages/myco-server/', import.meta.url));

  it('refuses malformed identity proof without spending the key or changing membership', async () => {
    const e = sqliteEnv();
    const key = (await issueIdentityLinkAuthority(e.db, 'mem_machine_2', NOW, { issuedBy: 'mem_machine_1' }))!;
    const members = () => e.sqlite.query('SELECT id,role,github_id,revoked_at FROM members ORDER BY id').all();
    const before = members();
    for (const [presentedKey, account] of [[key.key.slice(1), '9001'], [key.key, 'not-an-account-id']] as const) {
      expect(await spendIdentityLinkAuthority(e.db, presentedKey, account, NOW)).toEqual({ ok: false, reason: 'denied' });
      expect(members()).toEqual(before);
      expect(e.sqlite.query('SELECT used_at,used_by FROM identity_link_authorities WHERE id=?').get(key.id))
        .toEqual({ used_at: null, used_by: null });
    }
    expect(await spendIdentityLinkAuthority(e.db, key.key, '9001', NOW)).toMatchObject({ ok: true, member: { id: 'mem_machine_2' } });
  });

  it('refuses a link after its target is removed or connected and preserves the recoverable administrator', async () => {
    for (const reason of ['member_revoked', 'member_linked'] as const) {
      const e = sqliteEnv();
      const key = (await issueIdentityLinkAuthority(e.db, 'mem_machine_2', NOW, { issuedBy: 'mem_machine_1' }))!;
      if (reason === 'member_revoked') {
        e.sqlite.query("UPDATE members SET revoked_at=? WHERE id='mem_machine_2'").run(NOW);
      } else {
        await commit(e.db, memberAccountBind('mem_machine_2', '9002'));
      }
      const members = () => e.sqlite.query('SELECT id,role,github_id,revoked_at FROM members ORDER BY id').all();
      const before = members();
      const owner = e.sqlite.query('SELECT member_id,revision FROM deployment_ownership').get();
      expect(await spendIdentityLinkAuthority(e.db, key.key, '9001', NOW)).toEqual({ ok: false, reason });
      expect(members()).toEqual(before);
      expect(e.sqlite.query('SELECT member_id,revision FROM deployment_ownership').get()).toEqual(owner);
      expect(e.sqlite.query("SELECT id FROM members WHERE id='mem_machine_1' AND role='admin' AND github_id IS NOT NULL AND revoked_at IS NULL").all())
        .toEqual([{ id: 'mem_machine_1' }]);
    }
  });

  it('the operator link script refuses a non-numeric account and binds a numeric account when its output is applied', () => {
    const run = (account: string) => Bun.spawnSync([
      process.execPath, '--no-env-file', join(ROOT, 'scripts', 'link-github.ts'), 'mem_machine_1', account,
    ], { cwd: tmpdir(), env: process.env, stdout: 'pipe', stderr: 'pipe' });
    const refused = run('octocat');
    expect(refused.exitCode).toBe(2);
    expect(refused.stdout.toString()).toBe('');
    expect(refused.stderr.toString()).toContain('<github_account_id>');
    const admitted = run('9001');
    expect(admitted.exitCode).toBe(0);
    const e = sqliteEnv();
    try {
      e.sqlite.exec(admitted.stdout.toString());
      expect(e.sqlite.query("SELECT github_id,role,revoked_at FROM members WHERE id='mem_machine_1'").get())
        .toEqual({ github_id: '9001', role: 'admin', revoked_at: null });
    } finally { e.sqlite.close(); }
  });

  it('changes the last admin\'s account through the break-glass statement and leaves the Deployment with a linked admin', async () => {
    const e = sqliteEnv();
    await commit(e.db, memberAccountBind('mem_machine_1', '4040'));
    expect(e.sqlite.query(`SELECT id, role, github_id FROM members WHERE github_id IS NOT NULL`).all()).toEqual([{ id: 'mem_machine_1', role: 'admin', github_id: '4040' }]);
    expect(await issueIdentityLinkAuthority(e.db, 'mem_machine_2', NOW)).toBeNull();
  });
});
