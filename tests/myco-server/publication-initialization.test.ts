import { openPublication } from '@myco-server-worker/db/documents/open.js';
import { prepareDerivedStream } from '@myco-server-worker/core/registered-content.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { DocumentBatch } from '@myco-server-worker/ingest/document-batch.js';
import { publishDocuments as publishLegacy } from '@myco-server-worker/ingest/publish.js';
import { afterAll, expect, test } from 'bun:test';
import { catchUpPhase, catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { sharesSessionScheme } from '@myco-server-worker/db/documents/pins.js';
import { publishDocuments } from './helpers/capture.js';

import { statusMetadata } from '@myco-server-worker/db/documents/failure-head.js';
import { repairPublicationMetadata } from '@myco-server-worker/db/documents/metadata-catchup.js';
import { readDirectory, readPageChunk } from '@myco-server-worker/content/document-reader.js';
import { encodePageChunk, type DecodedChunk } from '@myco-server-worker/content/document.js';
import { documentFileStores, captureDocumentTranscript } from './helpers/document-stores.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { limits, MIN, one, user, reply, tx } from './helpers/document-publication.js';
import { resetProjectionCatchup } from './helpers/projection-rebuild.js';

const withDocumentStores = documentFileStores(12);
afterAll(() => withDocumentStores.close());

const id='tx_0123456789abcdef0123456789abcdef';
const resetPins=async(db:Parameters<typeof catchUpPhase>[0])=>{
  await db.prepare("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE projection='publication_pins'").run();
};
const finishPins=async(db:Parameters<typeof catchUpPhase>[0])=>{
  for(const phase of ['publicationPinGroups','publicationPinsReady'] as const) while(await catchUpPhase(db,phase)){}
};

test('capture during pin initialization waits without a terminal stop and publishes after pin admission',async()=>{
  await withDocumentStores(async(db,target)=>{
    const blobs=memoryBlobStore(),at=Date.now()-60*MIN;
    await resetPins(db);
    const env=await captureDocumentTranscript(db,blobs,'new',id,user('turn','retained')+reply('answer'),at,0,'codex');
    const source=await db.prepare('SELECT transcript_id,size FROM transcripts').first();
    await publishDocuments(env,at+20*MIN,limits());
    expect(await one(db,"SELECT COUNT(*) n FROM transcript_publication WHERE state='failed'"),target).toEqual({n:0});
    await finishPins(db);
    await publishDocuments(env,at+21*MIN,limits());
    expect(await one(db,"SELECT prompts,replies FROM session_documents WHERE session_id='new'"),target).toEqual({prompts:1,replies:1});
    expect(await db.prepare('SELECT transcript_id,size FROM transcripts').first(),target).toEqual(source);
  });
});

test.each(['missing','decode','ownership'] as const)('%s metadata isolates one session while catch-up and unrelated publication finish',async fault=>{
  await withDocumentStores(async(db,target)=>{
    const blobs=memoryBlobStore(),at=Date.now()-60*MIN;
    const env=await captureDocumentTranscript(db,blobs,'bad',id,user('bad','retained'),at,0,'codex');
    await captureDocumentTranscript(db,blobs,'good',id.slice(0,-1)+'0',user('good','retained'),at,0,'codex');
    await publishDocuments(env,at+20*MIN,limits());
    const directory=(await readDirectory(db,'project','bad'))!;
    const broken=[...directory.chunks.values()][0]!;
    if(fault==='missing')blobs.objects.delete(broken.object_key!);
    else {
      const source=blobs.objects.get(broken.object_key!)!;
      const chunk=await readPageChunk(env,broken);
      const bytes=fault==='decode'?new Uint8Array([1,2,3]):new Uint8Array(await encodePageChunk({...chunk,owners:[['held',{thread:'original',record:'record'}]]}));
      blobs.objects.set(broken.object_key!,{...source,bytes,size:bytes.length});
      if(fault==='ownership')await db.prepare("INSERT INTO document_owners VALUES('project','bad',1,'held','different','record')").run();
    }
    await db.prepare('DELETE FROM document_metadata_ready').run();
    await resetProjectionCatchup(db);
    for(let pass=0;pass<30;pass++)if(!(await catchUpProjections(db,{blobs,budget:{calls:120,wallMs:60000}})).more)break;
    expect(await one(db,"SELECT COUNT(*) n FROM projection_catchup WHERE done=0"),target).toEqual({n:0});
    expect((await statusMetadata(db)).documentPublishFailure,target).toContain('metadata_unavailable');
    await captureDocumentTranscript(db,blobs,'good',id.slice(0,-1)+'0',user('later','new bytes'),at+30*MIN,user('good','retained').length,'codex');
    await publishDocuments(env,at+40*MIN,limits());
    expect(await one(db,"SELECT prompts FROM session_documents WHERE session_id='good'"),target).toEqual({prompts:2});
    expect(await one(db,"SELECT COUNT(*) n FROM transcripts"),target).toEqual({n:2});
  });
});

test.each(['restart','advance'] as const)('%s metadata cannot be failed by an older in-flight blob read',async action=>{
  await withDocumentStores(async(db,target)=>{
    const blobs=memoryBlobStore(),at=Date.now()-60*MIN;
    const env=await captureDocumentTranscript(db,blobs,'restarted',id,user('turn','retained'),at,0,'codex');
    await publishDocuments(env,at+20*MIN,limits());
    if(action==='advance'){
      const row=[...(await readDirectory(db,'project','restarted'))!.chunks.values()].find(row=>row.kind==='page')!;
      const chunk=await readPageChunk(env,row),source=blobs.objects.get(row.object_key!)!;
      const owners=Array.from({length:300},(_,i)=>[`held-${i}`,{thread:'thread',record:`record-${i}`}] as [string,{thread:string;record:string}]);
      const bytes=new Uint8Array(await encodePageChunk({...chunk,owners}));
      blobs.objects.set(row.object_key!,{...source,bytes,size:bytes.length});
    }
    await db.prepare('DELETE FROM document_metadata_ready').run();
    await resetProjectionCatchup(db);
    let entered!:()=>void,release!:()=>void;
    const reading=new Promise<void>(resolve=>{entered=resolve;});
    const held=new Promise<void>(resolve=>{release=resolve;});
    const old=catchUpPhase(db,'publicationMetadata',at,{...blobs,get:async()=>{entered();await held;return null;}});
    await reading;
    if(action==='restart'){
      await resetProjectionCatchup(db);
      while(await catchUpPhase(db,'publicationMetadata',at,blobs)){}
    }else await catchUpPhase(db,'publicationMetadata',at,blobs);
    release();
    await expect(old).rejects.toThrow('publication_metadata_changed');
    while(await catchUpPhase(db,'publicationMetadata',at,blobs)){}
    expect(await one(db,"SELECT failure FROM document_metadata_ready WHERE session_id='restarted'"),target).toEqual({failure:null});
    await captureDocumentTranscript(db,blobs,'restarted',id,user('later','new bytes'),at+30*MIN,user('turn','retained').length,'codex');
    await publishDocuments(env,at+40*MIN,limits());
    expect(await one(db,"SELECT prompts FROM session_documents WHERE session_id='restarted'"),target).toEqual({prompts:2});
  });
});

const metadataWith=async(db:Parameters<typeof catchUpPhase>[0],blobs:ReturnType<typeof memoryBlobStore>,get:(key:string)=>unknown)=>{
  await db.prepare('DELETE FROM document_owners').run();
  await db.prepare('DELETE FROM document_metadata_ready').run();
  await db.prepare("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL,generation=generation+1 WHERE projection='publication_ownership'").run();
  const faulty=new Proxy(blobs,{get(store,key){return key==='get'?get:Reflect.get(store,key);}});
  await catchUpProjections(db,{blobs:faulty,budget:{calls:1000,wallMs:60000}});
};

for(const [name,fault,failure] of [
  ['one thrown read',()=>{throw new Error('object_store_unavailable');},'document_metadata_unreadable'],
  ['an object that comes back',async()=>null,'document_object_missing'],
] as const) test(`a session whose metadata failed on ${name} recovers when its session comes due, with nothing lost`,async()=>{
  await withDocumentStores(async(db,target)=>{
    const blobs=memoryBlobStore(),at=Date.now()-600*MIN;
    const first=user('turn','retained')+reply('answer');
    const env=await captureDocumentTranscript(db,blobs,'s1',id,first,at,0,'codex');
    await publishDocuments(env,at+20*MIN,limits());
    await metadataWith(db,blobs,fault);
    expect(await one(db,"SELECT failure FROM document_metadata_ready WHERE session_id='s1'"),target).toEqual({failure});
    await db.prepare("UPDATE session_documents SET due_at=0 WHERE session_id='s1'").run();
    await publishDocuments(env,at+60*MIN,limits());
    expect(await one(db,"SELECT failure,failure_chunk FROM document_metadata_ready WHERE session_id='s1'"),target).toEqual({failure:null,failure_chunk:null});
    await db.prepare("UPDATE session_documents SET due_at=0 WHERE session_id='s1'").run();
    await publishDocuments(env,at+61*MIN,limits());
    expect(await one(db,"SELECT prompts,replies FROM session_documents WHERE session_id='s1'"),target).toEqual({prompts:1,replies:1});
  });
});

const twoChunks=async(db:Parameters<typeof catchUpPhase>[0],at:number)=>{
  const blobs=memoryBlobStore();
  const env=await captureDocumentTranscript(db,blobs,'s',tx,user('turn','retained')+reply('answer'),at,0,'codex');
  await publishDocuments(env,at+20*MIN,limits());
  const chunks=[...(await readDirectory(db,'project','s'))!.chunks.values()].filter(c=>c.kind==='page'||c.metadata===1).sort((a,b)=>a.chunk_no-b.chunk_no);
  expect(chunks.length).toBeGreaterThanOrEqual(2);
  return {blobs,env,chunks};
};
const failure=(db:Parameters<typeof catchUpPhase>[0])=>one(db,"SELECT failure,failure_chunk FROM document_metadata_ready WHERE session_id='s'");

test('an ownership conflict in an early chunk holds the failure there, even when every later chunk is healthy',async()=>{
  await withDocumentStores(async(db,target)=>{
    const at=Date.now()-600*MIN,{blobs,chunks}=await twoChunks(db,at),first=chunks[0]!;
    const chunk=await readPageChunk({blobs},first),stored=blobs.objects.get(first.object_key!)!;
    const bytes=await encodePageChunk({...chunk,owners:[['conflicting',{thread:'source',record:'record'}],['unheld',{thread:'source',record:'second'}]]});
    blobs.objects.set(first.object_key!,{...stored,bytes,size:bytes.length});
    await metadataWith(db,blobs,async(k:string)=>k===first.object_key?null:blobs.get(k));
    await db.prepare("INSERT INTO document_owners VALUES('project','s',1,'conflicting','other','record')").run();
    expect(await repairPublicationMetadata(db,blobs,'project','s',at+30*MIN),target).toBe(false);
    expect(await failure(db),target).toEqual({failure:'document_ownership_conflict',failure_chunk:first.chunk_no});
    await repairPublicationMetadata(db,blobs,'project','s',at+31*MIN);
    expect(await failure(db),target).toEqual({failure:'document_ownership_conflict',failure_chunk:first.chunk_no});
    expect(await one(db,"SELECT COUNT(*) n FROM document_owners WHERE source_key='unheld'"),target).toEqual({n:0});
  });
});

test('a settled session whose metadata fails becomes due, keeps its signal, and recovers',async()=>{
  await withDocumentStores(async(db,target)=>{
    const at=Date.now()-600*MIN,{blobs,env,chunks}=await twoChunks(db,at);
    for(let n=0;n<5;n++)await publishDocuments(env,at+(21+n)*MIN,limits());
    expect(await one(db,"SELECT due_at FROM session_documents WHERE session_id='s'"),target).toEqual({due_at:null});
    await metadataWith(db,blobs,async(k:string)=>k===chunks[0]!.object_key?null:blobs.get(k));
    expect((await one(db,"SELECT due_at FROM session_documents WHERE session_id='s'"))!.due_at,target).not.toBeNull();
    await publishDocuments(env,Date.now()+8*24*60*MIN,limits());
    expect(await failure(db),target).toEqual({failure:null,failure_chunk:null});
  });
});

test('a transcript already read before pins build is judged by the scheme the pin will give it',async()=>{
  await withDocumentStores(async(db,target)=>{
    const blobs=memoryBlobStore(),at=Date.now()-60*MIN;
    await resetPins(db);
    await captureDocumentTranscript(db,blobs,'read',id,user('turn','retained'),at,0,'codex');
    await db.prepare("UPDATE transcripts SET parsed_offset=1 WHERE session_id='read'").run();
    expect(await sharesSessionScheme(db,'project','read','codex-turn-v1'),target).toBe(false);
  });
});

test('advancing one continuation preserves every owner and other continuation in a legacy metadata source', async () => {
  await withDocumentStores(async (db,target) => {
    const blobs=memoryBlobStore(),at=Date.now()-60*MIN;
    const ids=['tx_00000000000000000000000000000001','tx_00000000000000000000000000000002'];
    const first=ids.map((_,i)=>user('first-'+i,'prompt '+i)+reply('reply '+i));
    const env=await captureDocumentTranscript(db,blobs,'s',ids[0]!,first[0]!,at,0,'codex');
    await captureDocumentTranscript(db,blobs,'s',ids[1]!,first[1]!,at+1,0,'codex');
    await publishLegacy(env,at+20*MIN,limits());
    const directory=(await readDirectory(db,'project','s'))!;
    const legacy:DecodedChunk={pages:[],states:new Map(),owners:[]};
    for(const row of directory.chunks.values()){
      const chunk=await readPageChunk(env,row);
      legacy.pages.push(...chunk.pages);
      for(const [key,state] of chunk.states)legacy.states.set(key,state);
      legacy.owners!.push(...chunk.owners??[]);
    }
    for(let i=0;i<600;i++)legacy.owners!.push(['held-'+i,{thread:'held-thread',record:'held-record-'+i}]);
    const bytes=new Uint8Array(await encodePageChunk(legacy)),key=await sha256HexOf(bytes),source='legacy-metadata';
    const doc=(await one(db,"SELECT created_by_token_id token FROM sessions WHERE session_id='s'"))!;
    await prepareDerivedStream(env,{projectId:'project',sessionId:'s',tokenId:String(doc.token),sourceKind:'document',
      eventId:source,resourceId:source,envelopeHash:source},{size:bytes.length,digest:key,stream:()=>new Blob([bytes]).stream()},at,{sql:'1',params:[]});
    await db.batch([
      ...['session_chunks','document_owners','document_continuations','document_plan_keys','document_metadata_ready']
        .map(table=>db.prepare("DELETE FROM "+table+" WHERE project_id='project' AND session_id='s'")),
      db.prepare("INSERT INTO session_chunks(project_id,session_id,generation,chunk_no,blob_key,kind,encoding,bytes,source_id,state) VALUES('project','s',1,0,?,'page','gzip-ndjson',?,?,'live')").bind(key,bytes.length,source),
      db.prepare("UPDATE session_pages SET chunk_no=0 WHERE project_id='project' AND session_id='s'"),
      db.prepare("UPDATE session_documents SET next_chunk=1 WHERE project_id='project' AND session_id='s'"),
      db.prepare("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE projection='publication_ownership'"),
    ]);
    const prompts=(await db.prepare('SELECT prompt_id,preview FROM session_prompts ORDER BY prompt_id').all()).results;
    const { docs: [pending] } = await openPublication(db, 'project', 's', at);
    await expect(new DocumentBatch(env,'project','s',pending!, []).open()).rejects.toThrow('publication_ownership_building');
    for(let pass=0;;pass++){
      expect(pass,target).toBeLessThan(10);
      let calls=0;
      const changed=await catchUpPhase(db,'publicationMetadata',at,blobs,count=>{calls+=count;});
      expect(calls,target).toBeLessThanOrEqual(120);
      if(changed===0)break;
    }
    await catchUpPhase(db,'publicationOwnershipReady',at,blobs);
    for(const [i,id] of ids.entries()){
      await captureDocumentTranscript(db,blobs,'s',id,user('next-'+i,'next '+i)+reply('next reply '+i),at+30*MIN,first[i]!.length,'codex');
      for(let pass=0;;pass++){
        expect(pass,target).toBeLessThan(10);
        if(!(await publishLegacy(env,at+50*MIN,limits())).more)break;
      }
      expect(await one(db,"SELECT blob_key,metadata FROM session_chunks WHERE project_id='project' AND session_id='s' AND chunk_no=0"),target).toEqual({blob_key:key,metadata:1});
    }
    expect(await one(db,"SELECT prompts,replies,due_at FROM session_documents WHERE session_id='s'"),target).toEqual({prompts:4,replies:4,due_at:null});
    expect((await db.prepare('SELECT prompt_id,preview FROM session_prompts ORDER BY prompt_id').all()).results,target).toEqual(expect.arrayContaining(prompts));
    expect((await db.prepare('SELECT source_key,source_thread,source_record FROM document_owners ORDER BY source_key').all()).results,target)
      .toEqual(expect.arrayContaining(legacy.owners!.map(([source_key,owner])=>({source_key,source_thread:owner.thread,source_record:owner.record}))));
    expect((await db.prepare('SELECT transcript_id FROM transcripts ORDER BY transcript_id').all()).results,target).toEqual(ids.map(transcript_id=>({transcript_id})));
  });
});
