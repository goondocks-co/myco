import { describe, expect, it } from 'bun:test';
import { issueMemberToken } from './helpers/member-token.js';
import { revokeCredentialAsMember } from '@myco-server-worker/auth/tokens.js';
import worker from '@myco-server-worker/index.js';
import { issueEnrollmentAuthority, revokeEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { ENROLLMENT_RETENTION_MS } from '@myco-server-worker/db/identity/authority-retention.js';
import { inviteExpiry } from '@myco-server-worker/core/jobs-run.js';
import { acceptOf } from '../helpers/accepting.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, asOwnerPost, ownerCookie, MEMBER_SUB, PRINCIPAL, seedMemberRoleAccount } from './helpers/owner.js';

/** The worker stamps its own clock, so every fixture instant is anchored to the real one. */
const NOW = Date.now();
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

function rig() {
  const e = sqliteEnv();
  seedMemberRoleAccount(e.sqlite);
  const env = { ...e.env, ...OWNER_ENV };
  const call = (req: Request) => worker.fetch(req, env);
  /** An owner request as the member-role account, which the fixture links to `mem_machine_2`. */
  const asMember = async (path: string, body?: unknown) =>
    new Request(`https://s${path}`, {
      method: 'POST',
      headers: { cookie: await ownerCookie(e.db, NOW, MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  /** Joins as a person who accepts what their invitation shows. */
  const join = async (body: { key: string; [field: string]: unknown }) =>
    call(new Request('https://s/members/join', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json' },
      body: JSON.stringify({ accepted: await acceptOf(e.db, body.key), ...body }),
    }));
  const authorities = () => (e.sqlite.query(`SELECT id FROM enrollment_authorities ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id);
  return { e, env, call, asMember, join, authorities };
}

describe('what an invitation grants', () => {
  it('refuses a role named at join time: the invitation decides, never the joiner', async () => {
    const r = rig();
    const key = await issueEnrollmentAuthority(r.e.db, NOW, { issuer: { kind: 'operator' }, role: 'member' });
    const refused = await json(await r.join({ key: key.key, machineId: 'machine_x', role: 'admin' }));
    expect({ joined: refused.joined, code: refused.code }).toEqual({ joined: false, code: 'unknown_field' });
    // The refusal left the invitation unspent: it still works.
    expect((await json(await r.join({ key: key.key, machineId: 'machine_x' }))).role).toBe('member');
  });

  it('refuses an invitation whose stored role is outside the grammar, and leaves it UNSPENT', async () => {
    const r = rig();
    const bent = await issueEnrollmentAuthority(r.e.db, NOW, { issuer: { kind: 'operator' }, role: 'member' });
    r.e.sqlite.query(`UPDATE enrollment_authorities SET role = 'owner' WHERE id = ?`).run(bent.id);

    const refused = await json(await r.join({ key: bent.key, machineId: 'machine_bent' }));
    expect({ joined: refused.joined, code: refused.code }).toEqual({ joined: false, code: 'enrollment_revoked' });
    expect(r.e.sqlite.query(`SELECT COUNT(*) c FROM member_credentials`).get()).toEqual({ c: 0 });

    // Unspent: repairing the row makes the same invitation work, rather than costing a fresh mint.
    expect(r.e.sqlite.query(`SELECT used_at FROM enrollment_authorities WHERE id = ?`).get(bent.id)).toEqual({ used_at: null });
    r.e.sqlite.query(`UPDATE enrollment_authorities SET role = 'member' WHERE id = ?`).run(bent.id);
    expect((await json(await r.join({ key: bent.key, machineId: 'machine_bent' }))).role).toBe('member');
  });
});

describe('what an invitation binds', () => {
  it('refuses a joiner that needs a Project when the invitation carries none, WITHOUT spending it', async () => {
    const r = rig();
    const free = await issueEnrollmentAuthority(r.e.db, NOW, { issuer: { kind: 'operator' }, role: 'member' });

    const refused = await json(await r.join({ key: free.key, machineId: 'machine_np', forProject: true }));
    expect({ joined: refused.joined, code: refused.code }).toEqual({ joined: false, code: 'enrollment_no_project' });
    expect(r.e.sqlite.query(`SELECT COUNT(*) c FROM member_credentials`).get()).toEqual({ c: 0 });

    expect((await json(await r.join({ key: free.key, machineId: 'machine_np' }))).joined).toBe(true);
  });
});

describe('who administers membership', () => {
  it('lets an admin revoke any credential and a member only its own', async () => {
    const r = rig();
    const mine = await issueMemberToken(r.e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, NOW);
    const theirs = await issueMemberToken(r.e.db, { memberId: 'mem_machine_3', machineId: 'machine_3' }, NOW);
    const live = (id: string) => r.e.sqlite.query(`SELECT revoked_at FROM member_credentials WHERE id = ?`).get(id) as { revoked_at: number | null };

    expect(await json(await r.call(await r.asMember(`/api/credentials/${theirs.tokenId}/revoke`)))).toMatchObject({ revoked: false });
    // The actor may have lost admin authority since the request was admitted.
    expect((await revokeCredentialAsMember(r.e.db, 'mem_machine_2', theirs.tokenId, NOW)).revoked).toBe(false);
    expect(live(theirs.tokenId).revoked_at).toBe(null);

    expect(await json(await r.call(await r.asMember(`/api/credentials/${mine.tokenId}/revoke`)))).toMatchObject({ revoked: true });
    expect(live(mine.tokenId).revoked_at).not.toBe(null);
    expect(live(theirs.tokenId).revoked_at).toBe(null);

    expect(await json(await r.call(await asOwnerPost(r.e.db, `/api/credentials/${theirs.tokenId}/revoke`)))).toMatchObject({ revoked: true });
    expect(live(theirs.tokenId).revoked_at).not.toBe(null);
  });

  const ADMIN_ONLY: Array<[string, string, unknown]> = [
    ['mint an invitation', '/api/enrollment', {}],
    ['revoke an invitation', '/api/enrollment/en_x/revoke', undefined],
    ['revoke a member', '/api/members/mem_machine_2/revoke', undefined],
    ['link a member\'s GitHub account', '/api/members/mem_machine_3/link-github', undefined],
  ];

  it('refuses every administrative act to a member, by name, and carries each out for an admin', async () => {
    // What each act looks like when it succeeds, so the admin half asserts an outcome
    // rather than the absence of one refusal.
    const ADMITTED: Record<string, { status: number; body: (b: Record<string, unknown>) => unknown }> = {
      'mint an invitation': { status: 201, body: (b) => ({ role: b.role, projectId: b.projectId }) },
      'revoke an invitation': { status: 200, body: (b) => ({ revoked: b.revoked, revokedBy: b.revokedBy }) },
      'revoke a member': { status: 200, body: (b) => ({ revoked: b.revoked, revokedBy: b.revokedBy }) },
      'link a member\'s GitHub account': { status: 201, body: (b) => ({ key: typeof b.key, expiresAt: typeof b.expiresAt }) },
    };
    const EXPECTED: Record<string, unknown> = {
      'mint an invitation': { role: 'member', projectId: null },
      // No invitation carries that id, so an admin is admitted and told nothing matched.
      'revoke an invitation': { revoked: false, revokedBy: PRINCIPAL.id },
      'revoke a member': { revoked: true, revokedBy: PRINCIPAL.id },
      'link a member\'s GitHub account': { key: 'string', expiresAt: 'number' },
    };
    for (const [what, path, body] of ADMIN_ONLY) {
      const r = rig();
      const refused = await r.call(await r.asMember(path, body));
      expect({ what, status: refused.status, body: await json(refused) })
        .toEqual({ what, status: 403, body: { error: 'not_admin', reason: 'this action is for an admin' } });

      const admitted = await r.call(await asOwnerPost(r.e.db, path, body));
      expect({ what, status: admitted.status, body: ADMITTED[what].body(await json(admitted)) })
        .toEqual({ what, status: ADMITTED[what].status, body: EXPECTED[what] });
    }
  });

  it('mints at member, reserves admin grants to the owner, and refuses any other role', async () => {
    const r = rig();
    expect(await json(await r.call(await asOwnerPost(r.e.db, '/api/enrollment', {})))).toMatchObject({ role: 'member', projectId: null });
    expect((await r.call(await asOwnerPost(r.e.db, '/api/enrollment', { role: 'admin' }))).status).toBe(403);
    expect(r.authorities()).toHaveLength(1);
    r.e.sqlite.run("UPDATE deployment_ownership SET member_id = 'mem_machine_1', revision = 1 WHERE id = 1");
    expect(await json(await r.call(await asOwnerPost(r.e.db, '/api/enrollment', { role: 'admin' })))).toMatchObject({ role: 'admin' });
    expect((await r.call(await asOwnerPost(r.e.db, '/api/enrollment', { role: 'owner' }))).status).toBe(400);
  });
});

describe('invite-expiry', () => {
  it('reclaims an authority revoked with its member, once that revocation is old enough', async () => {
    const r = rig();
    r.e.sqlite.run("UPDATE members SET role = 'admin' WHERE id = 'mem_machine_2'");
    const doomed = await issueEnrollmentAuthority(r.e.db, NOW, { role: 'member', issuer: { kind: 'member', memberId: 'mem_machine_2' } });
    expect(await revokeEnrollmentAuthority(r.e.db, doomed.id, NOW - ENROLLMENT_RETENTION_MS - 1, 'mem_machine_1')).toEqual({ revoked: true });
    expect(await inviteExpiry(r.e.serverEnv, NOW)).toBe(1);
    expect(r.authorities()).toEqual([]);
  });
});
