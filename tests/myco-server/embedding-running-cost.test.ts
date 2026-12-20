import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { catchUpPhase } from '@myco-server-worker/db/projections/catchup.js';
import { rereadTranscripts } from './helpers/reread.js';
import { insertSwitch,pauseSwitch,resumeSwitch,deleteSwitch } from '@myco-server-worker/core/embedding/switch-store.js';
import { observedSettingsGuard } from '@myco-server-worker/core/settings.js';
import { recordedWork } from '@myco-server-worker/core/embedding/work-state.js';
import { prepareEmbeddingDue } from '@myco-server-worker/db/embeddings/work.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { embeddingProviderReady,embeddingProviderRevision,recordEmbeddingProviderFailure } from '@myco-server-worker/core/embedding/provider-state.js';
import { runEmbeddingJob, embeddingSweepPending } from '@myco-server-worker/core/embedding/jobs.js';
import { expect, test } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { hasEmbeddingWork } from '@myco-server-worker/core/embedding/work.js';
import { reconcileEmbedding, type EmbeddingContext } from '@myco-server-worker/core/embedding/reconcile.js';
import { EmbeddingUnavailable } from '@myco-server-worker/core/embedding/provider.js';
import { memoryBlobStore, sqliteEnv } from './helpers/fixtures.js';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { indexFixture } from './helpers/vector-index.js';
import { measuredStore } from './helpers/read-budget.js';
import { vectorId, type StoredVector } from '@myco-server-worker/core/embedding/vectors.js';
import { reconcileHubness, calibrationPending } from '@myco-server-worker/core/embedding/hubness.js';
import { readDocumentStatus, pendingPublication } from '@myco-server-worker/db/documents/status.js';
import { schemaD1Root } from './helpers/schema-template.js';

const NOW = 10 ** 12;
const MODEL = 'm';

/** The large size cost no more than the small one. */
function expectFlat(name: string, [small, large]: number[]) {
  expect(large!, name).toBeLessThanOrEqual(small!);
}

async function readyDocumentStatus(db: RelationalStore) {
  const status = await readDocumentStatus(db);
  if ('state' in status) throw new Error('publication_status_building');
  return status;
}

async function world(run: (measured: ReturnType<typeof measuredStore>) => Promise<void>, beforeFacts?: (db: RelationalStore) => Promise<void>) {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response(null); } }',
    compatibilityDate: '2026-07-01', d1Databases: ['DB'], ...(beforeFacts === undefined ? { resourcePersistencePath: await schemaD1Root() } : {}) }));
  try {
    const d1 = await mf.getD1Database('DB');
    // A world seeded before step 467 replays the steps around it; any other starts from the current schema.
    if (beforeFacts !== undefined) for (const step of SCHEMA_STEPS) {
      if (step.version === 467 && beforeFacts !== undefined) {
        await d1.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('p','p',1)").run();
        await beforeFacts(measuredStore(d1).db);
      }
      await d1.batch(step.statements.map((sql) => d1.prepare(sql)));
    }
    await d1.prepare("INSERT OR IGNORE INTO projects(project_id,name,created_at) VALUES('p','p',1)").run();
    await run(measuredStore(d1));
  } finally { await mf.dispose(); }
}

async function documents(db: RelationalStore, size: number) {
  await db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
    INSERT OR IGNORE INTO session_documents(project_id,session_id,state,generation,due_at,updated_at,build)
    SELECT 'p',printf('s-%06d',x),'live',1,0,1,'{"report":{"classes":{"body_missing":1}}}' FROM n`).bind(size).run();
  await db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
    INSERT OR IGNORE INTO transcripts(project_id,transcript_id,session_id,machine_id,size,first_received_at,last_received_at,token_id,imported_at)
    SELECT 'p',printf('t-%06d',x),printf('s-%06d',x),'machine',100,1,1,'token',CASE WHEN x%2=0 THEN 1 END FROM n`).bind(size).run();
}

async function plans(db: RelationalStore, size: number) {
  await db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < ?)
    INSERT OR IGNORE INTO plans(project_id,plan_key,session_id,event_id,machine_id,content,content_hash,status,created_at,updated_at,token_id,received_at)
    SELECT 'p',printf('plan-%06d',x),'session','event','machine','body','hash','active',1,1,'token',1 FROM n`).bind(size).run();
}

async function readyPlans(db: RelationalStore) {
  const rows = (await db.prepare("SELECT type,record_id,revision FROM embedding_versions WHERE project_id='p'").all<{ type: 'plan'; record_id: string; revision: string }>()).results;
  const ids = await Promise.all(rows.map(async row => [await vectorId({projectId:'p',modelKey:MODEL},row.type,row.record_id,row.revision),row.type,row.record_id,row.revision]));
  await db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
    SELECT 'p','m',json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]'),1,1 FROM json_each(?)`).bind(JSON.stringify(ids)).run();
}

const context = (db: RelationalStore, embed = async (_text: string) => [1, 0]) => ({
  db, blobs: memoryBlobStore(), vectors: cloudflareVectorStore(indexFixture()), provider: { modelKey: MODEL, embed },
});

test('a positive backlog is rechecked from indexed due heads without writes until source invalidation', async () => {
  const reads: number[] = [];
  await world(async (m) => {
    for (const size of [1_000, 4_000]) {
      await plans(m.db, size);
      await m.db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
        SELECT project_id,'m',record_id,type,record_id,revision,1,1 FROM embedding_versions WHERE record_id < printf('plan-%06d',?)`).bind(size).run();
      while ((await prepareEmbeddingDue(m.db, 'p', MODEL)).more);
      expect(await hasEmbeddingWork(m.db, 'p', MODEL, NOW)).toBe(true);
      m.reset();
      for (let i = 1; i <= 3; i++) expect(await hasEmbeddingWork(m.db, 'p', MODEL, NOW + i)).toBe(true);
      console.info(`positive admission ${size}: ${m.reads() / 3} rows/check, ${m.writes() / 3} writes/check`);
      reads.push(m.reads());
      expect(m.writes(), 'a recheck writes nothing').toBe(0);
      await m.db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
        SELECT project_id,'m',record_id,type,record_id,revision,1,1 FROM embedding_versions`).run();
      expect(await hasEmbeddingWork(m.db, 'p', MODEL, NOW + 4)).toBe(false);
    }
  });
  expectFlat('positive admission', reads);
});

test('selection seeks a late pending source without rereading completed sources', async () => {
  const reads: number[] = [];
  await world(async (m) => {
    // The first round also leaves a revised source and a second model behind; the later rounds measure the same state.
    for (const size of [1_000, 2_000, 8_000]) {
      await plans(m.db, size);
      await readyPlans(m.db);
      const c = context(m.db);
      for (let warm = 0; warm < 200; warm++) if ((await reconcileEmbedding(c, 'p', NOW)).phase === 'settled') break;
      await plans(m.db, size + 1);
      m.reset();
      expect((await reconcileEmbedding(c, 'p', NOW + 1)).processed).toBe(1);
      console.info(`late selection ${size}: ${m.reads()} rows/step, ${m.writes()} writes/step`);
      reads.push(m.reads());
      expect(await m.db.prepare(`SELECT 1 FROM embedding_receipts WHERE project_id='p' AND model_key='m' AND record_id=printf('plan-%06d',?) AND ready=1`).bind(size + 1).first()).not.toBeNull();
      await m.db.prepare("UPDATE plans SET content=content||' revised' WHERE plan_key= 'plan-000001'").run();
      expect((await reconcileEmbedding(c, 'p', NOW + 2)).processed).toBe(1);
      const other = {...c,provider:{...c.provider,modelKey:'other'}};
      await reconcileEmbedding(other,'p',NOW+3);
      await m.db.prepare("UPDATE plans SET content=content||' again' WHERE plan_key='plan-000001'").run();
      expect((await reconcileEmbedding(c,'p',NOW+4)).processed).toBe(1);
      expect(await m.db.prepare(`SELECT 1 FROM embedding_receipts r JOIN embedding_versions v ON v.project_id=r.project_id
        AND v.type=r.type AND v.record_id=r.record_id AND v.revision=r.revision WHERE r.model_key='m' AND r.record_id='plan-000001' AND r.ready=1`).first()).not.toBeNull();
    }
  });
  expectFlat('late selection', reads.slice(1));
}, 120_000);

test('a source change refuses the page commit calibration began against, and nothing publishes over the old population', async () => {
  await world(async (m) => {
    await m.db.prepare("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','a','built-in',1,1)").run();
    for (const size of [1_000,4_000]) {
      await m.db.prepare("UPDATE spores SET status='active' WHERE status<>'active'").run();
      await m.db.prepare('DELETE FROM embedding_hubness_members').run();
      await m.db.prepare('DELETE FROM embedding_cursors').run();
      await m.db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
        INSERT OR IGNORE INTO spores(project_id,id,agent_id,content,observation_type,created_at)
        SELECT 'p',printf('spore-%06d',x),'a','body','decision',1 FROM n`).bind(size).run();
      await m.db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
        SELECT project_id,'m',record_id,type,record_id,revision,1,1 FROM embedding_versions WHERE 1
        ON CONFLICT(project_id,model_key,id) DO UPDATE SET revision=excluded.revision`).run();
      await m.db.prepare(`INSERT INTO embedding_hubness_members(project_id,model_key,id,state,n,vector)
        SELECT project_id,model_key,id,CASE WHEN id=printf('spore-%06d',?) THEN 1 ELSE 0 END,
          CASE WHEN id=printf('spore-%06d',?) THEN 0 ELSE ?-2 END,'AACAPw==' FROM embedding_receipts WHERE model_key='m'`).bind(size,size,size).run();
      const c = context(m.db);
      expect(await calibrationPending(m.db,'p',MODEL,NOW)).toBe(true);
      await reconcileHubness(c,'p',NOW);
      m.reset();
      expect(await calibrationPending(m.db,'p',MODEL,NOW+1)).toBe(true);
      expect((await reconcileHubness(c,'p',NOW+1)).phase).toBe('hubness');
      await m.db.prepare("UPDATE spores SET status='obsolete' WHERE id='spore-000001'").run();
      await reconcileHubness(c,'p',NOW+2);
      expect((await m.db.prepare("SELECT neighbor_mean FROM embedding_receipts WHERE id='spore-000101'").first<{neighbor_mean:number|null}>())?.neighbor_mean).toBeNull();
    }
  });
});

test('document facts and drain telemetry stay bounded and reflect committed catalog changes', async () => {
  const polls: number[] = [];
  const telemetry: number[] = [];
  await world(async (m) => {
    expect(await readDocumentStatus(m.db)).toEqual({state:'building'});
    for (const phase of ['publicationInputs','publicationSessions'] as const) while (await catchUpPhase(m.db,phase)>0) {}
    for (const size of [1_000,4_000]) {
      await m.db.prepare('DELETE FROM transcript_publication').run();
      await documents(m.db,size);
      await m.db.prepare("UPDATE session_documents SET due_at=0,generation=1,build='{\"report\":{\"classes\":{\"body_missing\":1}}}'").run();
      m.reset();
      const status = await readyDocumentStatus(m.db);
      expect(status.sessions.live).toBe(size);
      expect(status.lagBytes).toBe(size*100);
      expect(status.differences).toEqual({body_missing:size});
      console.info(`document status ${size}: ${m.reads()} rows/poll`);
      polls.push(m.reads());
      m.reset();
      const pending = await pendingPublication(m.db,NOW);
      console.info(`publication telemetry ${size}: ${m.reads()} rows/wake, ${pending.sessions} sessions`);
      telemetry.push(m.reads());
      expect(pending).toEqual({sessions:128,transcripts:128,bytes:12_800,imported:{sessions:64,transcripts:64,bytes:6_400},limited:true});
      await m.db.prepare("UPDATE session_documents SET due_at=?,build=NULL WHERE project_id='p' AND session_id='s-000001'").bind(NOW+1).run();
      expect((await pendingPublication(m.db,NOW)).sessions).toBe(128);
      expect((await pendingPublication(m.db,NOW+1)).sessions).toBe(128);
      expect((await readyDocumentStatus(m.db)).differences).toEqual({body_missing:size-1});
      await m.db.prepare(`INSERT INTO transcript_publication(project_id,transcript_id,session_id,generation,published_offset,record_scheme,parser_version,updated_at)
        VALUES('p','t-000001','s-000001',1,40,'scheme',1,1)`).run();
      expect((await readyDocumentStatus(m.db)).lagBytes).toBe(size*100-40);
      expect((await pendingPublication(m.db,NOW+1)).bytes).toBe(12_800);
      await m.db.prepare("UPDATE session_documents SET generation=2 WHERE project_id='p' AND session_id='s-000001'").run();
      expect((await readyDocumentStatus(m.db)).lagBytes).toBe(size*100);
      const before = await readyDocumentStatus(m.db);
      await expect(m.db.batch([
        m.db.prepare("DELETE FROM session_documents WHERE project_id='p' AND session_id='s-000001'"),
        m.db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('p','duplicate',1)"),
      ])).rejects.toThrow();
      expect(await readyDocumentStatus(m.db)).toEqual(before);
      await m.db.prepare("DELETE FROM session_documents WHERE session_id='s-000002'").run();
      expect((await readyDocumentStatus(m.db)).sessions.live).toBe(size-1);
      await m.db.prepare(`INSERT INTO session_documents(project_id,session_id,state,generation,due_at,updated_at,build)
        VALUES('p','s-000002','live',1,0,1,'{"report":{"classes":{"body_missing":1}}}')`).run();
    }
  },db=>documents(db,1_000));
  expectFlat('document status', polls);
  expectFlat('publication telemetry', telemetry);
});

test('current provider quota holds admission and calls until its persisted deadline', async () => {
  const held: number[] = [];
  for (const size of [1_000,4_000]) await world(async (m) => {
    await plans(m.db,size);
    await readyPlans(m.db);
    const warm = context(m.db);
    for (let i=0;i<32;i++) await reconcileEmbedding(warm,'p',NOW);
    await m.db.prepare("DELETE FROM embedding_receipts WHERE record_id=printf('plan-%06d',?)").bind(size).run();
    let calls = 0;
    const until = NOW + 86_400_000;
    const c = context(m.db, async () => { calls++; throw new EmbeddingUnavailable('quota', { kind: 'quota', resetsAt: until, detail: 'quota' }); });
    await expect(reconcileEmbedding(c, 'p', NOW)).rejects.toThrow('quota');
    expect(await hasEmbeddingWork(m.db,'p',MODEL,NOW+1)).toBe(false);
    m.reset();
    for (const at of [NOW + 60_000, NOW + 120_000]) {
      const admitted = await hasEmbeddingWork(m.db,'p',MODEL,at);
      if (admitted) await reconcileEmbedding(c,'p',at);
      expect(admitted).toBe(false);
    }
    console.info(`provider hold ${size}: ${m.reads() / 2} rows/wake, ${m.writes() / 2} writes/wake, ${calls} calls`);
    expect(calls).toBe(1);
    held.push(m.reads());
    const fixture = sqliteEnv();
    try {
      const env = {...fixture.serverEnv,db:m.db,origin:'http://local.invalid',vectors:c.vectors,embeddingProvider:async()=>c.provider,
        harnessLaunch:async()=>{throw new Error('held provider dispatched');}};
      expect(await embeddingSweepPending(env,NOW+120_000)).toBe(true);
      expect(await runEmbeddingJob(env,NOW+120_000,{allowDispatch:false})).toEqual({changed:0,more:true,continueAfterMs:until-NOW-120_000});
    } finally { fixture.sqlite.close(); }
    await reconcileEmbedding(c,'p',NOW+120_000);
    expect(calls).toBe(1);
    expect(await m.db.prepare('SELECT 1 FROM embedding_source_failures').first()).toBeNull();
    await expect(reconcileEmbedding(c, 'p', until)).rejects.toThrow('quota');
    expect(calls).toBe(2);
    await m.db.prepare("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('embedding.model','\"changed\"',?,'operator')").bind(NOW).run();
    await expect(reconcileEmbedding(c,'p',NOW+180_000)).rejects.toThrow('quota');
    expect(calls).toBe(3);
  });
  expectFlat('provider hold', held);
});

test('an expired work deadline is probed once, a positive backlog is probed until it clears, and a clean row then rests', async () => {
  const f = sqliteEnv();
  try {
    const db = f.db;
    let probes = 0;
    const check = (at:number) => recordedWork(db,'proj_1',MODEL,'embedding','expiry',at,async()=>{
      probes++;
      return probes===1 ? {pending:false,wakeAt:NOW+1} : {pending:probes<5};
    });
    expect(await check(NOW)).toBe(false);
    expect(await check(NOW)).toBe(false);
    expect(probes).toBe(1);
    expect(await check(NOW+2)).toBe(true);
    expect(await check(NOW+3)).toBe(true);
    expect(await check(NOW+4)).toBe(true);
    expect(await check(NOW+5)).toBe(false);
    for(let i=6;i<10;i++) expect(await check(NOW+i)).toBe(false);
    expect(probes).toBe(5);
  } finally {f.sqlite.close();}
});

test('current providers recover from pause-class and malformed responses without a configuration change', async () => {
  for(const failure of [
    ...[401,402,404].map(status=>new EmbeddingUnavailable('provider refused',{kind:'http' as const,status,retryAfterMs:null,detail:'refused'})),
    new Error('invalid vector response'),
  ]) {
    const f = sqliteEnv();
    try {
      await f.db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('p','p',1)").run();
      await plans(f.db,1);
      let calls=0;
      const c=context(f.db,async()=>{if(++calls===1) throw failure;return [1,0];});
      await expect(reconcileEmbedding(c,'p',NOW)).rejects.toThrow();
      const held=await f.db.prepare('SELECT retry_at FROM embedding_provider_holds').first<{retry_at:number}>();
      expect(held!.retry_at).toBeGreaterThan(NOW);
      expect(held!.retry_at).toBeLessThanOrEqual(NOW+60*60_000);
      if(!(failure instanceof EmbeddingUnavailable)) expect(held!.retry_at).toBeLessThanOrEqual(NOW+60_000);
      await reconcileEmbedding(c,'p',held!.retry_at-1);
      expect(calls).toBe(1);
      expect((await reconcileEmbedding(c,'p',held!.retry_at)).processed).toBe(1);
      expect(calls).toBe(2);
      expect(await f.db.prepare("SELECT ready FROM embedding_receipts WHERE project_id='p'").first()).toEqual({ready:1});
    } finally {f.sqlite.close();}
  }
});

test('secret changes fence in-flight failures and invalidate holds on insert, update and delete', async () => {
  const f=sqliteEnv();
  try {
    await f.db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('p','p',1)").run();
      await plans(f.db,1);
    const secrets=deploymentSecretStore(f.db,wrappingKeyFromText(async () => btoa('w'.repeat(32)), 'test'));
    let calls=0;
    const c=context(f.db,async()=>{
      if(++calls===1) {
        await secrets.put('embedding.api_key','fake-key','operator',NOW);
        throw new EmbeddingUnavailable('old key rejected',{kind:'http',status:401,retryAfterMs:null,detail:'refused'});
      }
      return [1,0];
    });
    await expect(reconcileEmbedding(c,'p',NOW)).rejects.toThrow('old key rejected');
    expect(await embeddingProviderReady(f.db,MODEL,NOW+1)).toBe(true);
    expect((await reconcileEmbedding(c,'p',NOW+1)).processed).toBe(1);
    for(const mutate of [
      ()=>secrets.put('other.fake','fake','operator',NOW),
      ()=>secrets.put('other.fake','fake-replaced','operator',NOW),
      ()=>secrets.delete('other.fake','operator',NOW),
    ]) {
      await recordEmbeddingProviderFailure(f.db,MODEL,await embeddingProviderRevision(f.db),new Error('transient'),NOW,1);
      expect(await embeddingProviderReady(f.db,MODEL,NOW+1)).toBe(false);
      await mutate();
      expect(await embeddingProviderReady(f.db,MODEL,NOW+1)).toBe(true);
    }
  } finally {f.sqlite.close();}
});

async function settledSpores(db:RelationalStore,size:number,joiner=false) {
  await db.prepare("INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('a','a','built-in',1,1)").run();
  await db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
    INSERT OR IGNORE INTO spores(project_id,id,agent_id,content,observation_type,created_at)
    SELECT 'p',printf('spore-%06d',x),'a','body','decision',1 FROM n`).bind(size).run();
  await db.prepare(`INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
    SELECT project_id,'m',record_id,type,record_id,revision,1,1 FROM embedding_versions`).run();
  const count=size-(joiner ? 1 : 0);
  await db.prepare(`INSERT INTO embedding_hubness_members(project_id,model_key,id,state,n,vector)
    SELECT project_id,model_key,id,0,?,'AACAPw==' FROM embedding_receipts WHERE id<=printf('spore-%06d',?)`).bind(count-1,count).run();
}

test('a calibration start whose commit acknowledgement is lost still publishes every receipt', async () => {
  const f=sqliteEnv();
  try {
    await f.db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES('p','p',1)").run();
    await settledSpores(f.db,120,true);
    let armed=false;
    const db:RelationalStore={prepare:f.db.prepare.bind(f.db),batch:async statements=>{
      const result=await f.db.batch(statements);
      if(armed){armed=false;throw new Error('lost commit acknowledgement');}
      return result;
    }};
    const c:EmbeddingContext={...context(db),vectors:{...context(db).vectors,get:async (_scope,ids)=>{
      armed=true;return ids.map((id):StoredVector=>({id,values:[1,0],metadata:{
        type:'spore',record_id:id,revision:'fixture',status:'active',session_id:'',created_at:1,
        observation_type:'decision',release_state:'',release_confidence:'',
      }}));
    }}};
    await expect(reconcileHubness(c,'p',NOW)).rejects.toThrow('lost commit acknowledgement');
    for(let i=1;i<12;i++) await reconcileHubness(c,'p',NOW+i);
    expect(await f.db.prepare("SELECT COUNT(*) n, SUM(neighbor_mean=0) published FROM embedding_receipts WHERE model_key='m'").first()).toEqual({n:120,published:120});
    expect(await f.db.prepare("SELECT hubness_count FROM embedding_cursors WHERE project_id='p'").first()).toEqual({hubness_count:120});
    expect(await calibrationPending(f.db,'p',MODEL,NOW+20)).toBe(false);
  } finally {f.sqlite.close();}
});

test('calibration publication pages publish every settled member, a page at a time', async () => {
  for(const size of [1_000,4_000]) await world(async m=>{
    await settledSpores(m.db,size);
    await m.db.prepare("INSERT INTO embedding_cursors(project_id,hubness_cursor,hubness_token) VALUES('p','','token')").run();
    const c=context(m.db);
    await reconcileHubness(c,'p',NOW);
    for(let i=1;i<=3;i++){
      m.reset();
      expect((await reconcileHubness(c,'p',NOW+i)).processed).toBe(1);
    }
    expect(await m.db.prepare("SELECT COUNT(*) n FROM embedding_receipts WHERE neighbor_mean=0").first()).toEqual({n:200});
  });
});

test('bulk reread makes fully published sessions due and restores their byte lag', async () => {
  const perTranscript: number[] = [];
  for (const size of [1_000, 4_000]) await world(async m=>{
    await documents(m.db,size);
    await m.db.prepare(`INSERT INTO transcript_publication(project_id,transcript_id,session_id,generation,published_offset,record_scheme,parser_version,updated_at)
      SELECT project_id,transcript_id,session_id,1,0,'scheme',1,1 FROM transcripts`).run();
    await m.db.prepare(`UPDATE session_documents SET build='{"report":{"classes":{"body_missing":1,"other":2}}}'`).run();
    await m.db.prepare("UPDATE transcripts SET size=size+100 WHERE project_id='p' AND transcript_id='t-000001'").run();
    await m.db.prepare("UPDATE transcripts SET agent='test'").run();
    await m.db.prepare(`UPDATE transcript_publication AS p SET published_offset=(SELECT size FROM transcripts t
      WHERE t.project_id=p.project_id AND t.transcript_id=p.transcript_id)`).run();
    await m.db.prepare('UPDATE session_documents SET due_at=NULL').run();
    m.reset();
    expect(await rereadTranscripts(m.db,{agent:'test'})).toBe(size);
    console.info(`reread ${size}: ${m.reads()} read / ${m.writes()} written`);
    perTranscript.push(m.writes() / size);
    expect((await readyDocumentStatus(m.db)).lagBytes).toBe(size*100+100);
    expect((await pendingPublication(m.db,NOW)).limited).toBe(true);
  });
  // Each reread transcript costs the same writes however many the request covers.
  expectFlat('reread writes per transcript', perTranscript);
});

test('switch lifecycle changes fence failures from a superseded provider call', async () => {
  const f=sqliteEnv();
  try {
    const before=await embeddingProviderRevision(f.db);
    expect(await insertSwitch(f.db,{id:'switch',provider:'openai-compatible',model:'model',endpoint:'http://model.invalid',
      modelKey:MODEL,fromModelKey:'old',estimatedTokens:0,estimatedSources:0,startedAt:NOW,startedBy:'operator'},(await observedSettingsGuard(f.db,[])).assertion,NOW)).toBe('recorded');
    const rejectOld=async(revision:string)=>{
      await recordEmbeddingProviderFailure(f.db,MODEL,revision,new Error('old call failed'),NOW,1);
      expect(await embeddingProviderReady(f.db,MODEL,NOW+1)).toBe(true);
    };
    await rejectOld(before);
    await pauseSwitch(f.db,'switch','paused',NOW);
    const paused=await embeddingProviderRevision(f.db);
    await recordEmbeddingProviderFailure(f.db,MODEL,paused,new Error('failed'),NOW,1);
    expect(await resumeSwitch(f.db,'switch',NOW)).toBe(true);
    await rejectOld(paused);
    const active=await embeddingProviderRevision(f.db);
    expect(await deleteSwitch(f.db,'switch')).toBe(true);
    await rejectOld(active);
  } finally {f.sqlite.close();}
});
