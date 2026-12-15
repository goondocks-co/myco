import { commit } from '@myco-server-worker/db/index.js';
import { cleanupCandidate } from '@myco-server-worker/core/storage-cleanup.js';
import { prepareArchive,eventArchiveStatements } from '@myco-server-worker/core/event-content.js';
import { expect, it, spyOn } from 'bun:test';
import { Database, type SQLQueryBindings, type Statement } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verifySnapshotBundles } from '@myco-server-worker/core/snapshot-bundles.js';
import { bundleLocators, RECOVERY_LOCATOR_PAGE_ROWS } from '@myco-server-worker/db/recovery/snapshot-bundles.js';
import { snapshotFacts } from '@myco-server-worker/db/recovery/snapshot-check.js';
import { nativeDatabaseFile, preparedObjects } from '@myco-server-worker/platform/bun/snapshot.js';
import { snapshotObjectFacts } from '@myco/server/recovery-bundle.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { ingestEvent } from '../myco-server/helpers/capture.js';
import { registeredObjectKeySql } from '@myco-server-worker/db/storage/registered-object-key.js';
import { sqliteEnv, envelope, uuid } from '../myco-server/helpers/fixtures.js';
import { seedCredential } from '../myco-server/helpers/d1.js';

const HISTORY_ROWS = 12_000;
const BUNDLES = 12;
type Observation = { sql: string; params: unknown[]; rows: number; plans: string[] };

function observeReads(db: Database) {
  const calls: Observation[] = [];
  const prepare = db.prepare.bind(db), query = db.query.bind(db);
  const observed = new WeakSet<object>();
  const restores: Array<() => void> = [];
  function observe<R, P extends SQLQueryBindings[]>(statement: Statement<R, P>, sql: string) {
    if (!observed.has(statement) && /\bFROM (events|tool_calls|temp\.recovery_bundle_locator_inventory)\b/.test(sql)) {
      observed.add(statement);
      const all = statement.all.bind(statement);
      const observedAll = spyOn(statement, 'all').mockImplementation((...params) => {
        const rows = all(...params);
        const explain = prepare<{ detail: string }, P>(`EXPLAIN QUERY PLAN ${sql}`);
        let plans: string[];
        try { plans = explain.all(...params).map(plan => plan.detail); }
        finally { explain.finalize(); }
        calls.push({ sql, params, rows: rows.length, plans });
        return rows;
      });
      restores.push(() => observedAll.mockRestore());
    }
    return statement;
  }
  const p = spyOn(db, 'prepare').mockImplementation(<R, P extends SQLQueryBindings | SQLQueryBindings[]>(sql: string, params?: P) =>
    observe(prepare<R, P>(sql, params), sql));
  const q = spyOn(db, 'query').mockImplementation(<R, P extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) =>
    observe(query<R, P>(sql), sql));
  return { calls, stop() { p.mockRestore(); q.mockRestore(); for (const restore of restores) restore(); } };
}

it('operator recovery examines each historical identity once and searches its temporary locator index', async () => {
  const f = sqliteEnv();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-locator-'));
  let snapshot: Database | undefined;
  try {
    const now = Date.now(), token = seedCredential(f.sqlite, { expiresAt: now + 60_000 });
    for (let i = 0; i < BUNDLES; i += 1) {
      expect(await ingestEvent(f.db, { projectId: 'proj_1', machineId: 'm', tokenId: token, bodyBytes: 0, now },
        envelope({ eventId: uuid(i+1), sessionId: 'sess_inventory', kind: 'tool.use',
          payload: { toolCallId: uuid(i+100), toolName: 'Write', input: 'exact input '.repeat(300), success: true } }),
        f.serverEnv)).toMatchObject({ persisted: true, projected: true });
      const candidate=await cleanupCandidate(f.db,{project_id:'proj_1',resource_kind:'event',resource_id:uuid(i+1)},true);
      await commit(f.db, ...eventArchiveStatements(f.db,candidate!,await prepareArchive(f.serverEnv,'event',candidate!,now)));
    }
    f.sqlite.exec(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      VALUES('proj_1','sess_history','m','t',0,0)`);
    const event = f.sqlite.prepare(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,
      envelope_hash,created_at,received_at,payload_bytes) VALUES('proj_1',?,'sess_history','t','response','cli','{}',?,0,0,2)`);
    try { f.sqlite.transaction(() => {
      for (let i = 0; i < HISTORY_ROWS; i += 1) event.run(uuid(10_000+i),'0'.repeat(64));
    })(); } finally { event.finalize(); }
    const file = path.join(dir, 'snapshot.sqlite'); fs.writeFileSync(file, f.sqlite.serialize());
    snapshot = new Database(file, { readonly: true });
    const before = fs.readFileSync(file);
    const reads = observeReads(snapshot);
    const sourceKey = (key: string) => {
      const [project, digest] = key.split('/');
      return (f.sqlite.query(`SELECT ${registeredObjectKeySql('?', '?')} AS key`).get(project!, digest!) as { key: string }).key;
    };
    try {
      await verifySnapshotBundles(nativeDatabaseFile(snapshot), sqliteRelationalStore(snapshot), { ...f.bucket,
        head: key => f.bucket.head(sourceKey(key)), get: (key, options) => f.bucket.get(sourceKey(key), options) });
    } finally { reads.stop(); }
    for (const table of ['events']) {
      const pages = reads.calls.filter(call => new RegExp(`FROM ${table}\\b`).test(call.sql));
      expect(pages.reduce((sum, call) => sum+call.rows, 0)).toBe(HISTORY_ROWS+BUNDLES);
      expect(pages).toHaveLength(Math.ceil((HISTORY_ROWS+BUNDLES)/RECOVERY_LOCATOR_PAGE_ROWS)+1);
      for (const page of pages) {
        expect(page.rows).toBeLessThanOrEqual(RECOVERY_LOCATOR_PAGE_ROWS);
        expect(page.sql).toContain('WHERE (project_id,');
        expect(page.plans.some(plan => plan.startsWith(`SEARCH ${table} USING INDEX`) && plan.includes('>'))).toBe(true);
      }
    }
    const lookups = reads.calls.filter(call => call.sql.includes('FROM temp.recovery_bundle_locator_inventory'));
    expect(lookups).toHaveLength(BUNDLES);
    for (const lookup of lookups) {
      expect(lookup.rows).toBe(1);
      expect(lookup.plans.some(plan => plan.includes('SEARCH temp.recovery_bundle_locator_inventory USING PRIMARY KEY (project_id=? AND bundle_id=?)'))).toBe(true);
    }
    expect(snapshot.query("SELECT name FROM sqlite_temp_master WHERE type='table'").all()).toEqual([]);
    expect(fs.readFileSync(file)).toEqual(before);
  } finally { snapshot?.close(); f.sqlite.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('the recovery inventory refuses dangling locators and releases its temporary state on failure', () => {
  const f = sqliteEnv();
  try {
    f.sqlite.exec(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      VALUES('proj_1','sess_dangling','m','t',0,0)`);
    f.sqlite.prepare(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
      created_at,received_at,payload_bytes,bundle_id,bundle_entry) VALUES('proj_1',?,'sess_dangling','t','response',
      'cli','{}',?,0,0,2,9999,0)`).run(uuid(1), '0'.repeat(64));
    expect(() => bundleLocators(nativeDatabaseFile(f.sqlite))).toThrow('event_content_reference_invalid');
    expect(f.sqlite.query("SELECT name FROM sqlite_temp_master WHERE type='table'").all()).toEqual([]);
  } finally { f.sqlite.close(); }
});

/** Lifts the rules that keep a served database whole, so a test can leave one damaged. */
function damageable(db:Database):void{
  db.exec('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON; PRAGMA ignore_check_constraints=ON');
  for(const {name} of db.query<{name:string},[]>("SELECT name FROM sqlite_master WHERE type='trigger'").all())db.exec(`DROP TRIGGER "${name}"`);
}

/** A Deployment holding one archived event, and the objects its bundle names. */
async function bundled(work:(f:ReturnType<typeof sqliteEnv>,verify:()=>Promise<void>)=>Promise<void>):Promise<void>{
  const f=sqliteEnv();
  try {
    const now=Date.now(),token=seedCredential(f.sqlite,{expiresAt:now+60_000});
    expect(await ingestEvent(f.db,{projectId:'proj_1',machineId:'m',tokenId:token,bodyBytes:0,now},
      envelope({eventId:uuid(90),kind:'tool.use',payload:{toolCallId:uuid(91),toolName:'Read',
        input:'format bound'.repeat(300),success:true}}),f.serverEnv)).toMatchObject({persisted:true,projected:true});
    const candidate=await cleanupCandidate(f.db,{project_id:'proj_1',resource_kind:'event',resource_id:uuid(90)},true);
    await commit(f.db, ...eventArchiveStatements(f.db,candidate!,await prepareArchive(f.serverEnv,'event',candidate!,now)));
    const sourceKey=(key:string)=>{
      const [project,digest]=key.split('/');
      return (f.sqlite.query(`SELECT ${registeredObjectKeySql('?', '?')} AS key`).get(project!,digest!) as {key:string}).key;
    };
    await work(f,()=>verifySnapshotBundles(nativeDatabaseFile(f.sqlite),f.db,{...f.bucket,head:key=>f.bucket.head(sourceKey(key)),
      get:(key,options)=>f.bucket.get(sourceKey(key),options)}));
    expect(f.sqlite.query("SELECT name FROM sqlite_temp_master WHERE type='table'").all()).toEqual([]);
  } finally {f.sqlite.close();}
}

it('operator recovery refuses a bundle outside the bounded entry format',()=>bundled(async(f,verify)=>{
  f.sqlite.exec('UPDATE archive_bundles SET entry_count=65');
  await expect(verify()).rejects.toThrow('event_content_reference_invalid');
}));

it('verification, not the locator index, refuses an event that lost its envelope hash',()=>bundled(async(f,verify)=>{
  await verify();
  damageable(f.sqlite);
  f.sqlite.exec(`CREATE TABLE damaged AS SELECT * FROM events; DROP TABLE events; ALTER TABLE damaged RENAME TO events;
    UPDATE events SET envelope_hash=NULL WHERE bundle_id IS NOT NULL`);
  await expect(verify()).rejects.toThrow('content_bundle_entry_invalid');
}));

it('reads the proofs of a bundle before it counts the events naming it',()=>bundled(async(f,verify)=>{
  damageable(f.sqlite);
  f.sqlite.exec('UPDATE archive_bundles SET entry_count=0; DROP TABLE registered_content_proofs');
  await expect(verify()).rejects.toThrow('no such table: registered_content_proofs');
}));

it('totals the registered bytes before it looks for events without content',()=>{
  const f=sqliteEnv();
  try {
    damageable(f.sqlite);
    f.sqlite.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1025)
        INSERT INTO blobs(project_id,key,size,media_type,token_id,received_at) SELECT 'proj_1',i,9007199254740991,'text/plain','t',0 FROM n;
      ALTER TABLE event_refs RENAME COLUMN blob TO lost`);
    expect(()=>snapshotFacts(nativeDatabaseFile(f.sqlite))).toThrow('integer overflow');
  } finally {f.sqlite.close();}
});

it('streams registered objects, refusing a repeated key before it reads a later damaged row',()=>{
  const f=sqliteEnv(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'myco-recovery-stream-')),file=path.join(dir,'snapshot.sqlite');
  try {
    damageable(f.sqlite);
    const first='a'.repeat(64);
    f.sqlite.exec(`CREATE TABLE damaged AS SELECT * FROM blobs; DROP TABLE blobs; ALTER TABLE damaged RENAME TO blobs;
      INSERT INTO blobs(project_id,key,size) VALUES('proj_1','${first}',1),('proj_1','${first}',1),('proj_1','not a digest',1)`);
    fs.writeFileSync(file,f.sqlite.serialize());
    const objects=preparedObjects(file);
    expect(objects.next().value).toMatchObject({key:`proj_1/${first}`,bytes:1});
    objects.return(undefined);
    expect(()=>snapshotObjectFacts(file)).toThrow(`duplicate object key: proj_1/${first}`);
  } finally {f.sqlite.close();fs.rmSync(dir,{recursive:true,force:true});}
});
