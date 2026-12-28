import { schemaSqlite } from './helpers/schema-template.js';
import { describe, it, expect } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/auth/tokens.js';

const WORKER = fileURLToPath(new URL('../../packages/myco-server/', import.meta.url));

function run(script: string, args: string[]) {
  const proc = Bun.spawnSync(['bun', `scripts/${script}`, ...args], { cwd: WORKER });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Applies rendered SQL statement by statement, as `wrangler d1 execute` reports each, and answers what failed. */
function failures(sqlite: ReturnType<typeof schemaSqlite>, out: string): string[] {
  return out.split('\n').filter((l) => !l.startsWith('--')).join('\n').split(';').map((x) => x.trim()).filter(Boolean).flatMap((statement) => {
    try { sqlite.run(statement); return []; } catch (error) { return [`${statement.split('(')[0]!.trim()} — ${(error as Error).message}`]; }
  });
}

describe('operator scripts', () => {
  it('mint prints a members row and the credential insert, applicable to a fresh database, without the raw token', () => {
    const { code, out, err } = run('mint-local.ts', ['mem_s', 'machine_s', '--rotating']);
    expect(code).toBe(0);
    const statements = out.split('\n').filter((l) => l && !l.startsWith('--')).join('\n').split(';').map((s) => s.trim()).filter(Boolean);
    expect(statements[0]).toMatch(/^INSERT OR IGNORE INTO members/);
    expect(statements[1]).toMatch(/^INSERT INTO member_credentials/);
    expect(out).not.toMatch(/\?/);
    expect(err).not.toMatch(/MYCO_MEMBER_TOKEN=/);
    const sqlite = schemaSqlite({ foreignKeys: false });
    for (const s of statements) sqlite.exec(s);
    expect(sqlite.query(`SELECT id, label, role, revoked_at FROM members WHERE id = 'mem_s'`).get())
      .toEqual({ id: 'mem_s', label: 'mem_s', role: 'admin', revoked_at: null });
    expect((sqlite.query(`SELECT member_id, machine_id, bytes_written, purpose FROM member_credentials`).get() as any)).toEqual({ member_id: 'mem_s', machine_id: 'machine_s', bytes_written: 0, purpose: 'person' });
    const row = sqlite.query(`SELECT id, predecessor_id, lineage_root, lineage_started_at, first_used_at, expires_at FROM member_credentials`).get() as any;
    expect(row).toEqual({ id: row.id, predecessor_id: null, lineage_root: row.id, lineage_started_at: row.expires_at - MEMBER_TOKEN_TTL_MS, first_used_at: null, expires_at: row.expires_at });
  });

  it('mint --non-rotating never hands a shared credential to a member that administers the Deployment: applied there, it fails by name, writes no credential and leaves the role as it was', () => {
    const { code, out } = run('mint-local.ts', ['mem_s', 'machine_s', '--non-rotating']);
    expect(code).toBe(0);
    const sqlite = schemaSqlite({ foreignKeys: false });
    sqlite.exec(`INSERT INTO members (id, label, created_at, revoked_at, role) VALUES ('mem_s', 'mem_s', 1, NULL, 'admin')`);
    expect(failures(sqlite, out)).toEqual(['INSERT INTO _mint_refused_member_administers_deployment — CHECK constraint failed: _mint_refused_member_administers_deployment']);
    expect(sqlite.query(`SELECT COUNT(*) c FROM member_credentials`).get()).toEqual({ c: 0 });
    expect(sqlite.query(`SELECT role FROM members WHERE id = 'mem_s'`).get()).toEqual({ role: 'admin' });
  });

  it('an enrolment key for a Project names a sponsor who is in it and grants nobody a role: without one it is not rendered, and applied for a person outside the Project it fails by name and stores nothing', () => {
    for (const args of [['30', 'proj_s'], ['30', 'proj_s', 'mem_s', 'admin']]) expect(run('mint-enrollment.ts', args)).toMatchObject({ code: 2, out: '' });
    const { code, out } = run('mint-enrollment.ts', ['30', 'proj_s', 'mem_s']);
    expect(code).toBe(0);
    const sqlite = schemaSqlite({ foreignKeys: false });
    sqlite.exec(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_s', 'proj_s', 0); INSERT INTO members (id, label, created_at, role) VALUES ('mem_s', 'mem_s', 1, 'member')`);
    const stored = () => sqlite.query(`SELECT purpose, project_id, member_id FROM enrollment_authorities`).all();
    expect({ failed: failures(sqlite, out), stored: stored() }).toEqual({ stored: [],
      failed: ['INSERT INTO _mint_refused_project_or_sponsor — CHECK constraint failed: _mint_refused_project_or_sponsor'] });
    sqlite.run(`UPDATE members SET role = 'admin' WHERE id = 'mem_s'`);
    expect({ failed: failures(sqlite, out), stored: stored() }).toEqual({ failed: [], stored: [{ purpose: 'sandbox', project_id: 'proj_s', member_id: 'mem_s' }] });
  });

  it('revoke --lineage prints the one update that revokes every live token of the lineage the id belongs to, applicable as printed', () => {
    const { code, out, err } = run('revoke-local.ts', ['mt_mid', 'mem_m', '--lineage']);
    expect(code).toBe(0);
    expect(out.trim()).toMatch(/^UPDATE member_credentials SET revoked_at = \d+, revoked_by = 'mem_m' WHERE lineage_root = \(SELECT lineage_root FROM member_credentials WHERE id = 'mt_mid'\) AND revoked_at IS NULL RETURNING id;$/);
    expect(err).toContain('lineage');
    const sqlite = schemaSqlite({ foreignKeys: false });
    sqlite.exec(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_s', 'proj_s', 0)`);
    sqlite.exec(`INSERT OR IGNORE INTO members (id, label, created_at, revoked_at) VALUES ('mem_m', 'm', 0, NULL)`);
    sqlite.exec(`INSERT INTO member_credentials (purpose,id, member_id, machine_id, token_hash, issued_at, expires_at, revoked_at, bytes_written, predecessor_id, lineage_root, lineage_started_at)
                 VALUES ('person','mt_root', 'mem_m', 'm', 'h1', 0, 9, 1, 0, NULL, 'mt_root', 0), ('person','mt_mid', 'mem_m', 'm', 'h2', 0, 9, NULL, 0, 'mt_root', 'mt_root', 0), ('person','mt_tip', 'mem_m', 'm', 'h3', 0, 9, NULL, 0, 'mt_mid', 'mt_root', 0), ('person','mt_other', 'mem_m', 'm', 'h4', 0, 9, NULL, 0, NULL, 'mt_other', 0)`);
    expect((sqlite.query(out.trim()).all() as { id: string }[]).map(row => row.id).sort()).toEqual(['mt_mid', 'mt_tip']);
    expect(sqlite.query(`SELECT id FROM member_credentials WHERE revoked_at IS NULL`).all()).toEqual([{ id: 'mt_other' }]);
    expect(run('revoke-local.ts', ['--lineage']).code).toBe(2);
  });
});
