import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { sqliteD1 } from './helpers/d1.js';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';

let mf: Miniflare;

beforeAll(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: '2026-08-01',
    d1Databases: ['DB_UPGRADE', 'DB_COST', 'DB_LAUNCH', 'DB_PARENT'],
    resourcePersistencePath: await schemaD1Root(['DB_COST', 'DB_LAUNCH', 'DB_PARENT']),
  }));
});

afterAll(async () => {
  await mf?.dispose();
});

it('upgrades populated v95 sessions to a nullable launch parent, clears deleted sessions\' own parents and indexes both parent columns on native and D1', async () => {
  const native = new Database(':memory:');
  const fresh = schemaSqlite({ through: 96 });
  try {
    expect(SERVER_SCHEMA_VERSION).toBeGreaterThanOrEqual(96);
    const d1 = await mf.getD1Database('DB_UPGRADE');
    for (const step of SCHEMA_STEPS) {
      if (step.version > 95) continue;
      for (const sql of step.statements) native.exec(sql);
      await d1.batch(step.statements.map(sql => d1.prepare(sql)));
    }
    const seed = [
      "INSERT INTO projects(project_id,name,created_at) VALUES ('proj_upgrade','Upgrade',1)",
      "INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,parent_session_id,parent_reason) VALUES ('proj_upgrade','before','machine','t',1,1,NULL,NULL)",
      "INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,parent_session_id,parent_reason) VALUES ('proj_upgrade','after','machine','t',2,2,'before','compact continuation')",
      "INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,parent_session_id,parent_reason) VALUES ('proj_upgrade','deleted','machine','t',3,3,'before','fork')",
      "INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES ('proj_upgrade','deleted',3,'owner')",
    ];
    for (const sql of seed) native.exec(sql);
    await d1.batch(seed.map(sql => d1.prepare(sql)));
    const migration = SCHEMA_STEPS.find(step => step.version === 96)!;
    expect(migration.statements.filter(sql => !sql.startsWith('INSERT OR REPLACE INTO schema_meta'))).toEqual([
      'ALTER TABLE sessions ADD COLUMN launch_parent_session_id TEXT',
      `UPDATE sessions SET parent_session_id = NULL, parent_reason = NULL
     WHERE (parent_session_id IS NOT NULL OR parent_reason IS NOT NULL)
       AND EXISTS (SELECT 1 FROM session_tombstones t WHERE t.project_id = sessions.project_id AND t.session_id = sessions.session_id)`,
      'CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions (project_id, parent_session_id, session_id) WHERE parent_session_id IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS idx_sessions_launch_parent ON sessions (project_id, launch_parent_session_id, session_id) WHERE launch_parent_session_id IS NOT NULL',
    ]);
    for (const sql of migration.statements) native.exec(sql);
    await d1.batch(migration.statements.map(sql => d1.prepare(sql)));
    const indexed = (rows: Record<string, unknown>[]) => rows.map(row => String(row.name)).filter(name => name.includes('parent')).sort();
    for (const db of [sqliteD1(native), d1]) {
      expect((await db.prepare('PRAGMA table_info(sessions)').all()).results).toEqual(fresh.query<Record<string, unknown>, []>('PRAGMA table_info(sessions)').all());
      expect(indexed((await db.prepare("PRAGMA index_list('sessions')").all()).results as Record<string, unknown>[])).toEqual(['idx_sessions_launch_parent', 'idx_sessions_parent']);
      expect((await db.prepare('SELECT session_id,parent_session_id,parent_reason,launch_parent_session_id FROM sessions ORDER BY session_id').all()).results).toEqual([
        { session_id: 'after', parent_session_id: 'before', parent_reason: 'compact continuation', launch_parent_session_id: null },
        { session_id: 'before', parent_session_id: null, parent_reason: null, launch_parent_session_id: null },
        { session_id: 'deleted', parent_session_id: null, parent_reason: null, launch_parent_session_id: null },
      ]);
      expect(await db.prepare("SELECT value FROM schema_meta WHERE key='version'").first()).toEqual({ value: '96' });
    }
  } finally { native.close(); fresh.close(); }
}, 60_000);
