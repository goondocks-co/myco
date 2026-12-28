import { describe, it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { renderMigrationFiles } from '@myco-server-worker/db/migrate.js';

function applied(): Database {
  const sqlite = new Database(':memory:');
  for (const f of renderMigrationFiles()) sqlite.exec(f.sql);
  return sqlite;
}

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'packages', 'myco-server', 'migrations');

describe('server schema', () => {
  it('is committed as migration files that name every step and build the same schema from disk', () => {
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((name) => /^\d{4}_v\d+\.sql$/.test(name)).sort();
    expect(files.map((name) => Number(name.slice(0, 4)))).toEqual(SCHEMA_STEPS.map((step) => step.version));
    const fromDisk = new Database(':memory:');
    for (const name of files) fromDisk.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8'));
    const schemaOf = (sqlite: Database) => sqlite.query('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all();
    expect(schemaOf(fromDisk)).toEqual(schemaOf(applied()));
    expect(fromDisk.query(`SELECT value FROM schema_meta WHERE key = 'version'`).get()).toEqual({ value: String(SCHEMA_STEPS.at(-1)!.version) });
  });

  it('runs every step inside one transaction on both targets: no step opens or ends one, vacuums, attaches, or sets a pragma but deferring foreign keys', () => {
    // D1 applies a migration file atomically and `migrateOnly` wraps each step in BEGIN IMMEDIATE … COMMIT.
    for (const { version, statements } of SCHEMA_STEPS) {
      for (const sql of statements) {
        const unsafe = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|VACUUM|ATTACH|DETACH)\b/i.test(sql)
          || (/^\s*PRAGMA\b/i.test(sql) && sql.trim() !== 'PRAGMA defer_foreign_keys = ON');
        expect({ version, sql: sql.slice(0, 60), unsafe }).toEqual({ version, sql: sql.slice(0, 60), unsafe: false });
      }
    }
  });

  it('holds at most one live successor per sign-in', () => {
    const sqlite = applied();
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_1', 'one', 0)`).run();
    sqlite.query(`INSERT INTO members (id, label, created_at, revoked_at) VALUES ('mem_m', 'm', 0, NULL)`).run();
    const insert = (id: string, predecessor: string | null, revokedAt: number | null) => {
      sqlite.query(`INSERT INTO member_credentials (purpose,id, member_id, machine_id, token_hash, issued_at, expires_at, revoked_at, bytes_written, predecessor_id, lineage_root, lineage_started_at)
                    VALUES ('person',?, 'mem_m', 'm', ?, 0, 9, ?, 0, ?, 'mt_root', 0)`).run(id, `h_${id}`, revokedAt, predecessor);
    };
    insert('mt_root', null, null);
    insert('mt_root2', null, null);
    insert('mt_s1', 'mt_root', 1);
    insert('mt_s2', 'mt_root', null);
    expect(() => insert('mt_s3', 'mt_root', null)).toThrow(/UNIQUE constraint failed: member_credentials.predecessor_id/);
    insert('mt_s4', 'mt_root', 2);
    expect((sqlite.query(`SELECT COUNT(*) c FROM member_credentials WHERE predecessor_id = 'mt_root'`).get() as any).c).toBe(3);
  });
});
