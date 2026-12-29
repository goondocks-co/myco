import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * Enrollment authorities: the invitation a join exchanges for a credential.
 *
 * These assert what a key stores, records and does once revoked; the join tests
 * assert how often one is spent and each refusal of it.
 */
import { describe, it, expect } from 'bun:test';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { ENROLLMENT_KEY_PATTERN, issueEnrollmentAuthority, revokeEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { joinMember } from '@myco-server-worker/auth/join.js';
import { acceptOf } from '../helpers/accepting.js';
import { schemaSqlite } from './helpers/schema-template.js';

function store() {
  const sqlite = schemaSqlite();
  return { db: sqliteRelationalStore(sqlite), sqlite };
}
const NOW = 1_700_000_000_000;

/** Exchanges a key through the one join that spends it, answering what the wire carries. */
async function joined(db: ServerEnv['db'], key: string, now: number, machineId: string): Promise<{ joined: boolean; code?: string }> {
  return joinMember({ db, now }, { key, machineId, accepted: await acceptOf(db, key, now) });
}

describe('enrollment authorities', () => {
  it('mints 256 bits of entropy and stores only the digest', async () => {
    const { db, sqlite } = store();
    const issued = await issueEnrollmentAuthority(db, NOW, { issuer: { kind: 'operator' }, role: 'member' });
    expect(ENROLLMENT_KEY_PATTERN.test(issued.key)).toBe(true);
    const row = sqlite.query(`SELECT key_hash FROM enrollment_authorities WHERE id = ?`).get(issued.id) as { key_hash: string };
    expect(row.key_hash).toBe(await sha256Hex(MYCO_TOKENS.invitation.digestInput(issued.key)));
    // The raw key is nowhere in the row.
    const all = JSON.stringify(sqlite.query(`SELECT * FROM enrollment_authorities`).all());
    expect(all.includes(issued.key)).toBe(false);
  });

  it('records which runtime spent it, for operator provenance', async () => {
    const { db, sqlite } = store();
    const issued = await issueEnrollmentAuthority(db, NOW, { issuer: { kind: 'operator' }, role: 'member' });
    await joined(db, issued.key, NOW, 'laptop-1');
    const row = sqlite.query(`SELECT used_by_runtime, used_at FROM enrollment_authorities WHERE id = ?`).get(issued.id) as { used_by_runtime: string; used_at: number };
    expect({ runtime: row.used_by_runtime, usedAt: row.used_at }).toEqual({ runtime: 'laptop-1', usedAt: NOW });
  });

  it('refuses a revoked key, and revoking a spent key reports no change', async () => {
    const { db } = store();
    const a = await issueEnrollmentAuthority(db, NOW, { issuer: { kind: 'operator' }, role: 'member' });
    expect(await revokeEnrollmentAuthority(db, a.id, NOW, 'mem_machine_1')).toEqual({ revoked: true });
    expect(await joined(db, a.key, NOW, 'r')).toMatchObject({ joined: false, code: 'enrollment_revoked' });

    const b = await issueEnrollmentAuthority(db, NOW, { issuer: { kind: 'operator' }, role: 'member' });
    await joined(db, b.key, NOW, 'r');
    expect(await revokeEnrollmentAuthority(db, b.id, NOW, 'mem_machine_1')).toEqual({ revoked: false });
  });
});
