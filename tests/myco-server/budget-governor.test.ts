import { claimedEntry, selectionFor } from './helpers/agents-list.js';
import { readAttemptSpendOracle as readSpendRows } from './helpers/attempt-spend-oracle.js';
import { queuedWaits, queueHeads, recordQueueHolder } from '@myco-server-worker/db/runs/queue.js';
import { expect,it } from 'bun:test';
import { budgetFixture,PROFILE } from './helpers/budget-fixture.js';
import { budgetHeld, automaticFits } from '@myco-server-worker/db/runs/budget-policy.js';
import { settleLapsedLease } from '@myco-server-worker/db/runs/leases.js';
import { claimQueuedRun } from '@myco-server-worker/core/worker-claim.js';
import { readBudgetStatus } from '@myco-server-worker/db/runs/budget.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { claimNextRun } from '@myco-server-worker/core/harness.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { refreshEstimates,estimateForClaim,estimateKey } from '@myco-server-worker/core/budget-estimates.js';
import { budgetNeeded, budgetStatusLine, budgetSummaryLine } from '@goondocks/myco-shared/budget-status';
import { claimSettings } from '@myco-server-worker/core/worker-selection.js';
import { capabilitiesRequiredBy, WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { capture, GOTCHAS, ready, NOW as CAPTURE_NOW } from './helpers/learning-stages.js';
import { runStaleSweep,QUEUE_MAX_AGE_MS } from '@myco-server-worker/core/jobs-run.js';
import { engineAssertions } from '@myco-server-worker/core/tick.js';
import { BUDGET_WINDOW_MS,BUDGET_WORKER_TASKS } from '@myco-server-worker/core/budget-policy.js';
import { queuedAdmissible } from '@myco-server-worker/db/runs/pull-policy.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';
import { NO_LIMITS } from '@myco-server-worker/db/runs/claim.js';
import { measuredStore } from './helpers/read-budget.js';

it('holds automatic work through activation refusal and resumes under the preserved budget after operator migration', async () => {
  const f = await budgetFixture(false);
  try {
    await f.setting(1);
    f.sqlite.exec('CREATE TABLE idx_attempts_claimed(id INTEGER)');
    expect(await completeBudgetMigration(f.db, f.now)).toMatchObject({ active: false });
    expect(await automaticFits(f.db, 1_000_000, f.now)).toBe(false);
    const automatic = f.queue('activation-held');
    expect(await budgetHeld(f.db, automatic.projectId, automatic.id, 0.1, f.now)).toBe(true);
    expect(await f.claim(automatic)).toBeNull();
    expect(await pollBudget(f, f.now)).toMatchObject({ claimed: false });
    expect((await queuedWaits(f.db, { projectId: 'proj_1' }, ['activation-held'])).get('activation-held')?.reason).toBe('budget');
    expect(await f.claim(f.queue('activation-manual', 'manual'))).not.toBeNull();
    f.sqlite.exec('DROP TABLE idx_attempts_claimed');
    expect(await completeBudgetMigration(f.db, f.now + 1)).toEqual({ active: true, reason: null });
    expect((await readBudgetStatus(f.db, f.now + 1)).dailyUsd).toBe(1);
    expect(await automaticFits(f.db, 1_000_000, f.now + 1)).toBe(false);
    const runner = await runnerCredential(f.db, 'automatic-runner', f.now);
    expect(await f.claim(automatic, f.now + 1, runner.principal)).not.toBeNull();
  } finally { f.sqlite.close(); }
});

it('starts automatic queue expiry at successful activation while manual expiry remains bounded', async () => {
  const f = await budgetFixture(false);
  try {
    const candidate = f.queue('activation-wait');
    for (let index = 0; index < 1_001; index++) f.queue(`a-prefix-${index}`);
    await pollBudget(f, f.now);
    f.queue('manual-wait', 'manual');
    const later = f.now + 3 * BUDGET_WINDOW_MS;
    await runStaleSweep(f.serverEnv, later);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE origin='automatic' AND status='failed'").get()).toEqual({ n: 0 });
    expect(f.sqlite.query("SELECT status FROM agent_runs WHERE id='activation-wait'").get()).toEqual({ status: 'queued' });
    expect(f.sqlite.query("SELECT status,error_code FROM agent_runs WHERE id='manual-wait'").get()).toEqual({ status: 'failed', error_code: 'machine_did_not_start' });
    expect(await completeBudgetMigration(f.db, later)).toMatchObject({ active: true });
    await runStaleSweep(f.serverEnv, later + 1);
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE origin='automatic' AND status='failed'").get()).toEqual({ n: 0 });
    expect(f.sqlite.query("SELECT status FROM agent_runs WHERE id='activation-wait'").get()).toEqual({ status: 'queued' });
    expect(await f.claim(candidate, later + 2)).not.toBeNull();
  } finally { f.sqlite.close(); }
});

it('governs across Projects atomically and lets manual work spend past the budget',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);
    f.history('spent',0);
    const a=f.queue('a','automatic','proj_1','canopy-map'),b=f.queue('b','automatic','proj_2','canopy-map');
    const other = await runnerCredential(f.db, 'other-project', f.now);
    const manualRunner = await runnerCredential(f.db, 'manual-runner', f.now);
    const batch=f.db.batch.bind(f.db);
    let prepared=0,release!:()=>void;
    const ready=new Promise<void>(resolve=>{release=resolve;});
    f.db.batch=async statements=>{if(++prepared<=2){if(prepared===2)release();await ready;}return batch(statements);};
    const outcomes=await Promise.all([f.claim(a),f.claim(b,f.now,other.principal)]);
    f.db.batch=batch;
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const rows=await readSpendRows(f.db,f.now);
    expect(rows.reduce((total,row)=>total+row.value,0)).toBeCloseTo(1);
    const manual=f.queue('manual','manual');
    expect(await f.claim(manual,f.now,manualRunner.principal)).not.toBeNull();
    expect((await readSpendRows(f.db,f.now)).filter(row=>row.origin==='manual')).toHaveLength(1);
  } finally {f.sqlite.close();}
});

it('keeps known zero distinct from unknown and replaces estimates with a priced failed report',async()=>{
  const f=await budgetFixture();
  try {
    f.history('zero',0);f.history('unknown',null);
    const candidate=f.queue('priced');
    expect(await f.claim(candidate)).not.toBeNull();
    const {dispatched_by:attemptId}=f.sqlite.query<{dispatched_by:string},[]>("SELECT dispatched_by FROM agent_runs WHERE id='priced'").get()!;
    expect(await endLeasedRun(f.serverEnv,{principal:f.principal,now:f.now+1},{projectId:'proj_1',runId:'priced',attemptId,status:'failed',usage:{costUsd:2,inputTokens:null,outputTokens:null}})).toMatchObject({ended:true});
    const status=await readBudgetStatus(f.db,f.now+1);
    expect(status.automaticUsd).toBeCloseTo(2.1);
    expect(status.unconfirmed?.count).toBe(1);
    expect(budgetStatusLine(status)).toContain('actual spend unknown');
    await f.setting(2);
    expect(await f.claim(f.queue('over'))).toBeNull();
  }finally{f.sqlite.close();}
});

it('shows sequential unpriced attempts from one worker across both origins and a strict window edge',async()=>{
  const f=await budgetFixture();
  try {
    const now=f.now+10_000;
    await f.setting(10);
    for(let i=0;i<20;i++)f.history(`unpriced-${i}`,null,i%5===0?'manual':'automatic',f.now+i,0.3);
    f.history('window-edge',null,'automatic',now-86_400_000,0.3);
    const status=await readBudgetStatus(f.db,now);
    expect(status.unconfirmed?.count).toBe(20);
    expect(status.unconfirmed?.estimatedUsd).toBeCloseTo(6);
    expect(status.unconfirmed?.manual.count).toBe(4);
    expect(status.unconfirmed?.automatic.count).toBe(16);
    expect(status.automaticUsd).toBeCloseTo(4.8);
    expect(status.manualUsd).toBeCloseTo(1.2);
    const candidate=f.queue('next');
    expect(await budgetHeld(f.db,candidate.projectId,candidate.id,4,now)).toBe(false);
    expect(await budgetHeld(f.db,candidate.projectId,candidate.id,4.01,now)).toBe(true);
    expect(budgetStatusLine(status)).toContain('actual spend unknown');
  }finally{f.sqlite.close();}
});

it('samples each immutable stage and model separately and bounds the last-fifty sample',async()=>{
  const f=await budgetFixture();
  try {
    f.sqlite.run("UPDATE schema_meta SET value=? WHERE key='budget_enabled_at'",[String(f.now-1000)]);
    for(let i=0;i<60;i++)f.history(`title-${i}`,i<10?100:0.2,'automatic',f.now-100+i,0.1);
    f.history('map-sample',4,'automatic',f.now,1,'canopy-map');
    f.history('other-model',7,'automatic',f.now,1,'title-summary',false,'proj_1',{...PROFILE,model:'other'});
    while((await refreshEstimates(f.db,f.now)).more){}
    expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate).toBeCloseTo(0.2);
    expect(await estimateForClaim(f.db,'proj_1','canopy-map','codex',PROFILE)).toMatchObject({estimate:4});
    expect(await estimateForClaim(f.db,'proj_1','title-summary','codex',{...PROFILE,model:'other'})).toMatchObject({estimate:7});
    await f.setting(10_000);
    const mapRunner = await runnerCredential(f.db, 'map-runner', f.now);
    const highRunner = await runnerCredential(f.db, 'high-runner', f.now);
    await f.claim(f.queue('live-title'));
    await f.claim(f.queue('live-map','automatic','proj_1','canopy-map'),f.now,mapRunner.principal);
    expect(await claimQueuedRun(f.serverEnv,f.queue('second-title'),{worker:highRunner.principal,leaseExpiresAt:f.now+60_000,harness: 'codex', entry: claimedEntry('codex'),profile:{...PROFILE,effort:'high'},now:f.now})).not.toBeNull();
    const exposure=(await readBudgetStatus(f.db,f.now)).pricedExposure!;
    expect(exposure.usd).toBeCloseTo(12.4);
    expect(exposure).toMatchObject({sampleSize:51,missingSamples:0});
  }finally{f.sqlite.close();}
});

const seedAgentEstimate=(db:Awaited<ReturnType<typeof budgetFixture>>['db'],project:string,key:string,value:string,now:number)=>db.prepare(`INSERT INTO agent_state(project_id,agent_id,key,value,updated_at) VALUES(?,'myco-agent',?,?,?)
  ON CONFLICT(project_id,agent_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).bind(project,key,value,now).run();
const pollBudget=(f:Awaited<ReturnType<typeof budgetFixture>>,now:number)=>claimNextRun(f.serverEnv,{principal:f.principal,harnesses:[offeredHarness('claude-code')],now});

it('ends a never-affordable quoted head with a budget reason and never asserts active for its hold',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);
    const {selected}=await selectionFor(f.serverEnv, 'title-summary', [offeredHarness('claude-code')], { capabilities: WORKER_CAPABILITIES }, f.principal.runnerId);
    if(selected===null)throw new Error('Missing fixture profile');
    await seedAgentEstimate(f.db,'proj_1',estimateKey('title-summary',selected.harness,selected.profile),JSON.stringify({estimate:2}),f.now);
    f.queue('too-big');await pollBudget(f,f.now);
    expect((await engineAssertions(f.serverEnv,f.now)).some(a=>a.name==='queue:pending'&&a.maxDepth==='active')).toBe(false);
    await runStaleSweep(f.serverEnv,f.now+7*QUEUE_MAX_AGE_MS);
    expect(f.sqlite.query("SELECT status,error_code FROM agent_runs WHERE id='too-big'").get()).toEqual({status:'failed',error_code:'budget_too_small'});
    expect((await engineAssertions(f.serverEnv,f.now+7*QUEUE_MAX_AGE_MS)).some(a=>a.name.startsWith('queue:'))).toBe(false);
  }finally{f.sqlite.close();}
});

for(const active of [true,false])it(`records and reports task limit holds with budget activation ${active}`,async()=>{
  const f=await budgetFixture(active);
  try {
    await settingsWriter(f.db).setLeaf('agent.limits.task_concurrent_runs',1,'mem_worker',f.now);
    const origin=active?'automatic':'manual';
    f.queue('first',origin);expect(await pollBudget(f,f.now)).toMatchObject({claimed:true});
    f.queue('second',origin,'proj_1','title-summary',f.now+1);
    expect(await pollBudget(f,f.now+2)).toEqual({claimed:false,reason:'at_limit'});
    expect((await queuedWaits(f.db, { projectId: 'proj_1' }, ['second'])).get('second')?.reason).toBe('task_concurrent_runs');
  }finally{f.sqlite.close();}
});

it('replaces a stale budget mark with its limit and bounds retained fitting budget marks',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('spent',1);f.queue('held');await pollBudget(f,f.now);
    await f.setting(100);
    await settingsWriter(f.db).setLeaf('agent.limits.task_concurrent_runs',1,'mem_worker',f.now);
    f.queue('busy','manual','proj_1','title-summary',f.now-10);
    expect(await pollBudget(f,f.now+1)).toMatchObject({claimed:true,run:{id:'busy'}});
    expect(await pollBudget(f,f.now+2)).toEqual({claimed:false,reason:'at_limit'});
    expect((await queuedWaits(f.db, { projectId: 'proj_1' }, ['held'])).get('held')?.reason).toBe('task_concurrent_runs');
    f.queue('retained-budget');
    await recordQueueHolder(f.db,{projectId:'proj_1'},'retained-budget','budget',{usd:0.1,at:f.now});
    await runStaleSweep(f.serverEnv,f.now+3*QUEUE_MAX_AGE_MS);
    expect(f.sqlite.query("SELECT status,error_code FROM agent_runs WHERE id='held'").get()).toEqual({status:'failed',error_code:'machine_did_not_start'});
    expect(f.sqlite.query("SELECT status,error_code FROM agent_runs WHERE id='retained-budget'").get()).toEqual({status:'failed',error_code:'budget_wait_expired'});
  }finally{f.sqlite.close();}
});

it('inserts no credential when the budget refuses a queued claim before the lease write',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('spent',1);
    const before=f.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get();
    expect(await f.claim(f.queue('refused'))).toBeNull();
    expect(f.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get()).toEqual(before);
    const manual=f.queue('manual-refusal-control','manual');
    await recordQueueHolder(f.db,{projectId:'proj_1'},manual.id,'budget',{usd:2,at:f.now});
    expect(f.sqlite.query("SELECT held_by FROM agent_runs WHERE id='manual-refusal-control'").get()).toEqual({held_by:null});
    expect(await f.claim(manual)).not.toBeNull();
  }finally{f.sqlite.close();}
});

it('issues nothing to a claim whose subject another runner took first, and leaves its run queued',async()=>{
  const f=await budgetFixture();
  try {
    const candidate=f.queue('second');f.queue('first');
    const other=await runnerCredential(f.db,'other-machine',f.now);
    const take=(run:typeof candidate,principal=f.principal)=>claimQueuedRun(f.serverEnv,run,{worker:principal,leaseExpiresAt:f.now+60_000,harness: 'codex', entry: claimedEntry('codex'),profile:PROFILE,now:f.now,
      input:{instruction:'fixture input',inputHash:'h',counts:{},subject:'one-subject'}});
    expect(await take({...candidate,id:'first'},runnerWorker(other.tokenId,'other-machine'))).not.toBeNull();
    const held=()=>['agent_runs','agent_run_attempts','member_credentials','members','runner_contacts','runners'].map(table=>f.sqlite.query(`SELECT * FROM ${table}`).all());
    const before=held();
    expect(await take(candidate)).toBeNull();
    expect(held()).toEqual(before);
  }finally{f.sqlite.close();}
});

it('keeps the budget wait grace until the guarded claim when a sweep interleaves after the window frees',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('spent',1);f.queue('window-wait');
    expect(await pollBudget(f,f.now)).toEqual({claimed:false,reason:'no_work'});
    expect(f.sqlite.query("SELECT held_by FROM agent_runs WHERE id='window-wait'").get()).toEqual({held_by:'budget'});
    const now=f.now+BUDGET_WINDOW_MS+1;
    const prepare=f.db.prepare.bind(f.db),batch=f.db.batch.bind(f.db);
    const sqlByStatement=new WeakMap<object,string>();
    f.db.prepare=sql=>{
      const statement=prepare(sql);
      return {...statement,bind:(...params:unknown[])=>{const bound=statement.bind(...params);sqlByStatement.set(bound,sql);return bound;}};
    };
    let swept=false;
    f.db.batch=async statements=>{
      if(!swept&&statements.some(statement=>/UPDATE agent_runs\s+SET status = 'running'/.test(sqlByStatement.get(statement)??''))) {
        swept=true;await runStaleSweep(f.serverEnv,now);
      }
      return batch(statements);
    };
    const outcome=await pollBudget(f,now);
    expect(swept).toBe(true);
    expect(outcome).toMatchObject({claimed:true,run:{id:'window-wait'}});
    expect(f.sqlite.query("SELECT status,held_by FROM agent_runs WHERE id='window-wait'").get()).toEqual({status:'running',held_by:null});
  }finally{f.sqlite.close();}
});

it('manual claims ignore an unaffordable forecast and changing estimator state',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('forecast',5);
    await refreshEstimates(f.db,f.now);
    const manual=f.queue('manual-expensive','manual');
    const batch=f.db.batch.bind(f.db);
    const prepare=f.db.prepare.bind(f.db);
    let reading=false,estimateRead=false,raced=false;
    f.db.prepare=sql=>{if(sql.includes('FROM agent_state'))reading=true;return prepare(sql);};
    f.db.batch=async statements=>{
      if(estimateRead&&!raced){raced=true;f.sqlite.run("UPDATE agent_state SET value=? WHERE key=?",[JSON.stringify({estimate:10}),estimateKey('title-summary','codex',PROFILE)]);}
      const answers=await batch(statements);
      estimateRead||=reading;
      return answers;
    };
    expect(await f.claim(manual)).not.toBeNull();
    expect(raced).toBe(true);
    expect((await readSpendRows(f.db,f.now)).reduce((sum,row)=>sum+row.value,0)).toBe(10);
  }finally{f.sqlite.close();}
});

it('seeks from the current head on every poll after an older row is requeued',async()=>{
  const f=await budgetFixture();
  try {
    f.queue('later','automatic','proj_1','title-summary',f.now);
    expect((await queueHeads(f.db,[]))[0]?.id).toBe('later');
    f.queue('requeued','automatic','proj_1','title-summary',f.now-1);
    expect((await queueHeads(f.db,[]))[0]?.id).toBe('requeued');
  }finally{f.sqlite.close();}
});

it('counts manual headroom and keeps any held prefix separate from manual heads',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(10);f.history('manual-spend',9,'manual');
    const automatic=f.queue('automatic');
    expect(await budgetHeld(f.db,automatic.projectId,automatic.id,1.50,f.now)).toBe(true);
    expect(await budgetHeld(f.db,automatic.projectId,automatic.id,1,f.now)).toBe(false);
    for(let i=0;i<1001;i++)f.queue(`prefix-${i}`,'automatic','proj_1','title-summary',f.now+i);
    f.queue('manual','manual','proj_1','title-summary',f.now+2000);
    const heads=await queueHeads(f.db,[]);
    expect(heads.map(row=>row.id)).toEqual(['automatic','manual']);
    expect(await f.claim(heads[1]!)).not.toBeNull();
  } finally {f.sqlite.close();}
});

it('keeps lapsed/requeued attempts and reports unconfirmed spend instead of zero',async()=>{
  const f=await budgetFixture();
  try {
    const candidate=f.queue('map','automatic','proj_1','canopy-map');
    expect(await f.claim(candidate)).not.toBeNull();
    const row=f.sqlite.query<{dispatched_by:string},[]>("SELECT dispatched_by FROM agent_runs WHERE id='map'").get()!;
    const lapse=f.now+60_001;
    expect(await settleLapsedLease(f.db,{projectId:'proj_1'},'map',f.principal,row.dispatched_by,lapse)).toBe(true);
    expect((await readSpendRows(f.db,lapse)).map(row=>row.value)).toEqual([1]);
    expect(await f.claim(candidate,lapse)).not.toBeNull();
    const status=await readBudgetStatus(f.db,lapse);
    expect(status.automaticUsd).toBe(2);
    expect(status.unconfirmed).toEqual({count:1,estimatedUsd:1,automatic:{count:1,estimatedUsd:1},manual:{count:0,estimatedUsd:0}});
    expect(status.pricedExposure?.missingSamples).toBe(1);
    const late=await endLeasedRun(f.serverEnv,{principal:f.principal,now:lapse},{projectId:'proj_1',runId:'map',attemptId:row.dispatched_by,status:'failed',usage:{costUsd:10,inputTokens:null,outputTokens:null}});
    expect(late.ended).toBe(false);
  } finally {f.sqlite.close();}
});

it('attributes tied and backwards-time legacy attempts by canonical id',async()=>{
  const f=await budgetFixture();
  try {
    f.history('B',0.01,'automatic',100,0.10,'title-summary',true);
    f.sqlite.run(`INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at) VALUES('proj_1','B','A','fixture',100)`);
    expect((await readSpendRows(f.db,101)).map(row=>[row.attemptId,row.value]).sort()).toEqual([['A',0.10],['B',0.01]]);
    f.sqlite.run("UPDATE agent_run_attempts SET steps_total=1 WHERE attempt_id='B'");
    f.history('backwards',0.01,'automatic',90,0.10,'title-summary',true);
    f.sqlite.run(`INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at) VALUES('proj_1','backwards','earlier','fixture',100)`);
    const window=await readSpendRows(f.db,86_400_000+95);
    expect(window.filter(row=>row.attemptId==='earlier')).toMatchObject([{value:0.10}]);
    expect(window.some(row=>row.attemptId==='backwards')).toBe(false);
    expect(await settingsWriter(f.db).setLeaf('agent.budget.daily_usd',100_000,'mem_worker',f.now)).toMatchObject({applied:true});
    expect(await settingsWriter(f.db).setLeaf('agent.budget.daily_usd',0.50,'mem_worker',f.now)).toMatchObject({applied:false});
  } finally {f.sqlite.close();}
});

for(const backwards of [false,true])it(`admits the ${backwards?'backwards-clock':'tied-time'} legacy attribution boundary through the real budget leaf`,async()=>{
    const f=await budgetFixture();
    try {
      const now=backwards?86_400_095:101;
      f.history('B',0.01,'automatic',backwards?90:100,0.10,'title-summary',true);
      f.sqlite.run("INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at) VALUES('proj_1','B','A','fixture',100)");
      f.history('manual-baseline',1,'manual',100);
      await seedAgentEstimate(f.db,'proj_1',estimateKey('title-summary','codex',PROFILE),JSON.stringify({estimate:0.01}),now);
      const values=await readSpendRows(f.db,now);
      expect(values.filter(row=>row.origin==='automatic').reduce((sum,row)=>sum+row.value,0)).toBeCloseTo(backwards?0.10:0.11);
      const candidate=f.queue('candidate');
      await f.setting(1.10);
      expect(await f.claim(candidate,now)).toBeNull();
      await f.setting(backwards?1.11:1.12);
      expect(await f.claim(candidate,now)).not.toBeNull();
    }finally{f.sqlite.close();}
});

it('excludes live and historical deterministic work, including arbitrary attempt rows',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('worker',0.90);
    const candidate=f.queue('boundary');
    const before=await budgetHeld(f.db,'proj_1','boundary',0.10,f.now);
    for(let i=0;i<1000;i++)f.history(`embedding-${i}`,1,'automatic',f.now,1,'embedding-reconcile');
    f.sqlite.run("UPDATE agent_runs SET status='running' WHERE id='embedding-0'");
    expect(await readSpendRows(f.db,f.now)).toHaveLength(1);
    expect(await budgetHeld(f.db,'proj_1','boundary',0.10,f.now)).toBe(before);
    expect(await f.claim(candidate)).not.toBeNull();
  } finally {f.sqlite.close();}
});

it('claims manual work on the first poll past budget-held automatic rows and releases them when the window frees',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('spent',1);
    for(let i=0;i<25;i++)f.queue(`held-${i}`,'automatic','proj_1','title-summary',f.now+i);
    f.queue('manual','manual','proj_1','title-summary',f.now+100);
    const poll=(now:number)=>claimNextRun(f.serverEnv,{principal:f.principal,harnesses:[offeredHarness('claude-code')],now});
    expect(await poll(f.now+200)).toMatchObject({claimed:true,run:{id:'manual'}});
    expect(f.sqlite.query("SELECT status,held_by FROM agent_runs WHERE id='held-0'").get()).toEqual({status:'queued',held_by:'budget'});
    expect((await readBudgetStatus(f.db,f.now+200)).heldHeads).toEqual([{projectId:'proj_1',runId:'held-0',task:'title-summary',reason:'budget',requiredUsd:0.1,quotedAt:f.now+200}]);
    const released=await poll(f.now+86_400_001);
    expect(released).toMatchObject({claimed:true,run:{id:'held-0'}});
  }finally{f.sqlite.close();}
});

it('keeps a held head exclusion scoped to its Project',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);f.history('spent',1);
    f.queue('same-id','automatic','proj_1','title-summary',f.now);
    f.queue('same-id','manual','proj_2','title-summary',f.now+1);
    expect(await claimNextRun(f.serverEnv,{principal:f.principal,harnesses:[offeredHarness('claude-code')],now:f.now+2}))
      .toMatchObject({claimed:true,run:{id:'same-id',projectId:'proj_2'}});
  }finally{f.sqlite.close();}
});

it('names the least budget, to the cent, that admission lets a run have', async () => {
  const f = await budgetFixture();
  try {
    for (const usd of [2.300000001, 25, 2.3, 1.1 + 2.2, 2.29, 4.35, 9.95]) {
      const told = Number(budgetNeeded(usd).slice(1));
      const admits = async (budget: number) => { await f.setting(budget); return automaticFits(f.db, usd, f.now); };
      expect([usd, await admits(told), await admits((Math.round(told * 100) - 1) / 100)]).toEqual([usd, true, false]);
    }
  } finally { f.sqlite.close(); }
});

it('returns no admitted head for an unaffordable forecast while affordable and manual work remain visible',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);
    const harnesses=[offeredHarness('claude-code')];
    const {selected}=await selectionFor(f.serverEnv, 'canopy-map', harnesses, { capabilities: WORKER_CAPABILITIES }, f.principal.runnerId);
    if(selected===null)throw new Error('No fixture map profile');
    await seedAgentEstimate(f.db,'proj_1',estimateKey('canopy-map',selected.harness,selected.profile),JSON.stringify({estimate:2}),f.now);
    f.queue('unaffordable','automatic','proj_1','canopy-map',f.now);
    const poll=(now:number,principal=f.principal)=>claimNextRun(f.serverEnv,{principal,harnesses,capabilities:[...capabilitiesRequiredBy('canopy-map')],now});
    expect(await poll(f.now)).toEqual({claimed:false,reason:'no_work'});
    expect(f.sqlite.query("SELECT status,held_by FROM agent_runs WHERE id='unaffordable'").get()).toEqual({status:'queued',held_by:'budget'});
    const waiting=await readBudgetStatus(f.db,f.now);
    expect(waiting.heldHeads).toMatchObject([{runId:'unaffordable',reason:'budget_too_small',requiredUsd:2}]);
    expect(budgetStatusLine(waiting)).toContain('raise the budget to $2.00 for run unaffordable');
    expect(budgetSummaryLine(waiting)).toMatch(/^Spent \$\d+\.\d\d of the \$\d+\.\d\d work budget in the last 24 hours\. .* needs a budget of at least \$2\.00 to run\.$/);
    f.queue('affordable','automatic','proj_1','title-summary',f.now+1);
    expect(await poll(f.now+2)).toMatchObject({claimed:true,run:{id:'affordable'}});
    f.queue('manual','manual','proj_1','title-summary',f.now+3);
    const manualRunner = await runnerCredential(f.db, 'manual-runner', f.now);
    expect(await poll(f.now+4,manualRunner.principal)).toMatchObject({claimed:true,run:{id:'manual'}});
  }finally{f.sqlite.close();}
});

it('pulls nothing in production while learning is off and claims queued rows exactly as before', async () => {
  const f = await budgetFixture();
  try {
    f.queue('title', 'automatic', 'proj_1', 'title-summary', f.now);
    const poll = (at: number) => claimNextRun(f.serverEnv, { principal: f.principal, harnesses: [offeredHarness('claude-code')], now: at });
    expect(await poll(f.now)).toMatchObject({ claimed: true, run: { id: 'title' } });
    expect(await poll(f.now + 1)).toEqual({ claimed: false, reason: 'no_work' });
    expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_runs WHERE subject IS NOT NULL').get()).toEqual({ n: 0 });
  } finally {
    f.sqlite.close();
  }
});

async function pulledFixture() {
  const f = await budgetFixture();
  const harnesses = [offeredHarness('claude-code')];
  const poll = (now = f.now, h = harnesses, principal = f.principal) =>
    claimNextRun(f.serverEnv, { principal, harnesses: h, capabilities: WORKER_CAPABILITIES, now });

  const seedCards = async (projectId = 'proj_1', sessionId = 'sess-1', turns = GOTCHAS) => {
    await capture(f.db, sessionId, turns.map(turn => ({ ...turn, at: turn.at + f.now - CAPTURE_NOW })), projectId, f.now);
    await ready(f.db, f.now);
    const row = f.sqlite.query<{ card_deadline: number }, []>(
      `SELECT card_deadline FROM learning_sessions WHERE project_id='${projectId}' AND card_deadline IS NOT NULL LIMIT 1`
    ).get();
    return (row?.card_deadline ?? f.now) + 1000;
  };

  const seedCuration = async (projectId = 'proj_1', clusterKey = 'cur-1', at = f.now) => {
    await settingsWriter(f.db).setCapability(projectId, 'spore_curation', true, 'test', f.now);
    f.sqlite.run(`INSERT OR IGNORE INTO spores(project_id, id, agent_id, content, observation_type, agent_line, created_at, revision, status)
      VALUES(?, 'spore-1-' || ?, 'myco-agent', 'Content 1', 'decision', 'line', ?, 0, 'active'),
            (?, 'spore-2-' || ?, 'myco-agent', 'Content 2', 'decision', 'line', ?, 0, 'active')`,
      [projectId, clusterKey, f.now, projectId, clusterKey, f.now]);
    f.sqlite.run(`INSERT OR REPLACE INTO spore_curation_work(project_id, cluster_key, members, due_at, failures)
      VALUES(?, ?, '[{"id":"spore-1-' || ? || '","revision":0,"closeness":5.5},{"id":"spore-2-' || ? || '","revision":0,"closeness":5.2}]', ?, 0)`,
      [projectId, clusterKey, clusterKey, clusterKey, at]);
  };

  return { ...f, harnesses, poll, seedCards, seedCuration };
}

it('claims higher-priority learning stage before lower-priority curation when both are due simultaneously', async () => {
  const f = await pulledFixture();
  try {
    const at = await f.seedCards('proj_1', 'sess-1');
    await f.seedCuration('proj_1', 'cur-1', at);
    const first = await f.poll(at);
    expect(first).toMatchObject({ claimed: true, run: { task: 'turn-cards', projectId: 'proj_1' } });
    const runner = await runnerCredential(f.db, 'second-runner', f.now);
    const second = await f.poll(at + 1, f.harnesses, runner.principal);
    expect(second).toMatchObject({ claimed: true, run: { task: 'curate-spores', projectId: 'proj_1' } });
  } finally { f.sqlite.close(); }
});

it('claims an admitted queued run before due pulled work', async () => {
  const f = await pulledFixture();
  try {
    const at = await f.seedCards('proj_1', 'sess-2');
    f.queue('queued-title', 'automatic', 'proj_1', 'title-summary', at);
    const first = await f.poll(at);
    expect(first).toMatchObject({ claimed: true, run: { id: 'queued-title' } });
    const runner = await runnerCredential(f.db, 'second-runner', f.now);
    const second = await f.poll(at + 1, f.harnesses, runner.principal);
    expect(second).toMatchObject({ claimed: true, run: { task: 'turn-cards' } });
  } finally { f.sqlite.close(); }
});

it('pulls for the least automatically spent Project and breaks ties by Project id', async () => {
  for (const [spent, expected] of [[[0, 0], 'proj_1'], [[5, 1], 'proj_2']] as const) {
    const f = await pulledFixture();
    try {
      f.history('spent-1', spent[0], 'automatic', f.now, 0.1, 'title-summary', false, 'proj_1');
      f.history('spent-2', spent[1], 'automatic', f.now, 0.1, 'title-summary', false, 'proj_2');
      f.history('manual-2', 9, 'manual', f.now, 0.1, 'title-summary', false, 'proj_2');
      await f.seedCuration('proj_1', 'cur-p1', f.now);
      await f.seedCuration('proj_2', 'cur-p2', f.now);
      expect(await f.poll(f.now)).toMatchObject({ claimed: true, run: { projectId: expected } });
    } finally { f.sqlite.close(); }
  }
});

it('admits nothing pulled when the higher stage head is unaffordable, even with cheaper lower work', async () => {
  const f = await pulledFixture();
  try {
    await f.setting(1);
    const at = await f.seedCards('proj_1', 'sess-high');
    const { selected: cardSel } = await selectionFor(f.serverEnv, 'turn-cards', f.harnesses, { capabilities: WORKER_CAPABILITIES }, f.principal.runnerId);
    await seedAgentEstimate(f.db, 'proj_1', estimateKey('turn-cards', cardSel!.harness, cardSel!.profile), JSON.stringify({ estimate: 2 }), f.now);
    await f.seedCuration('proj_1', 'cur-cheap', at);
    const { selected: curSel } = await selectionFor(f.serverEnv, 'curate-spores', f.harnesses, { capabilities: WORKER_CAPABILITIES }, f.principal.runnerId);
    await seedAgentEstimate(f.db, 'proj_1', estimateKey('curate-spores', curSel!.harness, curSel!.profile), JSON.stringify({ estimate: 0.1 }), f.now);
    expect(await f.poll(at)).toEqual({ claimed: false, reason: 'no_work' });
  } finally { f.sqlite.close(); }
});

it('pulls affordable work past a queued head that does not fit the budget', async () => {
  const f = await pulledFixture();
  try {
    await f.setting(1);
    f.queue('unaffordable-queued', 'automatic', 'proj_1', 'canopy-map', f.now);
    const { selected: mapSel } = await selectionFor(f.serverEnv, 'canopy-map', f.harnesses, { capabilities: WORKER_CAPABILITIES }, f.principal.runnerId);
    await seedAgentEstimate(f.db, 'proj_1', estimateKey('canopy-map', mapSel!.harness, mapSel!.profile), JSON.stringify({ estimate: 2 }), f.now);
    await f.seedCuration('proj_1', 'cur-affordable', f.now);
    const { selected: curSel } = await selectionFor(f.serverEnv, 'curate-spores', f.harnesses, { capabilities: WORKER_CAPABILITIES }, f.principal.runnerId);
    await seedAgentEstimate(f.db, 'proj_1', estimateKey('curate-spores', curSel!.harness, curSel!.profile), JSON.stringify({ estimate: 0.1 }), f.now);
    expect(await f.poll(f.now)).toMatchObject({ claimed: true, run: { task: 'curate-spores', projectId: 'proj_1' } });
    expect(f.sqlite.query("SELECT status, held_by FROM agent_runs WHERE id='unaffordable-queued'").get()).toEqual({ status: 'queued', held_by: 'budget' });
  } finally { f.sqlite.close(); }
});

it('creates one run when concurrent polls race for a pulled subject, and pulls fresh work after lease expiry', async () => {
  const f = await pulledFixture();
  try {
    const at = await f.seedCards('proj_1', 'sess-race');
    let prepared = 0, release!: () => void;
    const together = new Promise<void>(resolve => { release = resolve; });
    const batch = f.db.batch.bind(f.db);
    f.db.batch = async (stmts) => {
      if (++prepared <= 2) {
        if (prepared === 2) release();
        await together;
      }
      return batch(stmts);
    };
    const outcomes = await Promise.all([f.poll(at), f.poll(at)]);
    f.db.batch = batch;
    const claimed = outcomes.filter(o => o.claimed);
    expect(claimed).toHaveLength(1);
    expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_run_attempts').get()).toEqual({ n: 1 });
    const run = (claimed[0] as any).run;

    f.sqlite.run("UPDATE agent_runs SET status='failed', error_code='lease_lapsed', lease_expires_at=0 WHERE id=?", [run.id]);
    const retryAt = at + 3_600_000 + 1000;
    const second = await f.poll(retryAt);
    expect(second).toMatchObject({ claimed: true, run: { task: 'turn-cards', projectId: 'proj_1' } });
    expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE subject='cards:sess-race'").get()).toEqual({ n: 2 });
  } finally { f.sqlite.close(); }
});

it('queuedAdmissible costs the head seeks alone on D1, whatever the backlog length', async () => {
  await withDocumentStores(async (db, target) => {
    if (target !== 'D1') return;
    await db.prepare("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Agent','built-in',1,1)").run();
    await completeBudgetMigration(db, Date.now());
    await db.prepare(`INSERT INTO agent_state(project_id,agent_id,key,value,updated_at) VALUES('project','myco-agent','canopy-map','{"estimate":1000000}',1)`).run();
    const measured = measuredStore(db as Parameters<typeof measuredStore>[0]);
    const queues = BUDGET_WORKER_TASKS.map(task => ({ task, estimateKey: task }));
    const reads = async (backlog: number) => {
      await db.prepare(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,origin) SELECT 'project','held-${backlog}-'||key,'myco-agent','canopy-map','queued',key,'automatic' FROM json_each(?)`)
        .bind(JSON.stringify(Array(backlog).fill(0))).run();
      measured.reset();
      expect(await queuedAdmissible(measured.db, queues, NO_LIMITS, Date.now())).toBe(false);
      return measured.reads();
    };
    // A held queued backlog costs the head seeks alone, whatever its length.
    const one = await reads(1);
    expect(await reads(999)).toBe(one);
  });
}, 60_000);
