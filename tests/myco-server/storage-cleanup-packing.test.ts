import { expect,it } from 'bun:test';
import { storageCleanupPending } from '@myco-server-worker/core/storage-cleanup.js';

import worker from '@myco-server-worker/entry/cloudflare.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV,ownerCookie,seedMemberRoleAccount,MEMBER_SUB,asOwnerPatch } from './helpers/owner.js';

const now=Date.now();

it('declares admin control, refuses other actors and validates the body',async()=>{
  const rig=sqliteEnv();
  try{
    seedMemberRoleAccount(rig.sqlite);
    const env={...rig.env,...OWNER_ENV};
    const before=rig.sqlite.query('SELECT * FROM storage_cleanup_state').get();
    const read=async(headers:Record<string,string>)=>(await worker.fetch(new Request('https://s/api/storage-cleanup',{headers:{'cf-connecting-ip':'1.2.3.4',...headers}}),env)).status;
    expect(await read({cookie:await ownerCookie(rig.db,now,MEMBER_SUB)})).toBe(403);
    expect(await read({})).toBe(401);
    for(const body of [{paused:'yes'},{paused:true,phase:0},{}])expect((await worker.fetch(await asOwnerPatch(rig.db, '/api/storage-cleanup',body),env)).status).toBe(400);
    expect(rig.sqlite.query('SELECT * FROM storage_cleanup_state').get()).toEqual(before);
    expect((await worker.fetch(await asOwnerPatch(rig.db, '/api/storage-cleanup',{paused:true}),env)).status).toBe(200);
    expect(await storageCleanupPending(rig.db)).toBe(false);
    expect((await worker.fetch(await asOwnerPatch(rig.db, '/api/storage-cleanup',{paused:false}),env)).status).toBe(200);
  }finally{rig.sqlite.close();}
});
