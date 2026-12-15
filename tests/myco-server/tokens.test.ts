import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { describe, it, expect } from 'bun:test';
import { MEMBER_TOKEN_BYTES, MEMBER_TOKEN_TTL_MS, MEMBER_TOKEN_PATTERN, MEMBER_TOKEN_REFRESH_WINDOW_MS, MEMBER_LINEAGE_IDLE_MS, mintMemberToken, revokeCredentialAsMember, revokeMemberLineage, authenticateServerMemberToken } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { TOKEN_ID_PREFIX } from '@myco-server-worker/constants.js';
import { SchemaMismatchError } from '@myco-server-worker/telemetry.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { authRow, noMemberRow } from './helpers/rows.js';
import { sqliteEnv } from './helpers/fixtures.js';

/** The two principals the revoke path dispatches on. */
const ADMIN = { id: 'mem_machine_1', label: 'machine_1', role: 'admin' as const };
const MEMBER = { id: 'mem_machine_2', label: 'machine_2', role: 'member' as const };

/** A store whose every read answers the one row, singly or in a batch, as a real store does. */
const fakeDb = (row: Record<string, unknown> | null) => {
  const answer = async () => ({ results: row === null ? [] : [row], meta: { changes: 0 } });
  const statement = { first: async () => row, run: answer, all: answer };
  return { prepare: () => ({ bind: () => statement }), batch: async (statements: unknown[]) => Promise.all(statements.map(answer)) } as any;
};

describe('member tokens', () => {
  it('mints at the entropy floor with a url-safe charset matching the admission pattern', () => {
    expect(MEMBER_TOKEN_BYTES).toBeGreaterThanOrEqual(32);
    expect(mintMemberToken()).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(mintMemberToken()).not.toBe(mintMemberToken());
    for (let i = 0; i < 50; i++) expect(mintMemberToken()).toMatch(MEMBER_TOKEN_PATTERN);
    expect(`${mintMemberToken()}x`).not.toMatch(MEMBER_TOKEN_PATTERN);
    expect(mintMemberToken().length).toBe(MYCO_TOKENS.member.prefix.length + Math.ceil((MEMBER_TOKEN_BYTES * 4) / 3));
  });

  it('bounds the credential lifetime, the refresh window, a lineage\'s inactivity, and the write volume', () => {
    expect(MEMBER_TOKEN_TTL_MS).toBeGreaterThan(0);
    expect(MEMBER_TOKEN_TTL_MS).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000);
    expect(MEMBER_TOKEN_REFRESH_WINDOW_MS).toBe(MEMBER_TOKEN_TTL_MS / 4);
    expect(MEMBER_LINEAGE_IDLE_MS).toBe(90 * 24 * 60 * 60 * 1000);
    // Longer than a token lives, so the inactivity bound never refuses a live token: the refresh reads it for a lapsed one alone.
    expect(MEMBER_LINEAGE_IDLE_MS).toBeGreaterThan(MEMBER_TOKEN_TTL_MS);
  });

  it('stores the random part digest and preserves lineage when issuing a successor', async () => {
    const e = sqliteEnv();
    try {
      const member = { memberId: 'mem_machine_1', machineId: 'machine_1' };
      const root = await issueMemberToken(e.db, member, 1_000);
      expect(root.tokenId.startsWith(TOKEN_ID_PREFIX)).toBe(true);
      const next = await issueMemberToken(e.db, member, 5_000,
        { predecessorId: root.tokenId, lineageRoot: root.tokenId, lineageStartedAt: 1_000 });
      for (const credential of [root, next]) {
        const stored = e.sqlite.query('SELECT * FROM member_credentials WHERE id=?').get(credential.tokenId);
        expect(stored).toMatchObject({
          token_hash: await sha256Hex(MYCO_TOKENS.member.digestInput(credential.token)),
          expires_at: (credential === root ? 1_000 : 5_000) + MEMBER_TOKEN_TTL_MS,
          predecessor_id: credential === root ? null : root.tokenId, lineage_root: root.tokenId, lineage_started_at: 1_000, rotates: 1,
        });
      }
    } finally { e.sqlite.close(); }
  });

  it('revokes the direct rows of one lineage and returns zero for a repeat or absent lineage', async () => {
    const e = sqliteEnv();
    try {
      const member = { memberId: 'mem_machine_1', machineId: 'machine_1' };
      const root = await issueMemberToken(e.db, member, 1_000);
      const middle = await issueMemberToken(e.db, member, 2_000, { predecessorId: root.tokenId, lineageRoot: root.tokenId, lineageStartedAt: 1_000 });
      await issueMemberToken(e.db, member, 3_000, { predecessorId: middle.tokenId, lineageRoot: root.tokenId, lineageStartedAt: 1_000 });
      expect(await revokeMemberLineage(e.db, middle.tokenId, 9_000, member.memberId)).toEqual({ revoked: 3 });
      expect(await revokeMemberLineage(e.db, root.tokenId, 9_001, member.memberId)).toEqual({ revoked: 0 });
      expect(await revokeMemberLineage(e.db, 'mt_missing', 9_001, member.memberId)).toEqual({ revoked: 0 });
    } finally { e.sqlite.close(); }
  });

  it('revokes an admitted lineage, preserves other members for ordinary callers, and refuses unknown credentials', async () => {
    const e = sqliteEnv();
    try {
      e.sqlite.run("UPDATE members SET role='member' WHERE id='mem_machine_2'");
      const own = await issueMemberToken(e.db, { memberId: MEMBER.id, machineId: 'machine_2' }, 1_000);
      const successor = await issueMemberToken(e.db, { memberId: MEMBER.id, machineId: 'machine_2' }, 2_000,
        { predecessorId: own.tokenId, lineageRoot: own.tokenId, lineageStartedAt: 1_000 });
      const other = await issueMemberToken(e.db, { memberId: ADMIN.id, machineId: 'machine_1' }, 1_000);
      expect(await revokeCredentialAsMember(e.db, MEMBER.id, other.tokenId, 9_000)).toEqual({ revoked: false, revokedBy: MEMBER.id });
      expect(await revokeCredentialAsMember(e.db, MEMBER.id, successor.tokenId, 9_000)).toEqual({ revoked: true, revokedBy: MEMBER.id });
      expect(e.sqlite.query('SELECT id FROM member_credentials WHERE revoked_by = ? ORDER BY id').all(MEMBER.id)).toEqual([own.tokenId, successor.tokenId].sort().map(id => ({ id })));
      expect(await revokeCredentialAsMember(e.db, ADMIN.id, other.tokenId, 9_000)).toEqual({ revoked: true, revokedBy: ADMIN.id });
      expect(await revokeCredentialAsMember(e.db, ADMIN.id, 'mt_missing', 9_000)).toEqual({ revoked: false, revokedBy: ADMIN.id });
    } finally { e.sqlite.close(); }
  });

  it('authenticates a live token digest and returns its bound machine, lifetime, lineage, predecessor and first use', async () => {
    const digest = await sha256Hex(MYCO_TOKENS.member.digestInput(mintMemberToken()));
    expect(await authenticateServerMemberToken(fakeDb(authRow()), digest, 1_000))
      .toEqual({ memberId: 'mem_1', tokenId: 'mt_1', machineId: 'machine_1', expiresAt: 2_000, lineageRoot: 'mt_1', lineageStartedAt: 1_000, predecessorId: null, firstUsedAt: null, runtime: { runtimeLabel: null, runtimeKind: null }, rotates: true });
    expect(await authenticateServerMemberToken(fakeDb(authRow({ predecessor_id: 'mt_0', lineage_root: 'mt_0', lineage_started_at: 500, first_used_at: 900,
        machine_settings_revision: 7, machine_settings_order: 14, machine_update_order: 13, machine_update_pending: 1, machine_settings_supported: 1 })), digest, 1_000))
      .toMatchObject({ predecessorId: 'mt_0', lineageRoot: 'mt_0', lineageStartedAt: 500, firstUsedAt: 900,
        machineSettings: { revision: 7, order: 14, updateOrder: 13, pending: true, supported: true } });
  });

  it('rejects expired, revoked, unknown, and lineage-less tokens', async () => {
    const digest = await sha256Hex(MYCO_TOKENS.member.digestInput(mintMemberToken()));
    expect(await authenticateServerMemberToken(fakeDb(authRow({ expires_at: 500 })), digest, 1_000)).toBeNull();
    expect(await authenticateServerMemberToken(fakeDb(authRow({ revoked_at: 900 })), digest, 1_000)).toBeNull();
    expect(await authenticateServerMemberToken(fakeDb(noMemberRow()), digest, 1_000)).toBeNull();
    expect(await authenticateServerMemberToken(fakeDb(authRow({ lineage_root: null })), digest, 1_000)).toBeNull();
    expect(await authenticateServerMemberToken(fakeDb(authRow({ lineage_started_at: null })), digest, 1_000)).toBeNull();
  });

  it('refuses to authenticate against a database at another schema version, whether or not the token exists', async () => {
    const digest = await sha256Hex(MYCO_TOKENS.member.digestInput(mintMemberToken()));
    await expect(authenticateServerMemberToken(fakeDb(authRow({ schema_version: '0' })), digest, 1_000)).rejects.toBeInstanceOf(SchemaMismatchError);
    await expect(authenticateServerMemberToken(fakeDb(noMemberRow({ schema_version: '0' })), digest, 1_000)).rejects.toBeInstanceOf(SchemaMismatchError);
    await expect(authenticateServerMemberToken(fakeDb(null), digest, 1_000)).rejects.toBeInstanceOf(SchemaMismatchError);
  });
});
