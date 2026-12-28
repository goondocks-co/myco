import { expect, it, afterAll } from 'bun:test';
import { MATERIAL_CHANGED, MATERIAL_UNREAD } from '@myco-server-worker/core/material-pages.js';
import { failingStatement } from './helpers/store-faults.js';
import { STATE_CHANGED } from '@myco-server-worker/mcp/tools/run.js';
import { heavyCard, learningRun, plainTurns, NOW, DAY } from './helpers/learning-stages.ts';
import { knowledgeInputForExecution } from '@myco-server-worker/core/knowledge-execution.js';
import { prepareWorkerRepository } from '@myco-server-worker/core/worker-repository.js';
import { endLeasedRun } from '@myco-server-worker/core/harness.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import { documentFileStores } from './helpers/document-stores.js';

const withDocumentStores = documentFileStores(6);
afterAll(() => withDocumentStores.close());

it('refuses a learning run\'s spore writes and completion until this attempt has read every page, and names the next one', async () => {
  await withDocumentStores(async (db) => {
    const turns = plainTurns(8);
    const run = await learningRun(db, turns, 'low', () => heavyCard('é"\n', 10_800));
    const writes = () => [
      run.save('A line.'), run.complete('open'),
      run.call('myco_spores', { op: 'supersede', old_spore_id: 'spr_a', new_spore_id: 'spr_b', expect_revision: 1, reason: 'r' }),
      run.call('myco_spores', { op: 'obsolete', id: 'spr_a', expect_revision: 1, reason: 'r' }),
      run.call('myco_spores', { op: 'consolidate', source_spore_ids: [{ id: 'spr_a', revision: 1 }], consolidated_content: 'c', observation_type: 'wisdom', agent_line: 'A line.', reason: 'r' }),
    ];
    const held = async () => db.prepare(`SELECT (SELECT COUNT(*) FROM spores) AS spores, (SELECT COUNT(*) FROM turn_cards WHERE covered = 1) AS covered, (SELECT COUNT(*) FROM run_served_material WHERE session_id = 'long' AND run_id IN (SELECT id FROM agent_runs WHERE task = 'extract-curate')) AS served`).first<{ spores: number; covered: number; served: number }>();
    for (const refused of await Promise.all(writes())) expect(refused).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 1 });
    expect(await held()).toEqual({ spores: 0, covered: 0, served: 0 });

    const first = await run.material();
    expect(first.next_page).toBe(2);
    const servedOfFirst = (await held())!.served;
    expect(servedOfFirst).toBe(first.cards.length);
    for (const refused of await Promise.all(writes())) expect(refused).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2, revision: first.revision });
    expect(await run.material({ page: 3, revision: first.revision })).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2 });
    expect(await run.material({ page: 2 })).toMatchObject({ code: MATERIAL_CHANGED });
    expect(await held()).toEqual({ spores: 0, covered: 0, served: servedOfFirst });

    const second = await run.material({ page: 2, revision: first.revision });
    await db.prepare(`UPDATE turn_cards SET input_hash = 'changed' WHERE turn_key = ?`).bind(turns[7]!.id).run();
    expect(await run.material({ page: second.next_page!, revision: second.revision })).toMatchObject({ ok: false, code: MATERIAL_CHANGED });
    expect(await run.save('A line.')).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 3, revision: first.revision });

    const restarted = await run.readAll();
    expect(restarted[0]!.revision).not.toBe(first.revision);
    expect(restarted[0]!.changed_since_assignment).toBe(1);
    expect(await run.save('When a turn runs long, read every page.')).toMatchObject({ id: expect.any(String) });
    expect(await run.complete('nothing open')).toEqual({ completed: true, covered: 7 });
  });
});

it('leaves a page unread when its served record fails, so completion cannot retire text the run never received', async () => {
  await withDocumentStores(async (db) => {
    const run = await learningRun(db, plainTurns(1), 'high', () => heavyCard('増', 11_700), 'h\n'.repeat(2_048));
    const first = await run.material();
    expect(first.cards[0]!.continues).toBe(true);
    expect(first.next_page).toBe(2);
    const served = failingStatement(db, 'runs.recordServed', { times: 1, error: () => new Error('storage down') });
    run.bindings.MYCO_DB = served.store;
    expect(await run.raw('myco_run_learning', { op: 'material', page: 2, revision: first.revision })).toBeUndefined();
    run.bindings.MYCO_DB = db;
    expect(served.failures()).toBe(1);
    expect(await run.complete('only page 1 arrived')).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2 });
    expect(await run.save('A line.')).toMatchObject({ ok: false, code: MATERIAL_UNREAD, next_page: 2 });
    expect((await run.material({ page: 2, revision: first.revision })).page).toBe(2);
    expect(await run.complete('all of it arrived')).toEqual({ completed: true, covered: 1 });
  });
});

it('refuses a state continuation once the value has changed, so parts of two versions never join and overwrite the newer one', async () => {
  await withDocumentStores(async (db) => {
    const run = await learningRun(db, plainTurns(1), 'low');
    await run.readAll();
    const key = 'shared-key';
    await run.call('myco_run', { op: 'state_set', key, value: 'short' });
    await db.prepare(`UPDATE agent_state SET value = ? WHERE key = ?`).bind('x'.repeat(41_000), key).run();
    const first = await run.call('myco_run', { op: 'state_get', key }) as { value: string; version: string; next_offset: number };
    expect(first.next_offset).toBe(first.value.length);
    const continuation = { op: 'state_get', key, offset: first.next_offset };
    expect(await run.call('myco_run', continuation)).toMatchObject({ ok: false, code: STATE_CHANGED });
    expect((await run.call('myco_run', { ...continuation, version: first.version })).version).toBe(first.version);

    expect(await run.call('myco_run', { op: 'state_set', key, value: 'newer', version: first.version })).toEqual({ key, applied: true });
    const refused = await run.call('myco_run', { ...continuation, version: first.version });
    expect(refused).toMatchObject({ ok: false, code: STATE_CHANGED, error: expect.stringContaining('version is missing') });
    expect(refused).not.toHaveProperty('value');
    expect(refused).not.toHaveProperty('version');
    expect(await run.call('myco_run', { op: 'state_set', key, value: first.value, version: first.version })).toEqual({ key, applied: false });
    expect(await run.call('myco_run', { op: 'state_get', key })).toMatchObject({ value: 'newer' });
  });
});

it('keeps the prior handoff and failure count when every assigned card changes mid-run', async () => {
  await withDocumentStores(async (db) => {
    const run = await learningRun(db, plainTurns(2), 'low', undefined, 'the prior context');
    await run.readAll();
    const failures = (await db.prepare(`SELECT failures FROM learning_sessions WHERE session_id = 'long'`).first<{ failures: number }>())!.failures;
    expect(failures).toBeGreaterThan(0);
    await db.prepare(`UPDATE turn_cards SET input_hash = 'changed'`).run();
    expect(await run.complete('')).toEqual({ completed: true, covered: 0 });
    expect(await db.prepare(`SELECT handoff, failures FROM learning_sessions WHERE session_id = 'long'`).first()).toEqual({ handoff: 'the prior context', failures });
  });
});

it('learning receives and pins the optional repository before validating new knowledge against code', async () => {
  await withDocumentStores(async db => {
    const run = await learningRun(db, plainTurns(1), 'low', undefined, null, true);
    expect(run.claimed.repository).toEqual({url:'https://github.com/example/source',branch:'main',historyDepth:1});
    expect(run.claimed.instruction).toContain('Check claims against this code before saving');
    expect(run.claimed.instructions).toContain('validate new guidance against the code now');
    expect(run.claimed.instructions).toContain('Obsolete an existing spore the code contradicts');
    const unheld=await knowledgeInputForExecution(run.env,'project','extract-curate',{
      instruction:run.claimed.instruction!,repository:run.claimed.repository,inputHash:'fixture',counts:{},
    },'antigravity',WORKER_CAPABILITIES);
    expect(unheld.repository).toBeUndefined();
    expect(unheld.instruction).toContain('No usable repository checkout is available');
    expect(await prepareWorkerRepository(run.env,{worker:run.principal,clock:()=>NOW+DAY+2},{
      projectId:'project',runId:run.claimed.id,attemptId:run.claimed.attemptId,
      body:{url:'https://github.com/example/source',branch:'main',commit:'b'.repeat(40)},
    })).toMatchObject({held:true,pin:{commit:'b'.repeat(40)}});
    await run.readAll();
    const saved=await run.save('Shared counters: increment atomically.') as {id:string};
    expect(await db.prepare('SELECT file_path FROM spores WHERE id=?').bind(saved.id).first()).toEqual({file_path:null});
  });
});

it('continues a learning attempt after unavailable source, preserving material and recording the reason once', async () => {
  await withDocumentStores(async db => {
    const run=await learningRun(db,plainTurns(1),'low',undefined,null,true);
    const report=()=>prepareWorkerRepository(run.env,{worker:run.principal,clock:()=>NOW+DAY+2},{
      projectId:'project',runId:run.claimed.id,attemptId:run.claimed.attemptId,body:{unavailable:{code:'submodules'}},
    });
    expect(await report()).toMatchObject({held:true});
    expect(await report()).toMatchObject({held:true});
    const source=await db.prepare('SELECT instruction,run_context FROM agent_runs WHERE id=?').bind(run.claimed.id).first<{instruction:string;run_context:string}>();
    expect(source!.instruction).toContain('No usable repository checkout is available');
    expect(JSON.parse(source!.run_context)).not.toHaveProperty('checkout');
    expect((await db.prepare("SELECT payload FROM agent_run_events WHERE run_id=? AND tool_name='worker_repository'").bind(run.claimed.id).all()).results)
      .toEqual([{payload:JSON.stringify({op:'unavailable',code:'submodules'})}]);
    await run.readAll();
    expect(await run.save('Shared counters: increment atomically.')).toHaveProperty('id');
    expect(await run.complete('')).toMatchObject({completed:true});
    expect(await run.call('myco_run',{op:'report',action:'extract',summary:'Learned from the session.',audit:RUN_AUDIT})).toMatchObject({recorded:true});
    expect(await endLeasedRun(run.env,{principal:run.principal,now:NOW+DAY+3},{
      projectId:'project',runId:run.claimed.id,attemptId:run.claimed.attemptId,status:'completed',
    })).toMatchObject({status:'completed'});
  });
});
