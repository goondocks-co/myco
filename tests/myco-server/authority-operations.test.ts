import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { describe, expect, it } from 'bun:test';
import { activateSuccessor, detectLineageReplay, refreshMemberToken } from '@myco-server-worker/auth/tokens.js';
import { commit } from '@myco-server-worker/db/index.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { seededSqlite } from './helpers/d1.js';
import { issueMemberToken } from './helpers/member-token.js';

const NOW = 1_800_000_000_000;

function rig() {
  const sqlite = seededSqlite();
  return { sqlite, db: sqliteRelationalStore(sqlite) };
}

describe('credential activation', () => {
  async function lineage() {
    const f = rig();
    const predecessor = await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
    const subject = { memberId: 'mem_machine_1', tokenId: predecessor.tokenId, machineId: 'machine_1', expiresAt: predecessor.expiresAt, lineageRoot: predecessor.tokenId, lineageStartedAt: NOW, runtime: { runtimeLabel: null, runtimeKind: null } };
    return { ...f, predecessor, subject };
  }

  it('revokes the predecessor and carries its bytes when the successor is live', async () => {
    const { sqlite, db, predecessor, subject } = await lineage();
    sqlite.run('UPDATE member_credentials SET bytes_written=70 WHERE id=?', [predecessor.tokenId]);
    const successor = await refreshMemberToken(db, subject, predecessor.expiresAt);
    if (!successor.refreshed) throw new Error('fixture: refresh refused');
    expect(await activateSuccessor(db, { tokenId: successor.tokenId, predecessorId: predecessor.tokenId }, predecessor.expiresAt + 1)).toBe(true);
    expect(sqlite.query('SELECT revoked_at FROM member_credentials WHERE id=?').get(predecessor.tokenId)).toEqual({ revoked_at: predecessor.expiresAt + 1 });
    expect(sqlite.query('SELECT bytes_written,first_used_at FROM member_credentials WHERE id=?').get(successor.tokenId)).toEqual({ bytes_written: 70, first_used_at: predecessor.expiresAt + 1 });
  });

  it('ends nothing when a second refresh already replaced the successor: no stamp, no revoke, no replay of the lineage', async () => {
    const { sqlite, db, predecessor, subject } = await lineage();
    const replaced = await refreshMemberToken(db, subject, predecessor.expiresAt);
    if (!replaced.refreshed) throw new Error('fixture: refresh refused');
    const current = await refreshMemberToken(db, subject, predecessor.expiresAt + 1);
    if (!current.refreshed) throw new Error('fixture: refresh refused');
    expect(await activateSuccessor(db, { tokenId: replaced.tokenId, predecessorId: predecessor.tokenId }, predecessor.expiresAt + 2)).toBe(false);
    expect(sqlite.query('SELECT revoked_at FROM member_credentials WHERE id=?').get(predecessor.tokenId)).toEqual({ revoked_at: null });
    expect(sqlite.query('SELECT first_used_at FROM member_credentials WHERE id=?').get(replaced.tokenId)).toEqual({ first_used_at: null });
    expect(await detectLineageReplay(db, await sha256Hex(MYCO_TOKENS.member.digestInput(predecessor.token)), predecessor.expiresAt + 3)).toBeNull();
  });

  it('activates a successor once: a repeat changes nothing more', async () => {
    const { db, predecessor, subject } = await lineage();
    const successor = await refreshMemberToken(db, subject, predecessor.expiresAt);
    if (!successor.refreshed) throw new Error('fixture: refresh refused');
    expect(await activateSuccessor(db, { tokenId: successor.tokenId, predecessorId: predecessor.tokenId }, predecessor.expiresAt + 1)).toBe(true);
    expect(await activateSuccessor(db, { tokenId: successor.tokenId, predecessorId: predecessor.tokenId }, predecessor.expiresAt + 2)).toBe(false);
  });
});

describe('a refused authority operation writes nothing', () => {
  it('a commit with an unmet assertion leaves no rows', async () => {
    const { sqlite, db } = rig();
    const { assertion, refusalCode, write } = await import('@myco-server-worker/db/index.js');
    const code = refusalCode('authority_op_test_refused');
    const never = assertion<[]>({ name: 'authorityOpsTest.never', refusal: code, when: '1=0' });
    const insert = write<[]>({ name: 'authorityOpsTest.insert', sql: "INSERT INTO projects(project_id,name,created_at) VALUES('nope','n',1)" });
    await expect(commit(db, never.bind(), insert.bind())).rejects.toThrow();
    expect(sqlite.query("SELECT 1 FROM projects WHERE project_id='nope'").get()).toBeNull();
  });
});
