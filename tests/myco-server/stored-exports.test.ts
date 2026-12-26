/**
 * The exports and import uploads an earlier server stored: this server keeps their rows and objects, waits for none of
 * them, and offers no way to make more.
 */
import { describe, expect, it, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import worker from '@myco-server-worker/index.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { D1_REWIND_RETENTION_MS } from '@myco-server-worker/constants.js';
import { JOB_IMPLEMENTATIONS } from '@myco-server-worker/core/jobs-run.js';
import { drainObjectReleases, objectReleaseBacklogged } from '@myco-server-worker/core/object-release.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_S8B } from '@myco-server-worker/db/schema-vNEXT-s8b.js';
import { sqliteD1 } from './helpers/d1.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { memoryBlobStore, sqliteEnv } from './helpers/fixtures.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { measuredStore } from './helpers/read-budget.js';
import { runningImport, storedExport } from './helpers/stored-export.js';

const DAY = 86_400_000;
const NOW = 1000 * 7 * DAY + 5 * DAY + DAY / 2;
type Env = ReturnType<typeof sqliteEnv>;
const heads = (e: Env) => e.sqlite.query('SELECT week,id FROM backup_week_heads ORDER BY week DESC').all() as { week: number; id: string }[];

it('keeps every stored export and a running import through each job, whatever its old retention settings say', async () => {
  const e = sqliteEnv();
  try {
    for (const leaf of ['backup.retention.keep_daily', 'backup.retention.keep_weekly'])
      e.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES(?,'1',1,'m')", [leaf]);
    const kept = [];
    for (let day = 0; day < 20; day += 1) kept.push(await storedExport(e.sqlite, e.bucket, `bk_${day}`, { createdAt: NOW - day * DAY }));
    e.sqlite.run("INSERT INTO backup_release_candidates(id,created_at) VALUES('bk_19',1)");
    const upload = await runningImport(e.sqlite, e.bucket);
    const rows = () => ['backups', 'restore_jobs'].map(table => e.sqlite.query(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = rows();
    for (let wake = 0; wake < 3; wake += 1) for (const run of Object.values(JOB_IMPLEMENTATIONS)) await run!(e.serverEnv, NOW + wake, 'active');
    const report = await drainObjectReleases(e.serverEnv, NOW + D1_REWIND_RETENTION_MS);
    expect(await objectReleaseBacklogged(e.serverEnv, NOW + D1_REWIND_RETENTION_MS, report)).toBe(false);
    expect(rows()).toEqual(before);
    expect([...kept.map(row => row.key), upload.key].filter(key => !e.bucket.objects.has(key))).toEqual([]);
  } finally { e.sqlite.close(); }
});

it('gives back the bytes of an export whose publication never finished, after the hosted hold and through a failed delete', async () => {
  const e = sqliteEnv();
  try {
    const key = 'backups/unfinished.jsonl', due = NOW + D1_REWIND_RETENTION_MS;
    await e.bucket.put(key, new Response('unfinished').body!);
    e.sqlite.run('INSERT INTO backup_publications(key,expires_at) VALUES(?,?)', [key, NOW]);
    const hosted = { ...e.serverEnv, releaseRetention: 'd1-time-travel' as const };
    await drainObjectReleases(hosted, NOW - 1, () => NOW);
    expect(e.sqlite.query('SELECT key FROM backup_publications').all()).toEqual([{ key }]);
    await drainObjectReleases(hosted, NOW, () => NOW);
    expect(e.sqlite.query('SELECT key FROM backup_publications').all()).toEqual([]);
    await drainObjectReleases(hosted, due - 1, () => due);
    const remove = e.bucket.delete.bind(e.bucket);
    e.bucket.delete = async () => { throw new Error('bucket unavailable'); };
    expect((await drainObjectReleases(hosted, due, () => due)).unacknowledged).toBe(1);
    expect(await e.bucket.head(key)).not.toBeNull();
    e.bucket.delete = remove;
    await drainObjectReleases(hosted, due + 60 * 60 * 1000, () => due);
    expect(await e.bucket.head(key)).toBeNull();
  } finally { e.sqlite.close(); }
});

it('lets a person remove one stored export by the guide, never while a full backup is open', async () => {
  const e = sqliteEnv();
  try {
    const guide = fs.readFileSync(path.join(import.meta.dir, '../../docs/recovery.md'), 'utf8');
    const [, statements] = guide.match(/--command "(INSERT OR IGNORE INTO object_releases[^"]+)"/)!;
    const removed = await storedExport(e.sqlite, e.bucket, 'bk_secret', { pinned: true }), kept = await storedExport(e.sqlite, e.bucket, 'bk_kept');
    const remove = () => e.sqlite.exec(statements!.replaceAll("'ID'", "'bk_secret'"));
    const rows = () => e.sqlite.query('SELECT id FROM backups ORDER BY id').all();
    await acquireRecoveryHold(e.db, 'open-backup', NOW);
    remove();
    expect([rows(), e.sqlite.query('SELECT physical FROM object_releases').all()]).toEqual([[{ id: 'bk_kept' }, { id: 'bk_secret' }], []]);
    await releaseRecoveryHold(e.db, 'open-backup', NOW, 'closed');
    remove();
    expect(rows()).toEqual([{ id: 'bk_kept' }]);
    await drainObjectReleases(e.serverEnv, Date.now() + D1_REWIND_RETENTION_MS + DAY);
    expect([e.bucket.objects.has(removed.key), e.bucket.objects.has(kept.key)]).toEqual([false, true]);
  } finally { e.sqlite.close(); }
});

it('answers a removed export route like any route it never had, to an administrator and to nobody', async () => {
  const e = sqliteEnv();
  try {
    await storedExport(e.sqlite, e.bucket, 'bk_1');
    const cookie = await ownerCookie(e.db);
    const ask = async (method: string, path: string, signedIn: boolean) => {
      const response = await worker.fetch(new Request(`https://s${path}`, { method, ...(method === 'GET' ? {} : { body: '{}' }),
        headers: { origin: 'https://s', 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json', ...(signedIn ? { cookie } : {}) } }), { ...e.env, ...OWNER_ENV });
      return { status: response.status, body: await response.text() };
    };
    for (const signedIn of [true, false]) for (const [method, path] of [['GET', '/api/backups'], ['POST', '/api/backups'], ['GET', '/api/backups/bk_1/artifact'],
      ['POST', '/api/backups/bk_1/restore'], ['POST', '/api/backups/restore-upload'], ['GET', '/api/backups/restores/rs_1']] as const)
      expect({ path, ...await ask(method, path, signedIn) }).toEqual({ path, ...await ask(method, '/api/never-a-route', signedIn) });
  } finally { e.sqlite.close(); }
});

describe('week heads', () => {
  it('follow the stored rows, and a build reaches the same heads as the triggers', async () => {
    const e = sqliteEnv();
    const stored = (id: string, ageDays: number) => storedExport(e.sqlite, e.bucket, id, { createdAt: NOW - ageDays * DAY });
    await stored('one', 0);
    await stored('two', 1);
    await stored('prior', 7);
    expect(heads(e).map(head => head.id)).toEqual(['one', 'prior']);
    e.sqlite.run("UPDATE backups SET pinned=1 WHERE id='one'");
    expect(heads(e).map(head => head.id)).toEqual(['two', 'prior']);
    e.sqlite.run("DELETE FROM backups WHERE id='two'");
    expect(heads(e).map(head => head.id)).toEqual(['prior']);
    e.sqlite.run("UPDATE backups SET pinned=1 WHERE id='prior'");
    expect(heads(e)).toEqual([]);
    e.sqlite.run("UPDATE backups SET pinned=0 WHERE id='prior'");
    await stored('late', 8);
    const fromTriggers = heads(e);
    e.sqlite.run("DELETE FROM backup_week_heads");
    e.sqlite.run("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE projection='backup_week_heads'");
    while ((await catchUpProjections(e.db)).more) { /* the build runs to its end */ }
    expect(heads(e)).toEqual(fromTriggers);
    e.sqlite.close();
  });
});

test('release drain reads do not multiply by stored export count', async()=>{
  await withDocumentStores(async(db,target)=>{
    if(target!=='D1')return;
    const releases=2_000;
    await db.prepare(`INSERT INTO object_releases(physical,kind,created_at) SELECT 'object-'||value,'blob',1 FROM json_each(?)`)
      .bind(JSON.stringify(Array.from({length:releases},(_,i)=>i))).run();
    const reads:number[]=[];
    for(const backups of [3,30]){
      await db.prepare(`INSERT OR IGNORE INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned)
        SELECT 'backup-'||value,'backups/'||value,1,1,'{}',1,'test',0 FROM json_each(?)`).bind(JSON.stringify(Array.from({length:backups},(_,i)=>i))).run();
      const observed=measuredStore(db as never);
      const drained=await drainObjectReleases({ releaseRetention: 'journal-due',db:observed.db,blobs:memoryBlobStore()},Date.now());
      expect(drained.deleted).toBeGreaterThan(0);
      expect(await db.prepare('SELECT COUNT(*) n FROM backups').first()).toEqual({n:backups});
      reads.push(observed.reads());
    }
    expect(reads[1]!).toBeLessThanOrEqual(reads[0]!);
  });
});

describe('a duplicate backup key at upgrade', () => {
  const SECTION = 'BREAK-GLASS.md section Duplicate backup key';
  const refusesAndRepairs = async (db: RelationalStore, version: () => Promise<string | null>, sql: (statement: string) => Promise<void>) => {
    await applySchemaSteps(db, SCHEMA_STEPS.filter(step => step.version < NEXT_S8B));
    const seedRow = (id: string) => sql(`INSERT INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned) VALUES('${id}','backups/shared.jsonl',1,1,'{}',1,'t',0)`);
    await seedRow('a');
    await seedRow('b');
    let refusal: unknown;
    try { await applySchemaSteps(db, SCHEMA_STEPS); } catch (error) { refusal = error; }
    expect(String(refusal)).toContain('backups/shared.jsonl');
    expect(String(refusal)).toContain(SECTION);
    expect(await version()).toBe(String(NEXT_S8B - 1));
    await sql("DELETE FROM backups WHERE id='b'");
    await applySchemaSteps(db, SCHEMA_STEPS);
    expect(await version()).toBe(String(SCHEMA_STEPS.at(-1)!.version));
  };

  it('stops before anything changes on native SQLite, names the key and the repair, and a rerun applies the whole change', async () => {
    const sqlite = new Database(':memory:');
    try {
      await refusesAndRepairs(sqliteD1(sqlite),
        async () => (sqlite.query("SELECT value FROM schema_meta WHERE key='version'").get() as { value: string }).value,
        async statement => { sqlite.run(statement); });
      expect(() => sqlite.run("INSERT INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned) VALUES('c','backups/shared.jsonl',2,1,'{}',1,'t',0)")).toThrow();
    } finally { sqlite.close(); }
  });

  it('says the same through D1', async () => {
    const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}', compatibilityDate: '2026-07-01', d1Databases: ['DB'] }));
    try {
      const d1 = await mf.getD1Database('DB');
      await refusesAndRepairs(d1 as unknown as RelationalStore,
        async () => (await d1.prepare("SELECT value FROM schema_meta WHERE key='version'").first<{ value: string }>())!.value,
        async statement => { await d1.prepare(statement).run(); });
    } finally { await mf.dispose(); }
  }, 60_000);
});
