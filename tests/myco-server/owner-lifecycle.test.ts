import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { changeMemberRole, ownershipPreview, transferOwnership, bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { issueIdentityLinkAuthority, spendIdentityLinkAuthority, memberOfSession } from '@myco-server-worker/auth/identity-link.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { insertTelemetryKey, rotateTelemetryKey, telemetryKeyForHash, telemetryKeys } from '@myco-server-worker/db/telemetry/keys.js';
import { revokeCredentialAsMember, revokeMachineCredentialsAsMember } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { envelope, memberPost, sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { schemaSqlite } from './helpers/schema-image.js';
import { READMISSION_STEP } from '@myco-server-worker/db/schema-steps-readmission.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { changingAtStatement } from './helpers/store-faults.js';

const OWNER = 'mem_machine_1';
const ADMIN = 'mem_machine_2';
const MEMBER = 'mem_machine_3';
const NOW = Date.now();

async function rig() {
  const f = sqliteEnv();
  f.sqlite.run("UPDATE members SET github_id='9002',role='admin' WHERE id=?", [ADMIN]);
  f.sqlite.run("UPDATE members SET github_id='9003',role='member' WHERE id=?", [MEMBER]);
  await bootstrapOwnership(f.db, OWNER, OWNER, '0', NOW);
  return f;
}

async function request(db: ReturnType<typeof sqliteEnv>['db'], env: unknown, sub: string, path: string, body: unknown) {
  return worker.fetch(new Request(`https://s${path}`, { method: 'POST', headers: {
    cookie: await ownerCookie(db, Date.now(), sub), origin: 'https://s', 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json',
  }, body: JSON.stringify(body) }), env as never);
}

describe('owner lifecycle mutation gates', () => {
  it('rechecks transfer target liveness and role actor authority at the conditional writes', async () => {
    for (const kind of ['transfer', 'role'] as const) {
      const f = sqliteEnv();
      try {
        f.sqlite.run("UPDATE members SET github_id='9002',role='admin' WHERE id=?", [ADMIN]);
        f.sqlite.run("UPDATE members SET role='member' WHERE id=?", [MEMBER]);
        await bootstrapOwnership(f.db, OWNER, OWNER, '0', NOW);
        const raced = changingAtStatement(f.db, kind === 'transfer' ? 'ownership.transferAdmitted' : 'ownership.roleChangeAdmitted', () => {
          if (kind === 'transfer') f.sqlite.run('UPDATE members SET revoked_at=? WHERE id=?', [NOW, ADMIN]);
          else f.sqlite.run('UPDATE deployment_ownership SET member_id=?,revision=revision+1 WHERE id=1', [ADMIN]);
        });
        await expect(kind === 'transfer' ? transferOwnership(raced.store, OWNER, ADMIN, '1', NOW)
          : changeMemberRole(raced.store, OWNER, MEMBER, 'admin', '0', NOW)).rejects.toThrow('revision_conflict');
        expect(raced.landed()).toBe(true);
        expect(f.sqlite.query('SELECT COUNT(*) AS n FROM member_role_audit').get()).toEqual({ n: 0 });
        expect(f.sqlite.query('SELECT role,role_revision FROM members WHERE id=?').get(MEMBER)).toEqual({ role: 'member', role_revision: 0 });
        if (kind === 'transfer') expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: OWNER, revision: '1' });
      } finally { f.sqlite.close(); }
    }
  });

  it('rejects revoked, unlinked and non-admin transfer targets without changing ownership', async () => {
    const f = await rig();
    try {
      for (const state of ["revoked_at=1", "revoked_at=NULL,github_id=NULL", "github_id='9002',role='member'"]) {
        f.sqlite.run(`UPDATE members SET ${state} WHERE id=?`, [ADMIN]);
        await expect(transferOwnership(f.db, OWNER, ADMIN, '1', NOW)).rejects.toThrow('invalid_owner');
        expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: OWNER, revision: '1' });
      }
      expect(f.sqlite.query('SELECT COUNT(*) AS n FROM deployment_ownership_audit').get()).toEqual({ n: 1 });
    } finally { f.sqlite.close(); }
  });

  it('retains the last linked administrator when the recorded owner requires account recovery', async () => {
    const f = await rig();
    try {
      f.sqlite.run('UPDATE members SET github_id=NULL WHERE id=?', [OWNER]);
      await expect(changeMemberRole(f.db, OWNER, ADMIN, 'member', '0', NOW)).rejects.toThrow('revision_conflict');
      expect(await revokeMember(f.db, ADMIN, OWNER, NOW)).toEqual({ ok: false, reason: 'last_admin' });
      expect(f.sqlite.query('SELECT role,revoked_at,role_revision FROM members WHERE id=?').get(ADMIN)).toEqual({ role: 'admin', revoked_at: null, role_revision: 0 });
    } finally { f.sqlite.close(); }
  });

  it('transfers once under revision, preserves old admin rights and attributes the complete audit', async () => {
    const f = await rig();
    try {
      const transfers = await Promise.allSettled([
        transferOwnership(f.db, OWNER, ADMIN, '1', NOW),
        transferOwnership(f.db, OWNER, ADMIN, '1', NOW + 1),
      ]);
      expect(transfers.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: ADMIN, revision: '2' });
      expect(f.sqlite.query('SELECT role FROM members WHERE id=?').get(OWNER)).toEqual({ role: 'admin' });
      expect(f.sqlite.query('SELECT revision,member_id,actor_id,previous_member_id,operation FROM deployment_ownership_audit ORDER BY revision').all()).toEqual([
        { revision: 1, member_id: OWNER, actor_id: OWNER, previous_member_id: null, operation: 'bootstrap' },
        { revision: 2, member_id: ADMIN, actor_id: OWNER, previous_member_id: OWNER, operation: 'transfer' },
      ]);
      await expect(transferOwnership(f.db, ADMIN, OWNER, '1', NOW)).rejects.toThrow('revision_conflict');
    } finally { f.sqlite.close(); }
  });

  it('rolls back ownership and roles when their receipt fails', async () => {
    const f = await rig();
    try {
      f.sqlite.run("CREATE TRIGGER refuse_transfer BEFORE INSERT ON deployment_ownership_audit WHEN NEW.operation='transfer' BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
      await expect(transferOwnership(f.db, OWNER, ADMIN, '1', NOW)).rejects.toThrow('receipt failure');
      expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: OWNER, revision: '1' });
      f.sqlite.run("CREATE TRIGGER refuse_role BEFORE INSERT ON member_role_audit BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
      await expect(changeMemberRole(f.db, OWNER, MEMBER, 'admin', '0', NOW)).rejects.toThrow('receipt failure');
      expect(f.sqlite.query('SELECT role,role_revision FROM members WHERE id=?').get(MEMBER)).toEqual({ role: 'member', role_revision: 0 });
    } finally { f.sqlite.close(); }
  });

  it('revisioned role promotion and demotion preserve attribution and refuse the active owner', async () => {
    const f = await rig();
    try {
      expect(await changeMemberRole(f.db, OWNER, MEMBER, 'admin', '0', NOW)).toEqual({ memberId: MEMBER, role: 'admin', roleRevision: '1' });
      await expect(changeMemberRole(f.db, OWNER, MEMBER, 'member', '0', NOW)).rejects.toThrow('revision_conflict');
      expect(await changeMemberRole(f.db, OWNER, MEMBER, 'member', '1', NOW + 1)).toEqual({ memberId: MEMBER, role: 'member', roleRevision: '2' });
      await expect(changeMemberRole(f.db, OWNER, OWNER, 'member', '0', NOW)).rejects.toThrow('active_owner');
      expect(f.sqlite.query('SELECT member_id,revision,previous_role,role,actor_id FROM member_role_audit ORDER BY revision').all()).toEqual([
        { member_id: MEMBER, revision: 1, previous_role: 'member', role: 'admin', actor_id: OWNER },
        { member_id: MEMBER, revision: 2, previous_role: 'admin', role: 'member', actor_id: OWNER },
      ]);
    } finally { f.sqlite.close(); }
  });

  it('lets the owner alone re-admit a removed person, with their projects and account, and nothing they had before', async () => {
    const f = await rig();
    try {
      const env = { ...f.env, ...OWNER_ENV };
      const readmit = (sub: string, revision: string) => request(f.db, env, sub, `/api/members/${ADMIN}/role`, { role: 'admin', expected_revision: revision });
      const link = async (key: string, sub: string) => (await request(f.db, env, sub, '/auth/link', { key, confirm: true })).json();
      f.sqlite.run("UPDATE members SET role='admin' WHERE id=?", [MEMBER]);
      f.sqlite.run('INSERT INTO machine_claims (machine_id,member_id,claimed_at) VALUES (?,?,?)', ['machine_2', ADMIN, NOW]);
      const machine = await issueMemberToken(f.db, { memberId: ADMIN, machineId: 'machine_2' }, NOW);
      const made = (await issueIdentityLinkAuthority(f.db, 'mem_machine_4', NOW, { issuedBy: ADMIN }))!;
      const invited = await (await request(f.db, env, '9002', '/api/enrollment', {})).json() as { key: string };
      const projects = () => f.sqlite.query('SELECT project_id FROM project_memberships WHERE member_id=? ORDER BY 1').all(ADMIN);
      const signedIn = async (iat: number) => { const cookie = await ownerCookie(f.db, iat, '9002');
        return async (path = '/auth/me') => (await worker.fetch(new Request(`https://s${path}`, { headers: { cookie, 'cf-connecting-ip': '1.2.3.4' } }), env as never)).status; };
      const sendsWith = (actor: string, hash: string) => insertTelemetryKey(f.db, { id: `tk_${hash}`, hash, label: hash, actor, now: NOW });
      const keyWorks = async (hash: string) => await telemetryKeyForHash(f.db, hash, Date.now()) !== null;
      await sendsWith(ADMIN, 'theirs');
      await sendsWith(OWNER, 'owners');
      const browser = await signedIn(NOW);
      expect([await browser(), await keyWorks('theirs')]).toEqual([200, true]);
      const before = projects();
      expect(await revokeMember(f.db, ADMIN, OWNER, NOW)).toEqual({ ok: true });
      expect([await keyWorks('theirs'), await keyWorks('owners')]).toEqual([false, true]);
      // A removal an earlier release made left the person's keys open.
      await sendsWith(ADMIN, 'left');
      expect((await telemetryKeys(f.db, Date.now())).find(({ id }) => id === 'tk_left')!.undelivered).toBe('creator_left');

      const again = (await issueIdentityLinkAuthority(f.db, 'mem_machine_4', NOW, { issuedBy: OWNER }))!;
      expect(await link(again.key, '9002')).toEqual({ error: 'account_removed' });
      expect(await (await readmit('9003', '1')).json()).toEqual({ error: 'not_owner' });
      // The revision reviewed before the removal re-admits nobody.
      expect(await (await readmit('583231', '0')).json()).toEqual({ error: 'revision_conflict' });
      f.sqlite.run("INSERT OR IGNORE INTO members(id,created_at,role) VALUES ('mem_harness',?,'admin')", [NOW]);
      f.sqlite.run("UPDATE members SET revoked_at=? WHERE id='mem_harness'", [NOW]);
      await expect(changeMemberRole(f.db, OWNER, 'mem_harness', 'admin', '0', NOW)).rejects.toThrow('invalid_member');
      expect(await memberOfSession(f.db, { sub: '9002', iat: Date.now() })).toBeNull();

      expect(await (await readmit('583231', '1')).json()).toEqual({ memberId: ADMIN, role: 'admin', roleRevision: '2' });
      expect(await memberOfSession(f.db, { sub: '9002', iat: Date.now() })).toMatchObject({ id: ADMIN, role: 'admin' });
      expect(projects()).toEqual(before);
      expect([await keyWorks('left'), await keyWorks('theirs'), await keyWorks('owners')]).toEqual([false, false, true]);
      expect([await browser(), await browser('/api/members')]).toEqual([401, 401]);
      const { at } = f.sqlite.query('SELECT readmitted_at AS at FROM members WHERE id=?').get(ADMIN) as { at: number };
      const signedInAgain = await signedIn(at);
      expect([await (await signedIn(at - 1))(), await signedInAgain(), await signedInAgain('/api/members')]).toEqual([401, 200, 200]);
      expect(f.sqlite.query('SELECT member_id,revision,previous_role,role,actor_id FROM member_role_audit').all()).toEqual([
        { member_id: ADMIN, revision: 2, previous_role: 'admin', role: 'admin', actor_id: OWNER }]);
      expect((await worker.fetch(memberPost(machine.token, {}, '/members/roles'), env as never)).status).toBe(401);
      expect(await link(made.key, '9004')).toEqual({ error: 'link_denied' });
      const joined = await worker.fetch(new Request('https://s/members/join', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
        body: JSON.stringify({ key: invited.key, machineId: 'machine_9' }) }), env as never);
      expect(await joined.json()).toMatchObject({ joined: false });
      // A rotation that began before the re-admission makes no key that outlives it.
      f.sqlite.run("UPDATE telemetry_keys SET expires_at=? WHERE id='tk_left'", [at]);
      expect(await rotateTelemetryKey(f.db, { prior: 'tk_left', id: 'tk_next', hash: 'next', now: at - 1 })).toBeNull();
      await sendsWith(ADMIN, 'new');
      await changeMemberRole(f.db, OWNER, ADMIN, 'member', '2', Date.now() + 1_000);
      expect([await signedInAgain(), await keyWorks('new')], 'a role change signs nobody out and ends no key').toEqual([200, true]);
    } finally { f.sqlite.close(); }
  });

  it('ends at the upgrade what a removal by an earlier release left open', async () => {
    const sqlite = schemaSqlite({ through: READMISSION_STEP.version - 1 });
    try {
      for (const [id, revoked] of [['gone', NOW], ['here', null]] as const) {
        sqlite.run("INSERT INTO members(id,created_at,role,revoked_at,revoked_by) VALUES (?,1,'admin',?,?)", [id, revoked, revoked && 'here']);
        sqlite.run('INSERT INTO identity_link_authorities(id,key_hash,member_id,created_at,expires_at,issued_by) VALUES (?1,?1,?2,1,?3,?2)', [`by-${id}`, id, NOW + 1]);
      }
      await applySchemaSteps(sqliteRelationalStore(sqlite), [READMISSION_STEP]);
      expect(sqlite.query('SELECT id,role_revision FROM members ORDER BY id').all()).toEqual([{ id: 'gone', role_revision: 1 }, { id: 'here', role_revision: 0 }]);
      expect(sqlite.query('SELECT id,revoked_at,revoked_by FROM identity_link_authorities ORDER BY id').all()).toEqual([
        { id: 'by-gone', revoked_at: NOW, revoked_by: 'here' }, { id: 'by-here', revoked_at: null, revoked_by: null }]);
    } finally { sqlite.close(); }
  });

  it('refuses non-owner admins and members on both transports before any mutation', async () => {
    const f = await rig();
    try {
      const env = { ...f.env, ...OWNER_ENV };
      for (const [id, sub] of [[ADMIN, '9002'], [MEMBER, '9003']]) {
        const machine = id === ADMIN ? 'machine_2' : 'machine_3';
        f.sqlite.run('INSERT INTO machine_claims (machine_id,member_id,claimed_at) VALUES (?,?,?)', [machine, id!, NOW]);
        const issued = await issueMemberToken(f.db, { memberId: id!, machineId: machine }, NOW);
        await expect(transferOwnership(f.db, id!, ADMIN, '1', NOW)).rejects.toThrow('not_owner');
        await expect(changeMemberRole(f.db, id!, MEMBER, 'admin', '0', NOW)).rejects.toThrow('not_owner');
        for (const [dashboard, member, body] of [
          ['/api/ownership/transfer', '/members/ownership/transfer', { member_id: ADMIN, expected_revision: '1' }],
          [`/api/members/${MEMBER}/role`, '/members/roles', { member_id: MEMBER, role: 'admin', expected_revision: '0' }],
        ] as const) {
          const start = f.executed.length;
          expect((await request(f.db, env, sub!, dashboard, body)).status).toBe(403);
          expect(await (await worker.fetch(memberPost(issued.token, body, member), env)).json()).toMatchObject({ persisted: false });
          expect(f.executed.slice(start).filter(sql => /UPDATE members SET role|UPDATE deployment_ownership|INSERT INTO member_role_audit/.test(sql))).toEqual([]);
        }
      }
      expect(f.sqlite.query('SELECT COUNT(*) AS n FROM member_role_audit').get()).toEqual({ n: 0 });
      expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: OWNER, revision: '1' });
    } finally { f.sqlite.close(); }
  });

  for (const [act, dashboard, member, statement] of [
    ['transfer', '/api/ownership/transfer', '/members/ownership/transfer', 'ownership.transfer'], ['role change', `/api/members/${MEMBER}/role`, '/members/roles', 'ownership.roleChange'],
  ] as const) it(`answers a ${act} that another transfer beats as a conflict on both transports, and leaves the receipts of the winner alone`, async () => {
    for (const wire of [false, true]) {
      const f = await rig();
      try {
        const body = act === 'transfer' ? { member_id: ADMIN, expected_revision: '1' } : { member_id: MEMBER, role: 'admin', expected_revision: '0' };
        const { token } = await issueMemberToken(f.db, { memberId: OWNER, machineId: 'machine_1' }, NOW);
        const raced = changingAtStatement(f.db, statement, () => transferOwnership(f.db, OWNER, ADMIN, '1', NOW));
        const asked = wire ? memberPost(token, body, member) : new Request(`https://s${dashboard}`, { method: 'POST', body: JSON.stringify(body),
          headers: { cookie: await ownerCookie(f.db, Date.now()), origin: 'https://s', 'content-type': 'application/json' } });
        const response = await createServer({ now: Date.now, sourceOf: () => 'test', fetchImpl: fetch }).handleRequest(asked, { ...f.serverEnv, db: raced.store, secrets: OWNER_ENV });
        expect({ landed: raced.landed(), status: response.status, answer: await response.json() })
          .toEqual({ landed: true, status: wire ? 200 : 409, answer: wire ? { persisted: false, code: 'revision_conflict', reason: 'revision_conflict' } : { error: 'revision_conflict' } });
        expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: ADMIN, revision: '2' });
        expect(f.sqlite.query('SELECT (SELECT COUNT(*) FROM deployment_ownership_audit) AS transfers,(SELECT COUNT(*) FROM member_role_audit) AS roles').get()).toEqual({ transfers: 2, roles: 0 });
      } finally { f.sqlite.close(); }
    }
  });

  it('races transfers against revocations without removing the active owner or recoverable admin', async () => {
    const f = await rig();
    try {
      const results = await Promise.allSettled([
        transferOwnership(f.db, OWNER, ADMIN, '1', NOW),
        revokeMember(f.db, ADMIN, OWNER, NOW),
        revokeMember(f.db, OWNER, OWNER, NOW),
      ]);
      expect(results).toHaveLength(3);
      const owner = (await ownershipPreview(f.db)).ownerMemberId;
      expect(f.sqlite.query('SELECT role,revoked_at,github_id IS NOT NULL AS linked FROM members WHERE id=?').get(owner!))
        .toEqual({ role: 'admin', revoked_at: null, linked: 1 });
      expect(f.sqlite.query("SELECT COUNT(*) AS n FROM members WHERE role='admin' AND revoked_at IS NULL AND github_id IS NOT NULL").get()).toMatchObject({ n: expect.any(Number) });
      expect((f.sqlite.query("SELECT COUNT(*) AS n FROM members WHERE role='admin' AND revoked_at IS NULL AND github_id IS NOT NULL").get() as { n: number }).n).toBeGreaterThanOrEqual(1);
    } finally { f.sqlite.close(); }
  });

  it('stopping owner credentials preserves dashboard recovery and never revokes membership', async () => {
    const f = await rig();
    try {
      f.sqlite.run('INSERT INTO machine_claims (machine_id,member_id,claimed_at) VALUES (?,?,?)', ['machine_owner', OWNER, NOW]);
      const token = await issueMemberToken(f.db, { memberId: OWNER, machineId: 'machine_owner' }, NOW);
      expect(await revokeCredentialAsMember(f.db, ADMIN, token.tokenId, NOW)).toMatchObject({ revoked: false });
      expect(await revokeMachineCredentialsAsMember(f.db, ADMIN, 'machine_owner', NOW)).toMatchObject({ revoked: 0 });
      expect(await revokeCredentialAsMember(f.db, OWNER, token.tokenId, NOW)).toMatchObject({ revoked: true });
      expect(await memberOfSession(f.db, { sub: '583231', iat: Date.now() })).toMatchObject({ id: OWNER, role: 'admin' });
      expect(await revokeMember(f.db, OWNER, OWNER, NOW)).toEqual({ ok: false, reason: 'active_owner' });
    } finally { f.sqlite.close(); }
  });
});

describe('owner bootstrap and migration gates', () => {
  it.each([
    { name: 'solo linked admin', rows: [[OWNER, 'admin', '583231', null]], proposal: OWNER },
    { name: 'multiple linked admins', rows: [[OWNER, 'admin', '583231', null], [ADMIN, 'admin', '9002', null]], proposal: null },
    { name: 'revoked linked admin', rows: [[OWNER, 'admin', '583231', 1]], proposal: null },
    { name: 'missing linked account', rows: [[OWNER, 'admin', null, null]], proposal: null },
    { name: 'linked plain member', rows: [[OWNER, 'member', '583231', null]], proposal: null },
  ])('$name migration preserves exact rights and proposes without choosing', async ({ rows, proposal }) => {
    const sqlite = schemaSqlite({ through: 72, foreignKeys: false });
    try {
      for (const [id, role, github, revoked] of rows) sqlite.run('INSERT INTO members (id,role,github_id,revoked_at,created_at) VALUES (?,?,?,?,0)', [id!, role!, github!, revoked!]);
      const before = sqlite.query('SELECT id,role,github_id,revoked_at FROM members ORDER BY id').all();
      for (const sql of SCHEMA_STEPS.find(s => s.version === 73)!.statements) sqlite.exec(sql);
      const db = sqliteRelationalStore(sqlite);
      expect(sqlite.query('SELECT id,role,github_id,revoked_at FROM members ORDER BY id').all()).toEqual(before);
      expect(await ownershipPreview(db)).toMatchObject({ ownerMemberId: null, revision: '0', proposalMemberId: proposal });
      expect(sqlite.query('SELECT bootstrap_mode FROM deployment_ownership').get()).toEqual({ bootstrap_mode: 'selection' });
      await expect(changeMemberRole(db, OWNER, OWNER, 'admin', '0', NOW)).rejects.toThrow('owner_pending');
    } finally { sqlite.close(); }
  });

  it.each([
    { name: 'fresh link completion atomically records the owner and audit', fresh: true },
    { name: 'link completion on an existing unlinked store only proposes', fresh: false },
  ])('$name', async ({ fresh }) => {
    const sqlite = schemaSqlite({ foreignKeys: false, through: fresh ? undefined : 72 });
    try {
      sqlite.run("INSERT INTO members (id,role,created_at) VALUES (?,'admin',0)", [OWNER]);
      const db = sqliteRelationalStore(sqlite);
      if (!fresh) await applySchemaSteps(db);
      const key = (await issueIdentityLinkAuthority(db, OWNER, NOW))!;
      expect(await spendIdentityLinkAuthority(db, key.key, '583231', NOW + 1)).toMatchObject({ ok: true });
      expect(await ownershipPreview(db)).toMatchObject({ ownerMemberId: fresh ? OWNER : null, revision: fresh ? '1' : '0', proposalMemberId: fresh ? null : OWNER });
      expect(sqlite.query('SELECT COUNT(*) AS n FROM deployment_ownership_audit').get()).toEqual({ n: fresh ? 1 : 0 });
    } finally { sqlite.close(); }
  });

  it('capture never chooses or promotes an owner', async () => {
    const f = sqliteEnv();
    try {
      const token = await issueMemberToken(f.db, { memberId: OWNER, machineId: 'machine_1' }, NOW);
      const before = f.sqlite.query('SELECT id,role,role_revision FROM members ORDER BY id').all();
      expect(await (await worker.fetch(memberPost(token.token, envelope()), f.env)).json()).toMatchObject({ persisted: true });
      expect(await ownershipPreview(f.db)).toMatchObject({ ownerMemberId: null, revision: '0' });
      expect(f.sqlite.query('SELECT id,role,role_revision FROM members ORDER BY id').all()).toEqual(before);
    } finally { f.sqlite.close(); }
  });

  it('fresh link rolls back the identity and owner if the ownership receipt fails', async () => {
    const sqlite = schemaSqlite({ foreignKeys: false });
    try {
      sqlite.run("INSERT INTO members (id,role,created_at) VALUES (?,'admin',0)", [OWNER]);
      sqlite.run("CREATE TRIGGER refuse_first_owner BEFORE INSERT ON deployment_ownership_audit BEGIN SELECT RAISE(ABORT,'receipt failure'); END");
      const db = sqliteRelationalStore(sqlite);
      const key = (await issueIdentityLinkAuthority(db, OWNER, NOW))!;
      await expect(spendIdentityLinkAuthority(db, key.key, '583231', NOW)).rejects.toThrow('receipt failure');
      expect(sqlite.query('SELECT github_id FROM members WHERE id=?').get(OWNER)).toEqual({ github_id: null });
      expect(await ownershipPreview(db)).toMatchObject({ ownerMemberId: null, revision: '0' });
    } finally { sqlite.close(); }
  });
});
