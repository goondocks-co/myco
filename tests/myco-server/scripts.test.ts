import { schemaSqlite } from './helpers/schema-template.js';
import { describe, it, expect } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync } from "../support/fenced-fs.mjs";
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { renderMigrationFiles } from '@myco-server-worker/db/migrate.js';
import { MEMBER_TOKEN_PATTERN, MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/auth/tokens.js';

const WORKER = fileURLToPath(new URL('../../packages/myco-server/', import.meta.url));
const MIGRATIONS = join(WORKER, 'migrations');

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

  it('mint prints the raw token to stderr only when asked, and it matches the admission shape', () => {
    const { err } = run('mint-local.ts', ['mem_s', 'machine_s', '--rotating', '--print-token']);
    const token = /MYCO_MEMBER_TOKEN=(\S+)/.exec(err)?.[1];
    expect(token).toBeDefined();
    expect(token).toMatch(MEMBER_TOKEN_PATTERN);
  });

  it('mint refuses to choose for the operator: neither or both rotation flags exit 2 with no SQL, naming which to use for a registry and which for the environment', () => {
    for (const args of [[], ['--print-token'], ['--rotating', '--non-rotating']]) {
      const { code, out, err } = run('mint-local.ts', ['mem_s', 'machine_s', ...args]);
      expect({ args, code, out }).toEqual({ args, code: 2, out: '' });
      expect(err).toContain('--rotating      for `myco member join');
      expect(err).toContain('--non-rotating  for MYCO_MEMBER_TOKEN, a sandbox or any `--credential env` runtime');
      expect(err).not.toMatch(/MYCO_MEMBER_TOKEN=/);
    }
  });

  it('mint records a rotating credential with --rotating, and one that never rotates with --non-rotating', () => {
    const rotatesAfter = (args: string[]): number => {
      const { code, out } = run('mint-local.ts', ['mem_s', 'machine_s', ...args]);
      expect(code).toBe(0);
      const sqlite = schemaSqlite({ foreignKeys: false });
      sqlite.exec(out);
      return (sqlite.query(`SELECT rotates FROM member_credentials`).get() as { rotates: number }).rotates;
    };
    expect({ rotating: rotatesAfter(['--rotating']), nonRotating: rotatesAfter(['--non-rotating']) }).toEqual({ rotating: 1, nonRotating: 0 });
  });

  it('mint --non-rotating creates its member as a plain member, and --rotating as an administrator', () => {
    const applied = (args: string[]) => {
      const { code, out } = run('mint-local.ts', ['mem_s', 'machine_s', ...args]);
      expect(code).toBe(0);
      const sqlite = schemaSqlite({ foreignKeys: false });
      sqlite.exec(out);
      return sqlite.query(`SELECT m.role, c.rotates FROM members m JOIN member_credentials c ON c.member_id = m.id`).get();
    };
    expect(applied(['--non-rotating'])).toEqual({ role: 'member', rotates: 0 });
    expect(applied(['--rotating'])).toEqual({ role: 'admin', rotates: 1 });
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

  it('mint refuses to run without a machine id, or for an id no member may have', () => {
    const { code, err } = run('mint-local.ts', ['proj_s']);
    expect(code).toBe(2);
    expect(err).toContain('<machine_id>');
    expect(run('mint-local.ts', ['cleanup-sandbox', 'machine_s', '--non-rotating'])).toMatchObject({ code: 2, out: '' });
  });

  it('revoke prints the revocation update for the given id', () => {
    const { code, out } = run('revoke-local.ts', ['mt_x', 'mem_m']);
    expect(code).toBe(0);
    expect(out.trim()).toMatch(/^UPDATE member_credentials SET revoked_at = \d+, revoked_by = 'mem_m' WHERE id = 'mt_x' AND revoked_at IS NULL;$/);
    expect(run('revoke-local.ts', ['mt_x']).code).toBe(2);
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

  it('emit-migrations writes one numbered file per schema step, matching the render, into the directory it is given and never into the committed migrations/ during a test', () => {
    const before = readdirSync(MIGRATIONS).map((name) => [name, readFileSync(join(MIGRATIONS, name), 'utf8')]);
    const out = mkdtempSync(join(tmpdir(), 'myco-migrations-'));
    const result = run('emit-migrations.ts', ['--out', out]);
    expect(result.code).toBe(0);
    expect(result.out.trim().split('\n')).toEqual(renderMigrationFiles().map((f) => f.name));
    for (const f of renderMigrationFiles()) expect(readFileSync(join(out, f.name), 'utf8')).toBe(f.sql);
    expect(readdirSync(MIGRATIONS).map((name) => [name, readFileSync(join(MIGRATIONS, name), 'utf8')])).toEqual(before);
  });
});
