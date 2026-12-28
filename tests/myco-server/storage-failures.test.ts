import { OBJECT_PUT_IN_FLIGHT_MS } from '@myco-server-worker/constants.js';
import { expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { drainObjectReleases, DRAIN_PAGE } from '@myco-server-worker/core/object-release.js';
import { consumeUpload, reconcileObjectIntents } from '@myco-server-worker/db/storage/object-lifecycle.js';
import { issueMemberToken } from './helpers/member-token.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { blobPost, count, journaled, registeredObject, sqliteEnv } from './helpers/fixtures.js';

it('B10: reconciliation revisits an uncertain PUT after authority and journal drains, preserving a later registered generation', async () => {
  const revival = sqliteEnv();
  try {
    const bytes=utf8('reservation renewal');
    const real=revival.bucket.put.bind(revival.bucket);
    const token=await issueMemberToken(revival.db,{memberId:'mem_machine_1',machineId:'machine_1'},Date.now());
    revival.bucket.put=async (...args)=>{
      const object=await real(...args);
      revival.sqlite.run('UPDATE blob_reservations SET expires_at=0');
      revival.sqlite.run('UPDATE object_settlement_intents SET expires_at=?',[Date.now()-OBJECT_PUT_IN_FLIGHT_MS-1]);
      await reconcileObjectIntents(revival.db,Date.now(),DRAIN_PAGE);
      revival.sqlite.run('UPDATE blob_reservations SET expires_at=?',[Date.now()+60_000]);
      await drainObjectReleases(revival.serverEnv,Date.now());
      return object;
    };
    const answer=await worker.fetch(blobPost(token.token,await sha256HexOf(bytes),bytes),revival.env);
    expect(await answer.json()).toMatchObject({stored:true});
    expect(revival.bucket.objects.size).toBe(1);
    expect(journaled(revival.sqlite)).toEqual([]);
  } finally { revival.sqlite.close(); }
  for (const kind of ['upload','consumed authority'] as const) {
    const e = sqliteEnv();
    try {
      const body=utf8('late bytes');
      const real=e.bucket.put.bind(e.bucket);
      let land: (()=>Promise<unknown>) | undefined;
      let physical='';
      e.bucket.put=async(key,value,options)=>{
        physical=key;
        const bytes=await new Response(value).arrayBuffer();
        land=()=>real(key,new Response(bytes).body,options);
        throw new Error('PUT answer lost');
      };
      const token=await issueMemberToken(e.db,{memberId:'mem_machine_1',machineId:'machine_1'},Date.now());
      const key=await sha256HexOf(body);
      if (kind==='upload') await worker.fetch(blobPost(token.token,key,body),e.env);
      else {
        const reservation=crypto.randomUUID();
        e.sqlite.query(`INSERT INTO blob_reservations(reservation_id,project_id,key,token_id,size,expires_at)
          VALUES(?,'proj_1',?,?,?,?)`).run(reservation,key,token.tokenId,body.byteLength,Date.now()+60_000);
        await expect(e.bucket.put(blobObjectKey('proj_1',key,reservation),new Response(body).body,{sha256:key})).rejects.toThrow('PUT answer lost');
        await consumeUpload(e.db,reservation,Date.now());
      }
      const now=Date.now()+1;
      const expiry=(e.sqlite.query('SELECT expires_at FROM object_settlement_intents WHERE physical=?').get(physical) as {expires_at:number}).expires_at;
      await drainObjectReleases(e.serverEnv,now);
      expect(journaled(e.sqlite)).toEqual([]);
      expect(count(e.sqlite,'object_settlement_intents')).toBe(1);
      await land!();
      expect(e.bucket.objects.has(physical)).toBe(true);
      e.bucket.put=real;
      const retry=await worker.fetch(blobPost(token.token,key,body),e.env);
      expect(await retry.json()).toMatchObject({stored:true,duplicate:false});
      for(let pass=1;pass<=20;pass++) await drainObjectReleases(e.serverEnv,now+pass,()=>now+pass);
      expect(e.bucket.objects.has(physical)).toBe(true);
      expect(e.bucket.deletes.filter(key=>key===physical)).toHaveLength(1);
      const terminal=expiry+OBJECT_PUT_IN_FLIGHT_MS+1;
      for(let pass=0;pass<40;pass++) await drainObjectReleases(e.serverEnv,terminal+pass,()=>terminal+pass);
      expect(count(e.sqlite,'object_settlement_intents')).toBe(0);
      expect(e.bucket.deletes.filter(key=>key===physical)).toHaveLength(2);
      expect(e.bucket.objects.has(physical)).toBe(false);
      expect(e.bucket.objects.size).toBe(1);
      expect(count(e.sqlite,'blobs')).toBe(1);
      const owned=registeredObject(e.sqlite,'proj_1',key)!;
      expect(e.bucket.objects.has(owned)).toBe(true);
      e.sqlite.run(`INSERT INTO object_settlement_intents(physical,kind,project_id,key,generation,expires_at)
        SELECT ?,'upload',project_id,key,generation,? FROM blobs WHERE project_id='proj_1' AND key=?`,[owned,terminal+60_000,key]);
      await drainObjectReleases(e.serverEnv,terminal+41,()=>terminal+41);
      expect(count(e.sqlite,'object_settlement_intents')).toBe(0);
      expect(e.bucket.objects.has(owned)).toBe(true);
    } finally { e.sqlite.close(); }
  }
});
