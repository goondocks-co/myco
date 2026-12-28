import {expect,it} from 'bun:test';
import { Database } from 'bun:sqlite';
import { budgetFixture,PROFILE } from './helpers/budget-fixture.js';
import { completeBudgetMigration, budgetActivation } from '@myco-server-worker/db/meta/budget-activation.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';

import { refreshEstimates, estimateForClaim } from '@myco-server-worker/core/budget-estimates.js';
import { schemaSqlite } from './helpers/schema-template.js';
import { migrateOnly } from '@myco-server-worker/platform/bun/server-main.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { counting, dying, failingAt, representativePoints, storingCall } from './helpers/store-faults.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

it('answers a failed completion call with a stored reason and activates on retry, when the activation write fails or loses its acknowledgement',async()=>{
  const counted=await budgetFixture(false);
  let storing=0;
  try {
    storing=await storingCall(counted.db,async store=>{
      expect(await completeBudgetMigration(store,100)).toEqual({active:true,reason:null});
    },()=>counted.sqlite.query('SELECT key,value FROM schema_meta ORDER BY key').all());
  }finally{counted.sqlite.close();}
  expect(storing).toBeGreaterThan(0);
  for(const [fault,when] of [['transient','before'],['ended','after']] as const) {
    const at=storing;
    const label=`${fault} ${when} call ${at}`;
    const f=await budgetFixture(false);
    try {
      const store=fault==='transient'?failingAt(f.db,at,when).store:dying(f.db,at,when).store;
      const answer=await completeBudgetMigration(store,100).then(result=>result,()=>null);
      const stored=await budgetActivation(f.db);
      // A failed call never reports an activation, and an answer of inactive names the refusal the store holds.
      if(fault==='transient')expect(answer,label).toMatchObject({reason:expect.any(String)});
      expect(answer?.active,label).not.toBe(true);
      if(answer?.active===false)expect(stored,label).toEqual({active:false,reason:answer.reason});
      // Whatever it left, the store holds a governor that is published and enforced, or one that holds automatic work.
      if(stored.active===true) {
        await f.setting(1);f.history(`spent-${at}`,1);
        expect(await f.claim(f.queue('over-budget')),label).toBeNull();
        expect(await completeBudgetMigration(f.db,200),label).toEqual({active:true,reason:null});
      }else {
        expect(f.sqlite.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get(),label).toBeNull();
        const held=f.queue('held');
        expect(await f.claim(held),label).toBeNull();
        expect(await completeBudgetMigration(f.db,200),label).toEqual({active:true,reason:null});
        expect(await f.claim(held),label).not.toBeNull();
      }
      expect(await budgetActivation(f.db),label).toEqual({active:true,reason:null});
    }finally{f.sqlite.close();}
  }
  const active=await budgetFixture();
  try {
    active.sqlite.exec('DROP INDEX idx_attempts_claimed');
    await expect(completeBudgetMigration(active.db,200)).rejects.toThrow('Active budget indexes');
  }finally{active.sqlite.close();}
},120_000);

it('native migration completion records an inactive budget and returns when index preparation fails',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'budget-native-refusal-'));
  const file=path.join(root,'server.sqlite');
  try {
    const current=schemaSqlite();
    try {fs.writeFileSync(file,current.serialize());}finally{current.close();}
    const source=new Database(file);
    source.exec('CREATE TABLE idx_attempts_claimed(id INTEGER)');
    source.close();
    expect(migrateOnly(file)).toBe(0);
    const restored=new Database(file);
    try {expect(await budgetActivation(sqliteRelationalStore(restored))).toMatchObject({active:false,reason:expect.stringContaining('idx_attempts_claimed')});}
    finally{restored.close();}
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('keeps profiled claims from an inactive interval when activation is retried later',async()=>{
  const f=await budgetFixture(false);
  try {
    // A completion whose call fails before it activates leaves the budget refused, and automatic work held.
    let refused=false;
    for(let at=1;!refused;at++) {
      if(at>50)throw new Error('no failed call left the budget refused');
      refused=(await completeBudgetMigration(failingAt(f.db,at,'before').store,f.now)).active===false;
    }
    expect(await budgetActivation(f.db)).toMatchObject({active:false});
    expect(await f.claim(f.queue('automatic-during-refusal'),f.now+1)).toBeNull();
    expect(await f.claim(f.queue('during-refusal','manual'),f.now+1)).not.toBeNull();
    const row=f.sqlite.query<{attemptId:string},[]>("SELECT dispatched_by AS attemptId FROM agent_runs WHERE id='during-refusal'").get()!;
    expect(await endLeasedRun(f.serverEnv,{principal:f.principal,now:f.now+2},{projectId:'proj_1',runId:'during-refusal',attemptId:row.attemptId,status:'failed',error:'fixture ending',usage:{costUsd:0.2,inputTokens:1,outputTokens:1}})).toMatchObject({ended:true});
    expect(await completeBudgetMigration(f.db,f.now+1000)).toEqual({active:true,reason:null});
    while((await refreshEstimates(f.db,f.now+1001)).more){}
    expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate).toBeCloseTo(0.2);
    expect(f.sqlite.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get()).toEqual({value:String(f.now)});
    f.sqlite.exec("DELETE FROM schema_meta WHERE key='budget_activation_started_at'");
    // A retry that fails anywhere after activation answers unknown and keeps the published start.
    const counter=counting(f.db);
    await completeBudgetMigration(counter.store,f.now+2000);
    for(const at of representativePoints(counter.calls())) {
      expect(await completeBudgetMigration(failingAt(f.db,at,'before').store,f.now+2000),`call ${at}`).toMatchObject({active:null});
      expect(f.sqlite.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get(),`call ${at}`).toEqual({value:String(f.now)});
    }
    expect(await completeBudgetMigration(f.db,f.now+3000)).toEqual({active:true,reason:null});
    expect(f.sqlite.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get()).toEqual({value:String(f.now)});
  }finally{f.sqlite.close();}
});

it('keeps an active budget enforced after a transient failure at the first, a middle or the last call of a completion',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('spent',1);
    const before=f.sqlite.query('SELECT key,value FROM schema_meta ORDER BY key').all();
    const counter=counting(f.db);
    expect(await completeBudgetMigration(counter.store,f.now+1)).toEqual({active:true,reason:null});
    expect(counter.calls()).toBeGreaterThan(0);
    for(const when of ['before','after'] as const)for(const at of representativePoints(counter.calls())) {
      const failing=failingAt(f.db,at,when,()=>new Error('fixture transient read'));
      expect(await completeBudgetMigration(failing.store,f.now+1),`${when} call ${at}`).toMatchObject({active:null,reason:expect.stringContaining('transient')});
      expect(f.sqlite.query('SELECT key,value FROM schema_meta ORDER BY key').all(),`${when} call ${at}`).toEqual(before);
      expect(await budgetActivation(f.db),`${when} call ${at}`).toEqual({active:true,reason:null});
    }
    expect(await f.claim(f.queue('over-budget'))).toBeNull();
  }finally{f.sqlite.close();}
});

it('retains a monotonic settlement cursor across attempt retention and tied claim times',async()=>{
  const f=await budgetFixture();
  try {
    f.history('first',0.1);
    await refreshEstimates(f.db,f.now);
    const cursor=f.sqlite.query<{value:string},[]>("SELECT value FROM schema_meta WHERE key='budget.estimate_watermark'").get()!.value;
    f.sqlite.exec("DELETE FROM agent_run_attempts WHERE attempt_id='first'");
    f.history('second',0.3);
    const second=f.sqlite.query<Record<string,unknown>,[]>("SELECT * FROM agent_run_attempts WHERE attempt_id='second'").get()!;
    expect(Number(second.settled_seq)).toBeGreaterThan(Number(cursor));
    expect(await refreshEstimates(f.db,f.now+3_600_000)).toMatchObject({more:false});
    expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate).toBeCloseTo(0.2);
    expect(()=>f.sqlite.exec("UPDATE agent_run_attempts SET settled_seq=999 WHERE attempt_id='second'")).toThrow('settlement order');
    expect(f.sqlite.query("SELECT settled_seq FROM agent_run_attempts WHERE attempt_id='second'").get()).toEqual({settled_seq:second.settled_seq});
  }finally{f.sqlite.close();}
});
