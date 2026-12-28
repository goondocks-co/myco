import { commit } from '@myco-server-worker/db/index.js';
import { archivedEventMetadata } from './helpers/archived-event.js';
import { releaseNow } from './helpers/release-now.js';
import { describe,expect,it } from 'bun:test';
import { storageCleanup, storageCleanupPending } from '@myco-server-worker/core/storage-cleanup.js';
import { cleanupCandidate } from '@myco-server-worker/core/storage-cleanup.js';
import { eventContent,eventArchiveStatements,prepareArchive } from '@myco-server-worker/core/event-content.js';
import { RawResourceReader } from '@myco-server-worker/core/raw-resources.js';

import { ingestEvent } from './helpers/capture.js';
import { issueMemberToken } from './helpers/member-token.js';
import { sqliteEnv,envelope,uuid } from './helpers/fixtures.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';

const now=Date.now();
type Rig=ReturnType<typeof sqliteEnv>;
const tokens=new WeakMap<Rig,string>();
async function tokenId(rig:Rig):Promise<string>{
  const old=tokens.get(rig);if(old)return old;
  const issued=await issueMemberToken(rig.db,{memberId:'mem_machine_1',machineId:'machine_1'},now);
  tokens.set(rig,issued.tokenId);return issued.tokenId;
}
async function oldEvent(rig:Rig,id=uuid(101),text='λ'.repeat(4000),origin='import'):Promise<string> {
  const body=envelope({eventId:id,kind:'response',channel:origin,payload:{responseId:id,text}});
  const result=await ingestEvent(rig.db,{projectId:'proj_1',machineId:'machine_1',tokenId:await tokenId(rig),bodyBytes:0,now,writeOrigin:'server'},body);
  expect(result.persisted).toBe(true);
  return JSON.stringify(body.payload);
}
async function drain(rig:Rig,env:Pick<ServerEnv,'db'|'blobs'>=rig.serverEnv):Promise<void> {
  for(let pass=0;pass<100 && await storageCleanupPending(rig.db);pass++) await storageCleanup(env,now);
  expect(await storageCleanupPending(rig.db)).toBe(false);
}

describe('archive-before-clear storage cleanup',()=>{
  it('keeps exact UTF-8 spelling, projections, privacy and a behind-cursor import without transcript reconstruction',async()=>{
    const rig=sqliteEnv();
    try {
      const text=await oldEvent(rig);
      await drain(rig);
      const row=rig.sqlite.query('SELECT payload,payload_format FROM events WHERE event_id=?').get(uuid(101));
      expect(row).toEqual({payload:archivedEventMetadata(JSON.parse(text)),payload_format:'archived'});
      expect(await eventContent(rig.serverEnv,'proj_1',uuid(101))).toBe(text);
      expect(await new RawResourceReader(rig.serverEnv,{projectId:'proj_1'},{kind:'member',memberId:'mem_machine_1'}).event(uuid(101))).toBe(text);
      for(const memberId of ['mem_machine_2','mem_machine_3','mem_machine_4']) expect(await new RawResourceReader(rig.serverEnv,{projectId:'proj_1'},{kind:'member',memberId}).event(uuid(101))).toBeNull();
      for(const kind of ['run','grant'] as const) expect(await new RawResourceReader(rig.serverEnv,{projectId:'proj_1'},{kind,id:'run'}).event(uuid(101))).toBeNull();
      const late=await oldEvent(rig,uuid(1),'behind cursor');
      expect(await storageCleanupPending(rig.db)).toBe(true);
      await drain(rig);
      expect(await eventContent(rig.serverEnv,'proj_1',uuid(1))).toBe(late);
    }finally{rig.sqlite.close();}
  });

  it('requires durable publication even when unflushed objects are immediately readable',async()=>{
    const rig=sqliteEnv();
    try {
      const original=await oldEvent(rig);
      const env={...rig.serverEnv,blobs:{...rig.bucket,put:async(...args:Parameters<typeof rig.bucket.put>)=>({size:(await rig.bucket.put(...args)).size})}};
      await expect(storageCleanup(env,now)).rejects.toThrow('content_durability_unavailable');
      rig.bucket.objects.clear();
      expect(rig.sqlite.query('SELECT payload,payload_format FROM events').get()).toEqual({payload:original,payload_format:'inline'});
      expect(rig.sqlite.query('SELECT COUNT(*) AS n FROM archive_bundles').get()).toEqual({n:0});
    }finally{rig.sqlite.close();}
  });

  it('holds the original through PUT, body read-back and receipt faults, then retries once',async()=>{
    for(const fault of ['put','body','receipt'] as const){
      const rig=sqliteEnv();
      try {
        const original=await oldEvent(rig);
        let puts=0,gets=0;
        const env={...rig.serverEnv,blobs:{...rig.bucket,
          put:async(...args:Parameters<typeof rig.bucket.put>)=>{puts++;if(fault==='put' || (fault==='receipt'&&puts===2)) throw new Error('injected_put');return rig.bucket.put(...args);},
          get:async(...args:Parameters<typeof rig.bucket.get>)=>{gets++;if(fault==='body'&&gets===1)return null;return rig.bucket.get(...args);},
        }};
        await expect(storageCleanup(env,now)).rejects.toThrow();
        expect(rig.sqlite.query('SELECT payload,payload_format FROM events').get()).toEqual({payload:original,payload_format:'inline'});
        expect(rig.sqlite.query('SELECT COUNT(*) AS n FROM archive_bundles').get()).toEqual({n:0});
        await drain(rig);
        expect(await eventContent(rig.serverEnv,'proj_1',uuid(101))).toBe(original);
        const converted=rig.sqlite.query('SELECT converted_rows FROM storage_cleanup_state').get();
        await storageCleanup(rig.serverEnv,now);
        expect(rig.sqlite.query('SELECT converted_rows FROM storage_cleanup_state').get()).toEqual(converted);
      }finally{rig.sqlite.close();}
    }
  });

  it('refuses a stale checkpoint and a source mutation after publication atomically',async()=>{
    for(const fault of ['checkpoint','source','tombstone'] as const){
      const rig=sqliteEnv();
      try {
        const original=await oldEvent(rig);
        let puts=0;
        const env={...rig.serverEnv,blobs:{...rig.bucket,put:async(...args:Parameters<typeof rig.bucket.put>)=>{
          const stored=await rig.bucket.put(...args);
          if(++puts===2){
            if(fault==='checkpoint')rig.sqlite.exec('UPDATE storage_cleanup_state SET revision=revision+1');
            if(fault==='source')rig.sqlite.query('UPDATE events SET payload=? WHERE event_id=?').run('{"changed":true}',uuid(101));
            if(fault==='tombstone')rig.sqlite.query('INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES(?,?,?,?)').run('proj_1','sess_1',now,'mem_machine_1');
          }
          return stored;
        }}};
        await expect(storageCleanup(env,now)).rejects.toThrow();
        expect(rig.sqlite.query('SELECT COUNT(*) AS n FROM archive_bundles').get()).toEqual({n:0});
        expect(rig.sqlite.query('SELECT payload,payload_format FROM events').get()).toEqual({payload:fault==='source'?'{"changed":true}':original,payload_format:'inline'});
      }finally{rig.sqlite.close();}
    }
  });

  it('keeps a released archive generation inadmissible even after successful read-back',async()=>{
    for(const released of ['body','receipt'] as const){
      const rig=sqliteEnv();
      try{
        await oldEvent(rig);
        const row=await cleanupCandidate(rig.db,{project_id:'proj_1',resource_kind:'event',resource_id:uuid(101)});
        const archive=await prepareArchive(rig.serverEnv,'event',row!,now);
        rig.sqlite.query('DELETE FROM registered_content_proofs WHERE key=?').run(archive[released].key);
        await releaseNow(rig.db,[{projectId:'proj_1',key:archive[released].key}],now);
        await expect(commit(rig.db, ...eventArchiveStatements(rig.db,row!,archive))).rejects.toThrow();
        expect(rig.sqlite.query('SELECT payload_format FROM events').get()).toEqual({payload_format:'inline'});
      }finally{rig.sqlite.close();}
    }
  });

  it('refuses a tombstone that arrives after body and receipt publication',async()=>{
    const rig=sqliteEnv();
    try{
      const original=await oldEvent(rig);
      const row=await cleanupCandidate(rig.db,{project_id:'proj_1',resource_kind:'event',resource_id:uuid(101)});
      const archive=await prepareArchive(rig.serverEnv,'event',row!,now);
      rig.sqlite.query('INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES(?,?,?,?)')
        .run('proj_1','sess_1',now,'mem_machine_1');
      await expect(commit(rig.db, ...eventArchiveStatements(rig.db,row!,archive))).rejects.toThrow();
      expect(rig.sqlite.query('SELECT payload,payload_format FROM events').get()).toEqual({payload:original,payload_format:'inline'});
      expect(rig.sqlite.query('SELECT COUNT(*) AS n FROM archive_bundles').get()).toEqual({n:0});
    }finally{rig.sqlite.close();}
  });

  it('rejects same-size corrupted body and receipt read-backs before clear',async()=>{
    for(const fault of ['body','receipt'] as const){
      const rig=sqliteEnv();
      try{
        const original=await oldEvent(rig);
        let gets=0;
        const env={...rig.serverEnv,blobs:{...rig.bucket,get:async(...args:Parameters<typeof rig.bucket.get>)=>{
          const result=await rig.bucket.get(...args);
          const corrupt=++gets===(fault==='body'?1:2);
          if(!result||!corrupt)return result;
          return {...result,body:new ReadableStream({start(controller){controller.enqueue(new Uint8Array(result.size).fill(32));controller.close();}})};
        }}};
        await expect(storageCleanup(env,now)).rejects.toThrow('content_archive_digest_mismatch');
        expect(rig.sqlite.query('SELECT payload,payload_format FROM events').get()).toEqual({payload:original,payload_format:'inline'});
        expect(rig.sqlite.query('SELECT COUNT(*) AS n FROM archive_bundles').get()).toEqual({n:0});
      }finally{rig.sqlite.close();}
    }
  });
});
