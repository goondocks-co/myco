import { mintWrite, NO_RUNTIME_CLAIMS, type RuntimeClaims } from '@myco-server-worker/auth/tokens.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { prepareBound } from '@myco-server-worker/db/kernel/statement.js';

/** A real mint, standing in for a machine that joined: its lineage, runtime claims and rotation as the test needs them. */
export async function issueMemberToken(
  db: RelationalStore, member: { memberId: string; machineId: string | null }, nowMs: number,
  lineage: { predecessorId: string; lineageRoot: string; lineageStartedAt: number } | null = null, runtime: RuntimeClaims = NO_RUNTIME_CLAIMS,
  options: { rotates?: boolean } = {},
): Promise<{ token: string; tokenId: string; expiresAt: number }> {
  const { statement, issued } = await mintWrite(db, member, nowMs,
    lineage === null ? { purpose: member.memberId === HARNESS_MEMBER_ID ? 'run' : 'person' } : { succeeds: lineage }, runtime, options);
  await prepareBound(db, statement).run();
  return issued;
}

/** A credential as a Deployment held it before credentials had a purpose: a root, or the successor of `predecessor` in its line. */
export const heldBefore = async (db: RelationalStore, id: string, member: string, machine: string | null = null, predecessor: string | null = null) => {
  await db.prepare(`INSERT INTO member_credentials
  (id,member_id,machine_id,token_hash,issued_at,expires_at,predecessor_id,lineage_root,lineage_started_at,revoked_at) VALUES (?1,?2,?3,?1,1000,9999999999999,?4,COALESCE((SELECT lineage_root FROM member_credentials WHERE id=?4),?1),1000,1)`).bind(id, member, machine, predecessor).run();
  await db.prepare('UPDATE member_credentials SET revoked_at=NULL WHERE id=?1').bind(id).run();
};
