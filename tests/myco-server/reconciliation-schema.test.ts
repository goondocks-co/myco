import { commit } from '@myco-server-worker/db/index.js';
import fs from 'node:fs';
import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { renderMigrationFiles } from '@myco-server-worker/db/migrate.js';
import { recordModelCatalog } from '@myco-server-worker/core/model-catalogs.js';
import { runnerUpdateReportStatements } from '@myco-server-worker/core/runner-updates.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { sqliteD1 } from './helpers/d1.js';

const SEED = [
  "INSERT INTO projects(project_id,name,created_at) VALUES ('proj_upgrade','Upgrade',1)",
  "INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES ('proj_upgrade','s','machine','t',1,1)",
  "INSERT INTO runners(id,name,created_at) VALUES ('rn_upgrade','Upgrade',1)",
  "INSERT INTO knowledge_git_provenance(project_id,identity_key,session_id,capture_point,captured_at,head_sha,status_hash,created_at) VALUES ('proj_upgrade','session:s:session_start','s','session_start',1,'" + 'a'.repeat(40) + "','hash',1)",
  "INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES ('embedding.provider','\"ollama\"',1,'member')",
  "INSERT INTO runner_model_catalogs(runner_id,harness,catalog,resolutions,fetched_at,received_at) VALUES ('rn_upgrade','claude-code','{}','{}',1,1)",
  "INSERT INTO runner_update_reports(runner_id,channel,current_version,latest_version,last_check_at,last_result) VALUES ('rn_upgrade','alpha','2.0.0',NULL,1,NULL)",
];
const NEW_COLUMNS = [
  ['knowledge_git_provenance', 'event_id'], ['deployment_settings', 'write_id'],
  ['runner_model_catalogs', 'observed_order'], ['runner_update_reports', 'observed_order'],
] as const;

it('fresh and populated v91 upgrades agree on native and workerd D1, including first stamped reports', async () => {
  const native = new Database(':memory:');
  const fresh = new Database(':memory:');
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: '2026-08-01', d1Databases: ['DB'] }));
  try {
    expect(SERVER_SCHEMA_VERSION).toBeGreaterThanOrEqual(92);
    const reconciliation = SCHEMA_STEPS.find(step => step.version === 92)!;
    const d1 = await mf.getD1Database('DB');
    for (const step of SCHEMA_STEPS.filter(step => step.version <= 92)) {
      for (const sql of step.statements) fresh.exec(sql);
      if (step.version >= 92) continue;
      for (const sql of step.statements) native.exec(sql);
      await d1.batch(step.statements.map(sql => d1.prepare(sql)));
    }
    for (const sql of SEED) native.exec(sql);
    await d1.batch(SEED.map(sql => d1.prepare(sql)));
    for (const sql of reconciliation.statements) native.exec(sql);
    await d1.batch(reconciliation.statements.map(sql => d1.prepare(sql)));
    for (const db of [sqliteD1(native), d1] satisfies RelationalStore[]) {
      for (const [table, column] of NEW_COLUMNS) {
        expect((await db.prepare(`SELECT ${column} AS value FROM ${table}`).all()).results, table).toEqual([{ value: null }]);
        const columns = (await db.prepare(`PRAGMA table_info(${table})`).all()).results;
        expect(columns).toEqual(fresh.query<Record<string, unknown>, []>(`PRAGMA table_info(${table})`).all());
      }
      expect((await db.prepare('SELECT value FROM schema_meta WHERE key = ?').bind('version').first<{ value: string }>())).toEqual({ value: '92' });
      for (const step of SCHEMA_STEPS.filter(step => step.version > 92)) await db.batch(step.statements.map(sql => db.prepare(sql)));
      for (const owner of [{ kind: 'runner', runnerId: 'rn_upgrade' }] as const) {
        expect((await recordModelCatalog(db, { owner, now: 2, catalog: { observedOrder: 1, harness: 'claude-code', source: { kind: 'command', command: 'list' }, signIn: 'worker-login', fetchedAt: 1, models: [] } })).recorded).toBe(true);
      }
      await commit(db, ...await runnerUpdateReportStatements('rn_upgrade', { observedOrder: 1, channel: 'alpha', currentVersion: '2.0.1', latestVersion: null, lastCheckAt: 1 }));
      expect(await db.prepare('SELECT observed_order FROM runner_update_reports').first<{ observed_order: number }>()).toEqual({ observed_order: 1 });
      expect((await db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
    }
    for (const file of renderMigrationFiles()) expect(fs.readFileSync(`${import.meta.dir}/../../packages/myco-server/migrations/${file.name}`, 'utf8')).toBe(file.sql);
  } finally { native.close(); fresh.close(); await mf.dispose(); }
}, 60_000);
