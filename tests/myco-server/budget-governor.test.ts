import { claimedEntry, selectionFor } from './helpers/agents-list.js';
import { readAttemptSpendOracle as readSpendRows } from './helpers/attempt-spend-oracle.js';
import { queuedWaits, recordQueueHolder } from '@myco-server-worker/db/runs/queue.js';
import { expect,it } from 'bun:test';
import { budgetFixture,PROFILE } from './helpers/budget-fixture.js';
import { budgetHeld, automaticFits } from '@myco-server-worker/db/runs/budget-policy.js';
import { claimQueuedRun } from '@myco-server-worker/core/worker-claim.js';
import { readBudgetStatus } from '@myco-server-worker/db/runs/budget.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { claimNextRun } from '@myco-server-worker/core/harness.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { estimateKey } from '@myco-server-worker/core/budget-estimates.js';
import { budgetStatusLine } from '@goondocks/myco-shared/budget-status';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { capture, GOTCHAS, ready, NOW as CAPTURE_NOW } from './helpers/learning-stages.js';
import { JOB_BATCH,runStaleSweep,QUEUE_MAX_AGE_MS } from '@myco-server-worker/core/jobs-run.js';
import { engineAssertions } from '@myco-server-worker/core/tick.js';
import { budgetActivation, completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';
import { counting, failingAt, representativePoints } from './helpers/store-faults.js';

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

it('keeps an active budget enforced when the last step of an update fails part-way',async()=>{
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

it('ends a run that waited a day behind a full page of older runs the budget may hold for longer',async()=>{
  const f=await budgetFixture();
  try {
    await f.setting(1);
    f.sqlite.transaction(()=>{for(let n=0;n<JOB_BATCH;n++)f.queue(`held-${n}`);})();
    f.sqlite.run("UPDATE agent_runs SET held_by='budget' WHERE id LIKE 'held-%'");
    f.queue('asked','manual','proj_1','title-summary',f.now+1);
    expect(await runStaleSweep(f.serverEnv,f.now+QUEUE_MAX_AGE_MS+1)).toBe(1);
    expect(f.sqlite.query("SELECT id,error_code FROM agent_runs WHERE status='failed'").all()).toEqual([{id:'asked',error_code:'machine_did_not_start'}]);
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
