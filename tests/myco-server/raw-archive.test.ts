import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { expect, it } from 'bun:test';
import { archiveRawSources } from '@myco-server-worker/core/raw-archive.js';
import { eventContent } from '@myco-server-worker/core/event-content.js';
import { measuredContentEnv } from '@myco-server-worker/core/content-budget.js';
import { pageSegments } from '@myco-server-worker/read/transcript.js';
import { PARSER_VERSION } from '@myco-server-worker/constants.js';
import { ingestEvent } from './helpers/capture.js';
import { registerBlob } from './helpers/d1.js';
import { envelope, sqliteEnv, uuid } from './helpers/fixtures.js';

const NOW=Date.now();
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');

/** A transcript's live publication standing at `offset`, in `state`. */
function publishTranscript(sqlite: Database, transcriptId: string, offset: number, state: 'active' | 'failed' = 'active') {
  sqlite.query(`INSERT OR REPLACE INTO transcript_publication(project_id,transcript_id,generation,session_id,published_offset,record_scheme,parser_version,state,updated_at)
    SELECT t.project_id,t.transcript_id,d.generation,t.session_id,?,'source-record-v1',1,?,1 FROM transcripts t
      JOIN session_documents d ON d.project_id=t.project_id AND d.session_id=t.session_id AND d.state='live' WHERE t.transcript_id=?`).run(offset,state,transcriptId);
}

async function heldSegment(parsedOffset: number, publication: 'active' | 'failed' = 'active') {
  const f=sqliteEnv();
  const text='retained source bytes';
  const blobKey=digest(text);
  f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-held','m','token',1,1)`).run();
  const physical=registerBlob(f.sqlite,{projectId:'proj_1',key:blobKey,size:Buffer.byteLength(text),receivedAt:1});
  f.bucket.seed(physical,{size:Buffer.byteLength(text),bytes:new TextEncoder().encode(text)});
  f.sqlite.query(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,agent,size,
    first_received_at,last_received_at,token_id,parsed_offset,prompt_identity_scheme)
    VALUES('proj_1','tx_55555555555555555555555555555555','s-held','m','claude-code',?,1,1,'token',?,'claude-v1')`)
    .run(Buffer.byteLength(text),parsedOffset);
  publishTranscript(f.sqlite,'tx_55555555555555555555555555555555',parsedOffset,publication);
  f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
    created_at,received_at,payload_bytes,raw_revision)
    VALUES('proj_1','e-held','s-held','token','transcript.segment','cli','{}',?,1,?,2,1)`)
    .run(digest('held envelope'),NOW);
  f.sqlite.query(`INSERT INTO transcript_segments(project_id,transcript_id,base_offset,length,blob_key,event_id,
    created_at,received_at,token_id) VALUES('proj_1','tx_55555555555555555555555555555555',0,? ,?,'e-held',1,1,'token')`)
    .run(Buffer.byteLength(text),blobKey);
  f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
  return f;
}

it('archives an aged inline event exactly before clearing its stored body, though storing it outlasts the wake allowance', async () => {
  const f=sqliteEnv();
  try {
    const payload='{"text":"exact  é  bytes","origin":"user"}';
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','sess_archive','m','token',1,1)`).run();
    f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
      created_at,received_at,payload_bytes,raw_revision) VALUES('proj_1','evt_archive','sess_archive','token',
      'prompt','import',?,?,1,1,?,1)`).run(payload,digest('envelope'),Buffer.byteLength(payload));
    const put=f.serverEnv.blobs.put.bind(f.serverEnv.blobs); f.serverEnv.blobs.put=async(...args)=>{await new Promise(done=>setTimeout(done,120));return put(...args);};
    const slow=measuredContentEnv(f.serverEnv,{statements:500,blobCalls:500,wallMs:100}).env;
    let archived=0;
    for(let pass=0;pass<6&&archived===0;pass+=1) archived=(await archiveRawSources(slow,NOW,30)).changed;
    expect(archived).toBe(1);
    expect(f.sqlite.query(`SELECT payload,payload_format FROM events WHERE event_id='evt_archive'`).get())
      .toEqual({payload:JSON.stringify({promptId:null,responseId:null,toolCallId:null,blob:null,outputBlob:null,parentPromptId:null,subagentId:null,phase:null}),payload_format:'archived'});
    expect(await eventContent(f.serverEnv,'proj_1','evt_archive')).toBe(payload);
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM raw_archive_refs WHERE source_kind='event'`).get()).toEqual({n:0});
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM archive_bundles`).get()).toEqual({n:1});
  } finally {f.sqlite.close();}
});

it('splits one session at a claim-owner boundary while retaining exact event bytes', async () => {
  const f=sqliteEnv();
  try {
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-claims','m','token',1,1)`).run();
    f.sqlite.query(`INSERT INTO raw_credentials(token_id,owner_member_id,provenance)
      VALUES('token',NULL,'missing')`).run();
    f.sqlite.query(`INSERT INTO raw_claims(id,owner_member_id,cutoff_revision,min_revision,created_at,preview)
      VALUES('claim-a','mem_machine_1',1,1,1,'{}'),('claim-b','mem_machine_2',2,2,1,'{}')`).run();
    const bodies=['{"claim":"one"}','{"claim":"two"}'];
    for(const [index,payload] of bodies.entries()) {
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes,raw_revision)
        VALUES('proj_1',?,'s-claims','token','prompt','import',?,?,?,1,?,?)`)
        .run(`e-claim-${index}`,payload,digest(`claim-${index}`),index+1,Buffer.byteLength(payload),index+1);
    }
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(1);
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(1);
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM archive_bundles`).get()).toEqual({n:2});
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM raw_archive_refs WHERE source_kind='event'`).get()).toEqual({n:0});
    for(const [index,payload] of bodies.entries())
      expect(await eventContent(f.serverEnv,'proj_1',`e-claim-${index}`)).toBe(payload);
  } finally {f.sqlite.close();}
});

it('holds a bundle when a claim changes one entry owner before adoption', async () => {
  const f=sqliteEnv();
  try {
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-claim-race','m','token',1,1)`).run();
    f.sqlite.query(`INSERT INTO raw_credentials(token_id,owner_member_id,provenance)
      VALUES('token',NULL,'missing')`).run();
    for(let index=1;index<=2;index+=1) {
      const payload=JSON.stringify({text:`claim race ${index}`});
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes,raw_revision)
        VALUES('proj_1',?,'s-claim-race','token','prompt','import',?,?,?,1,?,?)`)
        .run(`e-race-${index}`,payload,digest(`race-${index}`),index,Buffer.byteLength(payload),index);
    }
    const db=f.db;
    const disturbed={...f.serverEnv,db:{...db,batch:async (statements:Parameters<typeof db.batch>[0])=>{
      if(statements.some(statement=>(statement as {sql?:string}).sql?.includes('UPDATE events SET'))) {
        f.sqlite.query(`INSERT INTO raw_claims(id,owner_member_id,cutoff_revision,min_revision,created_at,preview)
          VALUES('claim-race','mem_machine_1',2,2,1,'{}')`).run();
      }
      return db.batch(statements);
    }}};
    await expect(archiveRawSources(disturbed,NOW,30)).rejects.toThrow();
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id='s-claim-race' AND payload_format='inline'`).get())
      .toEqual({n:2});
    expect(f.sqlite.query(`SELECT cursor_received,cursor_rowid FROM raw_event_archive_state WHERE id=1`).get())
      .toEqual({cursor_received:-1,cursor_rowid:-1});
  } finally {f.sqlite.close();}
});

it('packs one session across distinct event revisions with the same uploader', async () => {
  const f=sqliteEnv();
  try {
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-packed','m','token',1,1)`).run();
    f.sqlite.query(`INSERT INTO raw_credentials(token_id,owner_member_id,provenance)
      VALUES('token','mem_machine_1','recorded')`).run();
    const bodies=Array.from({length:5},(_,i)=>JSON.stringify({text:`event ${i}`}));
    for(const [index,payload] of bodies.entries()) {
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes,raw_revision)
        VALUES('proj_1',?,'s-packed','token','prompt','import',?,?,?,1,?,?)`)
        .run(`e-packed-${index}`,payload,digest(`packed-${index}`),index+1,Buffer.byteLength(payload),index+1);
    }
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(5);
    expect(f.sqlite.query(`SELECT COUNT(*) AS n,MAX(entry_count) AS entries FROM archive_bundles`).get())
      .toEqual({n:1,entries:5});
    for(const [index,payload] of bodies.entries())
      expect(await eventContent(f.serverEnv,'proj_1',`e-packed-${index}`)).toBe(payload);
  } finally {f.sqlite.close();}
});

it('keeps session archive and tombstone ownership separate for one uploader', async () => {
  const f=sqliteEnv();
  try {
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    f.sqlite.query(`INSERT INTO raw_credentials(token_id,owner_member_id,provenance)
      VALUES('token','mem_machine_1','recorded')`).run();
    for(const [index,session] of ['s-first','s-second'].entries()) {
      f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1',?,'m','token',1,1)`).run(session);
      const payload=JSON.stringify({session});
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes,raw_revision)
        VALUES('proj_1',?,?,'token','prompt','import',?,?,1,1,?,?)`)
        .run(`e-session-${index}`,session,payload,digest(session),Buffer.byteLength(payload),index+1);
    }
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(1);
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(1);
    expect(f.sqlite.query(`SELECT session_id,entry_count FROM archive_bundles ORDER BY session_id`).all())
      .toEqual([{session_id:'s-first',entry_count:1},{session_id:'s-second',entry_count:1}]);
  } finally {f.sqlite.close();}
});

it('archives an event once it comes due, whatever was archived before it', async () => {
  const f=sqliteEnv();
  try {
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-wrap','m','token',1,1)`).run();
    const young='{"age":"young"}',old='{"age":"old"}';
    for(const [id,payload,created,received] of [['e-young',young,1,NOW],['e-old',old,2,1]] as const) {
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes)
        VALUES('proj_1',?,'s-wrap','token','prompt','import',?,?,?,?,?)`)
        .run(id,payload,digest(id),created,received,Buffer.byteLength(payload));
    }
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(1);
    expect(f.sqlite.query(`SELECT payload_format FROM events WHERE event_id='e-young'`).get())
      .toEqual({payload_format:'inline'});
    expect((await archiveRawSources(f.serverEnv,NOW+100*86_400_000,30)).changed).toBe(1);
    expect(await eventContent(f.serverEnv,'proj_1','e-young')).toBe(young);
    expect(await eventContent(f.serverEnv,'proj_1','e-old')).toBe(old);
  } finally {f.sqlite.close();}
});

it('streams a source beyond the ordinary page target without blocking a later due event', async () => {
  const f=sqliteEnv();
  try {
    const large=JSON.stringify({text:'é'.repeat(600_000)});
    const small='{"later":true}';
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','sess_large','m','token',1,1)`).run();
    for (const [id,payload] of [['a-large',large],['b-later',small]] as const) {
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes,raw_revision)
        VALUES('proj_1',?,'sess_large','token','prompt','import',?,?,1,1,?,1)`)
        .run(id,payload,digest(id),Buffer.byteLength(payload));
    }
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(0);
    expect(f.sqlite.query(`SELECT cursor_id FROM raw_archive_state WHERE id=1`).get()).toEqual({cursor_id:''});
    expect(f.sqlite.query(`SELECT payload_format FROM events WHERE event_id='a-large'`).get()).toEqual({payload_format:'inline'});
    let archived=0;
    for(let pass=0;pass<8&&archived===0;pass+=1) archived=(await archiveRawSources(f.serverEnv,NOW,30)).changed;
    expect(archived).toBe(1);
    expect(await eventContent(f.serverEnv,'proj_1','a-large')).toBe(large);
    expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(1);
    expect(await eventContent(f.serverEnv,'proj_1','b-later')).toBe(small);
  } finally {f.sqlite.close();}
});

it('archives a historical segment with its exact bytes and offset', async () => {
  const text='retained source bytes',key=digest(text),f=await heldSegment(Buffer.byteLength(text));
  try {
    f.sqlite.run("DELETE FROM raw_archive_refs");
    f.sqlite.run('UPDATE raw_archive_state SET phase=0');
    for(let pass=0;pass<10;pass+=1) await archiveRawSources(f.serverEnv,NOW+100*86_400_000,30);
    expect(f.sqlite.query(`SELECT 1 FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'`).get()).toBeNull();
    expect(f.sqlite.query(`SELECT disposition,archive_key FROM raw_archive_refs
      WHERE source_kind='transcript' AND transcript_id='tx_55555555555555555555555555555555'`).get())
      .toEqual({disposition:'archived',archive_key:key});
    expect((await pageSegments(f.db,{projectId:'proj_1'},'tx_55555555555555555555555555555555')).rows)
      .toEqual([{baseOffset:0,length:Buffer.byteLength(text),blobKey:key,createdAt:1,availability:'archived'}]);
    const held=await f.serverEnv.blobs.get(registerBlob(f.sqlite,{projectId:'proj_1',key,size:text.length,receivedAt:1}));
    expect(held===null?null:await new Response(held.body).text()).toBe(text);
    // Sent again after it was archived, the segment is the one held; other bytes there are told what is.
    const resend=async (event:number,body:string)=>{
      registerBlob(f.sqlite,{projectId:'proj_1',key:digest(body),size:Buffer.byteLength(body),receivedAt:1});
      return ingestEvent(f.db,{projectId:'proj_1',machineId:'m',tokenId:'token',bodyBytes:1,now:NOW},envelope({eventId:uuid(event),sessionId:'s-held',kind:'transcript.segment',
        payload:{transcriptId:'tx_55555555555555555555555555555555',baseOffset:0,length:Buffer.byteLength(body),blob:digest(body),agent:'claude-code'}}),f.serverEnv);
    };
    expect(await resend(1,text)).toMatchObject({persisted:true,duplicate:true});
    expect(await resend(2,'other source bytes')).toMatchObject({persisted:false,transcript:{held:[{baseOffset:0,length:text.length,digestPrefix:key.slice(0,32)}]}});
  } finally {f.sqlite.close();}
});

it('passes by a segment whose record lost its source key, and still archives a due event', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    for(let pass=0;pass<3;pass+=1) await archiveRawSources(f.serverEnv,NOW+100*86_400_000,30).catch(()=>undefined);
    f.sqlite.query(`UPDATE raw_archive_refs SET disposition='hot',source_blob_key=NULL WHERE transcript_id='tx_55555555555555555555555555555555'`).run();
    f.sqlite.query(`UPDATE events SET received_at=1,kind='prompt',payload='{"text":"due"}',payload_bytes=14,payload_format='inline' WHERE event_id='e-held'`).run();
    for(let pass=0;pass<6;pass+=1) await archiveRawSources(f.serverEnv,NOW,30);
    expect(f.sqlite.query(`SELECT payload_format FROM events WHERE event_id='e-held'`).get()).toEqual({payload_format:'archived'});
    expect(f.sqlite.query(`SELECT disposition FROM raw_archive_refs WHERE transcript_id='tx_55555555555555555555555555555555'`).get()).toEqual({disposition:'hot'});
  } finally {f.sqlite.close();}
});

it('stops on a store fault, whatever its message reads like, and archives the segment once the store answers', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    const put=f.bucket.put;
    f.bucket.put=async()=>{throw new Error('raw_archive_segment_source_changed');};
    await expect(archiveRawSources(f.serverEnv,NOW,30)).rejects.toThrow();
    f.bucket.put=put;
    expect(await archiveRawSources(f.serverEnv,NOW,30)).toEqual({changed:1,more:true});
    expect(f.sqlite.query(`SELECT disposition FROM raw_archive_refs WHERE transcript_id='tx_55555555555555555555555555555555'`).get()).toEqual({disposition:'archived'});
  } finally {f.sqlite.close();}
});

it('reaches a parsed transcript after same-age held transcript pages', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    for(let index=0;index<40;index+=1) {
      const id=`tx-${String(index).padStart(3,'0')}`;
      f.sqlite.query(`INSERT INTO raw_archive_refs(project_id,source_kind,source_id,session_id,size,received_at,
        transcript_id,base_offset,length,token_id,eligible_at)
        VALUES('proj_1','transcript',?,'s-held',1,1,?,0,1,'token',1)`).run(id,id);
    }
    let archived=false;
    for(let pass=0;pass<8&&!archived;pass+=1) {
      await archiveRawSources(f.serverEnv,NOW,30);
      archived=f.sqlite.query(`SELECT 1 FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'`).get()===null;
    }
    expect(archived).toBe(true);
    expect(f.sqlite.query(`SELECT disposition FROM raw_archive_refs WHERE transcript_id='tx_55555555555555555555555555555555'`).get())
      .toEqual({disposition:'archived'});
  } finally {f.sqlite.close();}
});

it('keeps inline bytes and its cursor when publication lacks a durability acknowledgement', async () => {
  const f=sqliteEnv();
  try {
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-fault','m','token',1,1)`).run();
    const payload='{"held":"original"}';
    f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
      created_at,received_at,payload_bytes,raw_revision)
      VALUES('proj_1','evt_fault','s-fault','token','prompt','import',?,?,1,1,?,1)`)
      .run(payload,digest('fault-envelope'),Buffer.byteLength(payload));
    const put=f.bucket.put.bind(f.bucket);
    f.bucket.put=async(key,value,options)=>{
      const stored=await put(key,value,options);
      return {size:stored.size};
    };
    await expect(archiveRawSources(f.serverEnv,NOW,30)).rejects.toThrow('content_durability_unavailable');
    expect(f.sqlite.query(`SELECT payload,payload_format FROM events WHERE event_id='evt_fault'`).get())
      .toEqual({payload,payload_format:'inline'});
    expect(f.sqlite.query(`SELECT cursor_received,cursor_rowid FROM raw_event_archive_state WHERE id=1`).get())
      .toEqual({cursor_received:-1,cursor_rowid:-1});
    expect(f.sqlite.query(`SELECT COUNT(*) AS n FROM archive_bundles`).get()).toEqual({n:0});
  } finally {f.sqlite.close();}
});

it('holds unpublished or failed segments while eligible event bodies can archive', async () => {
  for(const [offset,publication] of [[0,'active'],[Buffer.byteLength('retained source bytes'),'failed']] as const) {
    const f=await heldSegment(offset,publication);
    try {
      if(publication==='active') f.sqlite.run("UPDATE events SET received_at=1 WHERE event_id='e-held'");
      expect(await archiveRawSources(f.serverEnv,NOW,30)).toEqual(publication==='active'?{changed:1,more:true}:{changed:0,more:false});
      expect(f.sqlite.query(`SELECT 1 FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'`).get()).not.toBeNull();
      expect(f.sqlite.query(`SELECT disposition FROM raw_archive_refs WHERE source_kind='transcript'`).get())
        .toEqual({disposition:'hot'});
    } finally {f.sqlite.close();}
  }
});

it('holds a parsed transcript source throughout an active recovery hold', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    const put=f.bucket.put.bind(f.bucket);
    f.bucket.put=async (...args)=>{
      f.sqlite.run(`INSERT INTO recovery_holds(token,acquired_at) VALUES('recovery',1)`);
      return put(...args);
    };
    await expect(archiveRawSources(f.serverEnv,NOW,30)).rejects.toThrow();
    expect(await archiveRawSources(f.serverEnv,NOW,30)).toEqual({changed:0,more:false});
    expect(f.sqlite.query(`SELECT 1 FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'`).get()).not.toBeNull();
    expect(f.sqlite.query(`SELECT disposition FROM raw_archive_refs WHERE source_kind='transcript'`).get())
      .toEqual({disposition:'hot'});
  } finally {f.sqlite.close();}
});

it('keeps a parsed segment hot when its prepared receipt loses proof before clear', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    const db=f.db;
    const disturbed={...f.serverEnv,db:{...db,batch:async (statements:Parameters<typeof db.batch>[0])=>{
      if(statements.some(statement=>(statement as {sql?:string}).sql?.includes("UPDATE raw_archive_refs SET archive_key="))) {
        f.sqlite.query(`DELETE FROM registered_content_proofs WHERE source_kind='receipt'`).run();
      }
      return db.batch(statements);
    }}};
    await expect(archiveRawSources(disturbed,NOW,30)).rejects.toThrow();
    expect(f.sqlite.query(`SELECT 1 FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'`).get()).not.toBeNull();
    expect(f.sqlite.query(`SELECT disposition FROM raw_archive_refs WHERE source_kind='transcript'`).get())
      .toEqual({disposition:'hot'});
  } finally {f.sqlite.close();}
});

it('refuses a changed source or a source that crosses the raw age boundary before clear', async () => {
  for(const mismatch of ['content','age'] as const) {
    const f=sqliteEnv();
    try {
      const payload='{"source":"held"}';
      f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-guard','m','token',1,1)`).run();
      f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
        created_at,received_at,payload_bytes,raw_revision)
        VALUES('proj_1','e-guard','s-guard','token','prompt','import',?,?,1,1,?,1)`)
        .run(payload,digest('guard envelope'),Buffer.byteLength(payload));
      f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
      const db=f.db;
      const disturbed={...f.serverEnv,db:{...db,batch:async (statements:Parameters<typeof db.batch>[0])=>{
        if(statements.some(statement=>(statement as {sql?:string}).sql?.includes('UPDATE events SET'))) {
          if(mismatch==='content') f.sqlite.query(`UPDATE events SET payload='{"source":"changed"}' WHERE event_id='e-guard'`).run();
          else f.sqlite.query(`UPDATE events SET received_at=? WHERE event_id='e-guard'`).run(NOW);
        }
        return db.batch(statements);
      }}};
      await expect(archiveRawSources(disturbed,NOW,30)).rejects.toThrow();
      expect(f.sqlite.query(`SELECT payload_format FROM events WHERE event_id='e-guard'`).get())
        .toEqual({payload_format:'inline'});
      expect(f.sqlite.query(`SELECT cursor_received,cursor_rowid FROM raw_event_archive_state WHERE id=1`).get())
        .toEqual({cursor_received:-1,cursor_rowid:-1});
    } finally {f.sqlite.close();}
  }
});

it('keeps inline event bytes when a prepared receipt loses its registered proof before clear', async () => {
  const f=sqliteEnv();
  try {
    const payload='{"receipt":"required"}';
    f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-receipt','m','token',1,1)`).run();
    f.sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
      created_at,received_at,payload_bytes,raw_revision)
      VALUES('proj_1','e-receipt','s-receipt','token','prompt','import',?,?,1,1,?,1)`)
      .run(payload,digest('receipt envelope'),Buffer.byteLength(payload));
    f.sqlite.query(`UPDATE raw_archive_state SET phase=2 WHERE id=1`).run();
    const db=f.db;
    const disturbed={...f.serverEnv,db:{...db,batch:async (statements:Parameters<typeof db.batch>[0])=>{
      if(statements.some(statement=>(statement as {sql?:string}).sql?.includes('UPDATE events SET'))) {
        f.sqlite.query(`DELETE FROM registered_content_proofs WHERE source_kind='receipt'`).run();
      }
      return db.batch(statements);
    }}};
    await expect(archiveRawSources(disturbed,NOW,30)).rejects.toThrow();
    expect(f.sqlite.query(`SELECT payload,payload_format FROM events WHERE event_id='e-receipt'`).get())
      .toEqual({payload,payload_format:'inline'});
    expect(f.sqlite.query(`SELECT cursor_received,cursor_rowid FROM raw_event_archive_state WHERE id=1`).get())
      .toEqual({cursor_received:-1,cursor_rowid:-1});
  } finally {f.sqlite.close();}
});

it('reasserts the learning hold when the document leaves live after segment selection', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    f.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')");
    publishTranscript(f.sqlite,'tx_55555555555555555555555555555555',Buffer.byteLength('retained source bytes'));
    f.sqlite.run("UPDATE session_documents SET last_record_at=1 WHERE session_id='s-held'");
    let changed=false;
    const db=f.db;
    const env={...f.serverEnv,db:{...db,batch:async(statements:Parameters<typeof db.batch>[0])=>{
      if(!changed&&statements.some(statement=>(statement as {sql?:string}).sql?.includes('UPDATE raw_archive_refs SET archive_key='))) {
        changed=true;
        f.sqlite.run("UPDATE session_documents SET state='convert' WHERE session_id='s-held'");
      }
      return db.batch(statements);
    }}};
    await expect(archiveRawSources(env,NOW,30)).rejects.toThrow();
    expect(changed).toBe(true);
    expect(f.sqlite.query("SELECT disposition FROM raw_archive_refs WHERE transcript_id='tx_55555555555555555555555555555555'").get()).toEqual({disposition:'hot'});
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'").get()).toEqual({n:1});
  } finally {f.sqlite.close();}
});

it('passes by a published segment while its session is being deleted', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    publishTranscript(f.sqlite,'tx_55555555555555555555555555555555',Buffer.byteLength('retained source bytes'));
    f.sqlite.run("UPDATE session_documents SET last_record_at=1 WHERE session_id='s-held'");
    f.sqlite.run("INSERT INTO session_tombstones(project_id,session_id,reason,created_at,created_by) VALUES('proj_1','s-held','asked',1,'owner')");
    for(let pass=0;pass<3;pass+=1) expect((await archiveRawSources(f.serverEnv,NOW,30)).changed).toBe(0);
    expect(f.sqlite.query("SELECT disposition FROM raw_archive_refs WHERE transcript_id='tx_55555555555555555555555555555555'").get()).toEqual({disposition:'hot'});
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'").get()).toEqual({n:1});
  } finally {f.sqlite.close();}
});

it('advances and wraps past learning-held transcript pages before revisiting released source', async () => {
  const f=await heldSegment(Buffer.byteLength('retained source bytes'));
  try {
    f.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')");
    for(let index=0;index<21;index++) {
      const session=`s-copy-${index}`,transcript=`tx-copy-${index}`,event=`e-copy-${index}`;
      f.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1',?,'m','token',1,1)",[session]);
      f.sqlite.run(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,agent,size,first_received_at,last_received_at,token_id,parsed_offset,prompt_identity_scheme)
        SELECT project_id,?,?,machine_id,agent,size,first_received_at,last_received_at,token_id,parsed_offset,prompt_identity_scheme
        FROM transcripts WHERE transcript_id='tx_55555555555555555555555555555555'`,[transcript,session]);
      publishTranscript(f.sqlite,transcript,Buffer.byteLength('retained source bytes'));
      f.sqlite.run("UPDATE session_documents SET state='convert' WHERE session_id=?",[session]);
      f.sqlite.run(`INSERT INTO session_prompts(project_id,session_id,generation,prompt_id,turn_key,ord,origin,created_at)
        VALUES('proj_1',?,1,?,?,0,'user',1)`,[session,`prompt-${index}`,`prompt-${index}`]);
      f.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,payload_bytes,raw_revision)
        SELECT project_id,?,?,token_id,kind,channel,payload,envelope_hash,created_at,received_at,payload_bytes,raw_revision FROM events WHERE event_id='e-held'`,[event,session]);
      f.sqlite.run(`INSERT INTO transcript_segments(project_id,transcript_id,base_offset,length,blob_key,event_id,created_at,received_at,token_id)
        SELECT project_id,?,base_offset,length,blob_key,?,created_at,received_at,token_id FROM transcript_segments WHERE transcript_id='tx_55555555555555555555555555555555'`,[transcript,event]);
    }
    publishTranscript(f.sqlite,'tx_55555555555555555555555555555555',Buffer.byteLength('retained source bytes'));
    f.sqlite.run("UPDATE session_documents SET last_record_at=1 WHERE session_id='s-held'");
    for(let pass=0;pass<8;pass++) await archiveRawSources(f.serverEnv,NOW,30);
    expect(f.sqlite.query("SELECT disposition FROM raw_archive_refs WHERE transcript_id='tx_55555555555555555555555555555555'").get()).toEqual({disposition:'archived'});
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM transcript_segments").get()).toEqual({n:21});
    f.sqlite.run("UPDATE session_documents SET state='live',last_record_at=1 WHERE session_id LIKE 's-copy-%'");
    for(let pass=0;pass<30;pass++) await archiveRawSources(f.serverEnv,NOW,30);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM transcript_segments").get()).toEqual({n:0});
    expect((await pageSegments(f.db,{projectId:'proj_1'},'tx_55555555555555555555555555555555')).rows.length).toBe(1);
  } finally {f.sqlite.close();}
});
