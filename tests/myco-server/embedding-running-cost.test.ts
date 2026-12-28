import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { rereadTranscripts } from './helpers/reread.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { embeddingProviderReady,embeddingProviderRevision,recordEmbeddingProviderFailure } from '@myco-server-worker/core/embedding/provider-state.js';
import { expect, test } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { reconcileEmbedding, type EmbeddingContext } from '@myco-server-worker/core/embedding/reconcile.js';
import { EmbeddingUnavailable } from '@myco-server-worker/core/embedding/provider.js';
import { memoryBlobStore, sqliteEnv } from './helpers/fixtures.js';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { indexFixture } from './helpers/vector-index.js';
import { measuredStore } from './helpers/read-budget.js';
import { type StoredVector } from '@myco-server-worker/core/embedding/vectors.js';
import { reconcileHubness, calibrationPending } from '@myco-server-worker/core/embedding/hubness.js';
import { readDocumentStatus, pendingPublication } from '@myco-server-worker/db/documents/status.js';
import { schemaD1Root } from './helpers/schema-template.js';

const NOW = 10 ** 12;
const MODEL = 'm';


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

const context = (db: RelationalStore, embed = async (_text: string) => [1, 0]) => ({
  db, blobs: memoryBlobStore(), vectors: cloudflareVectorStore(indexFixture()), provider: { modelKey: MODEL, embed },
});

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

test('bulk reread makes fully published sessions due and restores their byte lag', async () => {
  await world(async m=>{
    const size = 1_000;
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
    expect((await readyDocumentStatus(m.db)).lagBytes).toBe(size*100+100);
    expect((await pendingPublication(m.db,NOW)).limited).toBe(true);
  });
});
