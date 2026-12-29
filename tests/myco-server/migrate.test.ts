import { it, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateOnly } from '@myco-server-worker/platform/bun/server-main.js';
import { renderMigrationFile } from '@myco-server-worker/db/migrate.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { sqliteD1 } from './helpers/d1.js';

import { schemaSqlite } from './helpers/schema-image.js';

/** The schema of a database as `sqlite_master` rows, ordered; the version row is compared separately. */
const shape = (sqlite: Database) =>
  sqlite.query(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`).all();
const version = (sqlite: Database) => (sqlite.query(`SELECT value FROM schema_meta WHERE key='version'`).get() as any).value;
const fresh = () => { const s = new Database(':memory:'); s.exec('PRAGMA foreign_keys = ON'); return s; };

it('converges from v1 and the previous step and leaves a current database unchanged', async () => {
  const current = schemaSqlite(), fromV1 = fresh();
  try {
    expect(await applySchemaSteps(sqliteD1(current))).toEqual([]);
    fromV1.exec(renderMigrationFile(SCHEMA_STEPS[0]!));
    fromV1.query("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','one',0)").run();
    fromV1.query("INSERT INTO member_tokens(id,project_id,machine_id,token_hash,expires_at,revoked_at,bytes_written) VALUES('mt_1','proj_1','m','h',1,NULL,0)").run();
    await applySchemaSteps(sqliteD1(fromV1));
    using previous = schemaSqlite({ through: SERVER_SCHEMA_VERSION - 1 });
    await applySchemaSteps(sqliteD1(previous));
    expect(shape(previous)).toEqual(shape(current));
    expect(shape(fromV1)).toEqual(shape(current));
    expect(version(fromV1)).toBe(String(SERVER_SCHEMA_VERSION));
    expect(fromV1.query('SELECT project_id,name FROM projects').all()).toEqual([{ project_id: 'proj_1', name: 'one' }]);
    expect(fromV1.query('SELECT project_id FROM member_tokens').all()).toEqual([{ project_id: 'proj_1' }]);
  } finally { current.close(); fromV1.close(); }
});

it('leaves a server at the step before one that fails, with nothing of that step kept', () => {
  const root = mkdtempSync(join(tmpdir(), 'myco-migrate-')), file = join(root, 'server.sqlite');
  try {
    const behind = schemaSqlite({ through: SERVER_SCHEMA_VERSION - 1 });
    // The last statement of a step is its version, so everything before it has run when this refuses it.
    behind.exec("CREATE TRIGGER refuse BEFORE INSERT ON schema_meta BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const before = shape(behind);
    writeFileSync(file, behind.serialize());
    behind.close();
    expect(() => migrateOnly(file)).toThrow('refused');
    using after = new Database(file);
    expect(shape(after)).toEqual(before);
    after.exec('DROP TRIGGER refuse');
    expect(migrateOnly(file)).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('invalidates only the matching project, namespace and record on release-state mutations', () => {
  const sqlite = schemaSqlite();
  try {
    const types = { sessions: 'session', spores: 'spore', plans: 'plan' };
    for (const project of ['one', 'two']) {
      sqlite.query('INSERT INTO projects(project_id,name,created_at) VALUES (?, ?, 1)').run(project, project);
      for (const type of Object.values(types)) for (const id of ['old', 'new']) {
        sqlite.query('INSERT INTO embedding_versions(project_id,type,record_id,revision) VALUES (?, ?, ?, ?)').run(project, type, id, 'initial');
      }
    }
    const revisions = () => new Map((sqlite.query('SELECT project_id,type,record_id,revision FROM embedding_versions').all() as
      { project_id: string; type: string; record_id: string; revision: string }[]).map(r => [`${r.project_id}/${r.type}/${r.record_id}`, r.revision]));
    const changed = (before: Map<string, string>) => [...revisions()].filter(([key, revision]) => before.get(key) !== revision).map(([key]) => key).sort();
    for (const [namespace, type] of Object.entries(types)) {
      let before = revisions();
      sqlite.query(`INSERT INTO knowledge_release_state(project_id,id,identity_key,namespace,record_id,state,confidence,checked_at,created_at)
        VALUES ('one', 'release', 'identity', ?, 'old', 'draft', 'high', 1, 1)`).run(namespace);
      expect(changed(before)).toEqual([`one/${type}/old`]);
      before = revisions();
      sqlite.exec("UPDATE knowledge_release_state SET project_id = 'two', namespace = 'spores', record_id = 'new'");
      expect(changed(before)).toEqual([`one/${type}/old`, 'two/spore/new']);
      before = revisions();
      sqlite.exec('DELETE FROM knowledge_release_state');
      expect(changed(before)).toEqual(['two/spore/new']);
    }
  } finally { sqlite.close(); }
});
