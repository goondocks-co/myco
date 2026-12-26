import {expect,it} from 'bun:test';
import { Database } from 'bun:sqlite';
import { budgetFixture,PROFILE } from './helpers/budget-fixture.js';
import { completeBudgetMigration,budgetActivation,budgetCompletionMessage,BUDGET_INDEX_ROW_LIMIT } from '@myco-server-worker/db/meta/budget-activation.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';

import { refreshEstimates,estimateForClaim,estimateRefreshDue } from '@myco-server-worker/core/budget-estimates.js';
import { ESTIMATE_PUBLISH_PAGE } from '@myco-server-worker/core/budget-estimates.js';
import { schemaSqlite } from './helpers/schema-template.js';
import { engineAssertions,runTick } from '@myco-server-worker/core/tick.js';
import { rows } from '@myco-server-worker/db/index.js';
import worker from '@myco-server-worker/index.js';
import { asOwner,OWNER_ENV } from './helpers/owner.js';
import { migrateOnly } from '@myco-server-worker/platform/bun/server-main.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { changingAt, counting, dying, failingAt, representativePoints, storingCall } from './helpers/store-faults.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

it('initializes live origins on schema103 and publishes activation after verified indexes',async()=>{
  const db=new Database(':memory:');
  try {
    for(const step of SCHEMA_STEPS.filter(step=>step.version<=102))for(const sql of step.statements)db.exec(sql);
    db.exec("INSERT INTO projects(project_id,name,created_at) VALUES('legacy','Legacy',0)");
    db.exec("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('legacy','Legacy','built-in',1,0)");
    for(const [id,actor] of [['clock','clock'],['backfill','backfill'],['deployment','deployment'],['manual','mem_owner'],['missing',null]]) {
      db.query("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,dispatch_spec) VALUES('legacy',?,'legacy','title-summary','queued',0,?)").run(id!,JSON.stringify({actor}));
    }
    for(const sql of SCHEMA_STEPS.find(step=>step.version===103)!.statements)db.exec(sql);
    const store=sqliteRelationalStore(db);
    expect(await budgetActivation(store)).toMatchObject({active:false});
    expect(db.query('SELECT id,origin FROM agent_runs ORDER BY id').all()).toEqual([
      {id:'backfill',origin:'automatic'},{id:'clock',origin:'automatic'},{id:'deployment',origin:'automatic'},{id:'manual',origin:'manual'},{id:'missing',origin:'manual'},
    ]);
    expect(await completeBudgetMigration(store,100)).toEqual({active:true,reason:null});
    expect(await completeBudgetMigration(store,200)).toEqual({active:true,reason:null});
    expect(db.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get()).toEqual({value:'100'});
    db.exec("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,dispatch_spec) VALUES('legacy','old-writer','legacy','title-summary','queued',0,'{\"actor\":\"clock\"}')");
    expect(db.query("SELECT origin FROM agent_runs WHERE id='old-writer'").get()).toEqual({origin:'automatic'});
  }finally{db.close();}
});

const OVER_LIMIT:Record<'agent_runs'|'agent_run_attempts',string>={
  agent_runs:`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=?1)
    INSERT INTO agent_runs(project_id,id,agent_id,task,status,completed_at,origin) SELECT 'proj_1','bulk-'||i,'myco-agent','title-summary','completed',1,'automatic' FROM n`,
  agent_run_attempts:`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=?1)
    INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at) SELECT 'proj_1','bulk','bulk-'||i,?2,1 FROM n`,
};
for(const table of ['agent_runs','agent_run_attempts'] as const)it(`keeps preflight refusal visible for ${table} past the index row limit`,async()=>{
  const f=await budgetFixture(false);
  try {
    f.history('bulk',0.1);
    f.sqlite.run(OVER_LIMIT[table],table==='agent_runs'?[BUDGET_INDEX_ROW_LIMIT]:[BUDGET_INDEX_ROW_LIMIT,f.workerTokenId]);
    const rows=String(f.sqlite.query<{n:number},[]>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
    expect(await completeBudgetMigration(f.db,100)).toMatchObject({active:false,reason:expect.stringContaining(table)});
    expect(await budgetActivation(f.db)).toMatchObject({active:false,reason:expect.stringContaining(rows)});
    const status=await worker.fetch(await asOwner(f.db,'/api/status'),{...f.env,...OWNER_ENV});
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({budget:{active:false,reason:expect.stringContaining(table)}});
    expect(f.sqlite.query("SELECT name FROM sqlite_master WHERE name IN ('idx_attempts_claimed','idx_agent_runs_queue_head')").all()).toEqual([]);
    expect(f.sqlite.query("SELECT value FROM schema_meta WHERE key='budget_enabled_at'").get()).toBeNull();
    expect(await f.claim(f.queue('legacy-claim'))).toBeNull();
  }finally{f.sqlite.close();}
},30_000);

it('refreshes each stage profile from its own sample and lifts preparation due',async()=>{
  const f=await budgetFixture();
  try {
    f.history('title',0.30,'automatic',f.now,0.10);
    f.history('map',2,'automatic',f.now,1,'canopy-map');
    expect(await estimateRefreshDue(f.db,f.now)).toBe(true);
    expect(await engineAssertions(f.serverEnv,f.now)).toContainEqual({name:'estimate:due',maxDepth:'sleep'});
    expect(await refreshEstimates(f.db,f.now)).toMatchObject({more:false});
    expect(await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).toMatchObject({estimate:0.30});
    expect(await estimateForClaim(f.db,'proj_1','canopy-map','codex',PROFILE)).toMatchObject({estimate:2});
    expect(await estimateRefreshDue(f.db,f.now)).toBe(false);
    expect(await engineAssertions(f.serverEnv,f.now)).not.toContainEqual({name:'estimate:due',maxDepth:'sleep'});
    expect(await estimateRefreshDue(f.db,f.now+3_600_000)).toBe(true);
  }finally{f.sqlite.close();}
});

it('wakes from deep sleep for an empty estimator refresh and then lifts its preparation assertion',async()=>{
  const f=await budgetFixture();
  try {
    const projects=f.sqlite.query('SELECT project_id FROM projects ORDER BY project_id').all();
    await refreshEstimates(f.db,f.now);
    expect((await runTick(f.serverEnv,f.now)).state).toBe('deep_sleep');
    f.sqlite.run("DELETE FROM schema_meta WHERE key IN ('budget.estimates_refreshed_at','budget.estimate_progress','budget.estimate_watermark')");
    const wake=await runTick(f.serverEnv,f.now+1);
    expect(wake).toMatchObject({state:'sleep',heldBy:'estimate:due'});
    expect(wake.jobs).toContainEqual(expect.objectContaining({name:'estimate-refresh',failed:null,more:false}));
    expect(await estimateRefreshDue(f.db,f.now+1)).toBe(false);
    expect((await runTick(f.serverEnv,f.now+2)).state).toBe('deep_sleep');
    expect(f.sqlite.query('SELECT project_id FROM projects ORDER BY project_id').all()).toEqual(projects);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_state WHERE key LIKE 'server.budget.estimate.%'").get()).toEqual({n:0});
  }finally{f.sqlite.close();}
});

it('publishes estimator groups in bounded CAS-owned pages under overlapping wakes',async()=>{
  const f=await budgetFixture();
  try {
    const groups=ESTIMATE_PUBLISH_PAGE*2+1;
    for(let i=0;i<groups;i++)f.history(`profile-${i}`,i+0.25,'automatic',f.now,0.10,'title-summary',false,'proj_1',{...PROFILE,model:`fixture-${i}`});
    const first=await Promise.all([refreshEstimates(f.db,f.now),refreshEstimates(f.db,f.now)]);
    expect(first.every(result=>result.more)).toBe(true);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_state WHERE key LIKE 'server.budget.estimate.%'").get()).toEqual({n:ESTIMATE_PUBLISH_PAGE});
    expect((f.sqlite.query("SELECT length(value) AS n FROM schema_meta WHERE key='budget.estimate_progress'").get() as {n:number}).n).toBeLessThan(300);
    expect(await estimateRefreshDue(f.db,f.now)).toBe(true);
    await Promise.all([refreshEstimates(f.db,f.now),refreshEstimates(f.db,f.now)]);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_state WHERE key LIKE 'server.budget.estimate.%'").get()).toEqual({n:ESTIMATE_PUBLISH_PAGE*2});
    await Promise.all([refreshEstimates(f.db,f.now),refreshEstimates(f.db,f.now)]);
    expect(await estimateRefreshDue(f.db,f.now)).toBe(false);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_state WHERE key LIKE 'server.budget.estimate.%'").get()).toEqual({n:groups});
    for(let i=0;i<groups;i++)expect(await estimateForClaim(f.db,'proj_1','title-summary','codex',{...PROFILE,model:`fixture-${i}`})).toMatchObject({estimate:i+0.25});
  }finally{f.sqlite.close();}
});

it('keeps empty cycles constant and incrementally folds new points after the activation floor',async()=>{
  const f=await budgetFixture();
  try {
    for(let i=0;i<1000;i++)f.history(`old-${i}`,0.1,'automatic',f.now-30*86_400_000+i,0.1,'title-summary',true);
    for(let i=0;i<1000;i++)f.history(`outside-${i}`,0.1,'automatic',f.now-30*86_400_000+i);
    const cycle=async(now:number)=>{
      let passes=0;do {if(++passes>40)throw new Error('Estimator pass bound exceeded');}while((await refreshEstimates(f.db,now)).more);
      return passes;
    };
    expect(await cycle(f.now)).toBe(1);
    expect(await cycle(f.now+3_600_000)).toBe(1);
    for(let i=0;i<1000;i++)f.history(`profiled-${i}`,0.2,'automatic',f.now+i+1);
    expect(await cycle(f.now+7_200_000)).toBe(Math.ceil(1000/ESTIMATE_PUBLISH_PAGE));
    expect(await cycle(f.now+10_800_000)).toBe(1);
    expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate).toBeCloseTo(0.2);
    // The newest fifty settlements are the sample: sixty at another price replace every older one.
    for(let i=0;i<60;i++)f.history(`newest-${i}`,0.1,'automatic',f.now+10_900_000+i);
    await cycle(f.now+14_400_000);
    expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate).toBeCloseTo(0.1,6);
  }finally{f.sqlite.close();}
},90_000);

it('answers a failed completion call with a stored reason and activates on retry, when its first call, its activation write or its last fails or the process ends there',async()=>{
  const counted=await budgetFixture(false);
  let total=0,storing=0;
  try {
    storing=await storingCall(counted.db,async store=>{
      const counter=counting(store);
      expect(await completeBudgetMigration(counter.store,100)).toEqual({active:true,reason:null});
      total=counter.calls();
    },()=>counted.sqlite.query('SELECT key,value FROM schema_meta ORDER BY key').all());
  }finally{counted.sqlite.close();}
  expect(total).toBeGreaterThan(3);
  expect(storing).toBeGreaterThan(0);
  for(const fault of ['transient','ended'] as const)for(const when of ['before','after'] as const)for(const at of representativePoints(total,storing)) {
    const label=`${fault} ${when} call ${at}`;
    const f=await budgetFixture(false);
    try {
      const before=f.sqlite.query('SELECT key,value FROM schema_meta ORDER BY key').all();
      const store=fault==='transient'?failingAt(f.db,at,when).store:dying(f.db,at,when).store;
      const answer=await completeBudgetMigration(store,100).then(result=>result,()=>null);
      const stored=await budgetActivation(f.db);
      // A failed call never reports an activation, and an answer of inactive names the refusal the store holds.
      if(fault==='transient')expect(answer,label).toMatchObject({reason:expect.any(String)});
      expect(answer?.active,label).not.toBe(true);
      if(answer?.active===false)expect(stored,label).toEqual({active:false,reason:answer.reason});
      // A completion that cannot make its first call has learned nothing and changes nothing.
      if(at===1&&when==='before') {
        expect(answer===null?null:answer.active,label).toBeNull();
        expect(f.sqlite.query('SELECT key,value FROM schema_meta ORDER BY key').all(),label).toEqual(before);
      }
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
    expect(budgetCompletionMessage({active:null,reason:'fixture transient read'})).toBe('Budget governor state not verified: fixture transient read. Automatic work requires an active validated governor; capture and manual work remain available.');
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

it('counts a settlement landing at the first call, the publish or the last call of a cycle once: in that cycle or the next',async()=>{
  const counted=await budgetFixture();
  let total=0,storing=0;
  try {
    counted.history('snapshot-first',0.1);
    storing=await storingCall(counted.db,async store=>{
      const counter=counting(store);
      expect(await refreshEstimates(counter.store,counted.now)).toMatchObject({more:false});
      total=counter.calls();
    },()=>counted.sqlite.query("SELECT key,value FROM agent_state WHERE key LIKE 'server.budget.estimate.%' ORDER BY key").all());
  }finally{counted.sqlite.close();}
  expect(total).toBeGreaterThan(0);
  for(const at of representativePoints(total,storing)) {
    const f=await budgetFixture();
    try {
      f.history('snapshot-first',0.1);
      const landing=changingAt(f.db,at,()=>f.history('snapshot-later',0.3));
      expect(await refreshEstimates(landing.store,f.now),`call ${at}`).toMatchObject({more:false});
      expect(landing.landed(),`call ${at}`).toBe(true);
      expect([0.1,0.2].map(value=>value.toFixed(6)),`call ${at}`).toContain((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate.toFixed(6));
      expect(await refreshEstimates(f.db,f.now+3_600_000)).toMatchObject({more:false});
      expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate,`call ${at}`).toBeCloseTo(0.2);
    }finally{f.sqlite.close();}
  }
});
