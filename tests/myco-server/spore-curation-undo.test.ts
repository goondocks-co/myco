import { expect,test } from 'bun:test';
import { changingAtStatement } from './helpers/store-faults.js';
import { pruneTerminalRuns } from '@myco-server-worker/db/runs/retention.js';
import { curationFixture as fixture,keepAnswer,note,scope } from './helpers/curation.js';
import { getSpore } from '@myco-server-worker/db/spores/records.js';
import { sporeCurationUndo,undoSporeCuration } from '@myco-server-worker/core/spore-curation-undo.js';
import { answerSporeErase } from '@myco-server-worker/core/spore-erase.js';
import { readCurationCoverage } from '@myco-server-worker/db/spores/curation-answer.js';
import { latestSporeResolution } from '@myco-server-worker/db/spores/resolutions.js';
import { listSupersedingSporeIds,listSupersededSporeIds } from '@myco-server-worker/db/spores/edges.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { claimNextRun,dispatchTask,endLeasedRun } from '@myco-server-worker/core/harness.js';
import { searchDeployment } from './helpers/search-fixture.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { asOwner,asOwnerPost,OWNER_ENV,ownerCookie,MEMBER_SUB,seedMemberRoleAccount } from './helpers/owner.js';
import { CURATION_HISTORY_BACKFILL } from '@myco-server-worker/db/spores/curation-history-sql.js';
import { consolidateSpores,resolveSpore } from '@myco-server-worker/db/spores/lifecycle.js';

test('one undo restores a merge, split and retirement together, keeps dates, records lineage and stays settled',async()=>{
  const f=await fixture();
  try{
    await f.enable();f.sqlite.run("UPDATE members SET label='Ada' WHERE id='mem_worker'");
    const ids=['decision-a','decision-b','wisdom-c','gotcha-d','gotcha-e'];
    for(const [i,id] of ids.entries())await f.add(id,[1,0],10+i,'Original capture guidance '+id);
    const before=await Promise.all(ids.map(id=>getSpore(f.db,scope,id)));
    await f.discover();const claim=await f.poll();if(!claim.claimed)throw new Error('not claimed');
    const answer={...keepAnswer(['gotcha-e']),notes:[note(['decision-a','decision-b']),note(['wisdom-c'],'Situation one.'),note(['wisdom-c'],'Situation two.')],
      retire:[{id:'gotcha-d',reason:'Covered by the original guidance.',made_unnecessary_by:'new:0'}]};
    const applied=await f.call(claim.run.runToken,'myco_run_curation',answer) as {notes:{id:string}[]};
    await endLeasedRun(f.env,{principal:f.principal,now:f.now+1},{...scope,runId:claim.run.id,attemptId:claim.run.attemptId,status:'completed'});
    expect(await pruneTerminalRuns(f.db,f.now+2,10)).toBeGreaterThan(0);
    const preview=(await sporeCurationUndo(f.db,scope,applied.notes[0]!.id))!;
    expect(preview.unit.id).toBe(claim.run.id);expect(preview.blocker).toBeNull();
    expect((await sporeCurationUndo(f.db,scope,'decision-a'))!.unit.id).toBe(preview.unit.id);
    expect(preview.restore.map(note=>note.id).sort()).toEqual(ids.slice(0,4).sort());
    expect(preview.retire.map(note=>note.id).sort()).toEqual(applied.notes.map(note=>note.id).sort());
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:preview.unit.id,actor:'mem_worker',now:f.now+10})).toMatchObject({ok:true});
    for(const [i,id] of ids.slice(0,4).entries()){
      const restored=(await getSpore(f.db,scope,id))!;
      expect(restored).toMatchObject({status:'active',content:before[i]!.content,agentLine:before[i]!.agentLine,
        observationType:before[i]!.observationType,createdAt:before[i]!.createdAt,observedAt:before[i]!.observedAt,updatedAt:f.now+10});
      expect(await listSupersedingSporeIds(f.db,scope,id)).toEqual([]);
      expect(await latestSporeResolution(f.db,scope,id)).toMatchObject({action:'restore',author:'mem_worker',reason:expect.stringContaining('Curation undone by Ada')});
    }
    expect(await getSpore(f.db,scope,'gotcha-e')).toEqual(before[4]);
    for(const output of applied.notes){
      expect((await getSpore(f.db,scope,output.id))!.status).toBe('obsolete');
      expect((await latestSporeResolution(f.db,scope,output.id))!.reason).toContain('Curation undone by Ada');
    }
    expect((await listSupersededSporeIds(f.db,scope,applied.notes[0]!.id)).sort()).toEqual(['decision-a','decision-b']);
    const search=await searchDeployment(f.env,scope,{query:'capture',type:'spore',mode:'fts'},'member:test');
    expect(search.hits.map(hit=>hit.id).sort()).toEqual(ids.sort());
    expect(await readCurationCoverage(f.db,'proj_1')).toEqual({unconsidered:0,unevaluated:0});
    expect((await sporeCurationUndo(f.db,scope,applied.notes[0]!.id))!.unit.undoneAt).toBe(f.now+10);
    await f.discover();expect(await f.poll(f.now+12)).toMatchObject({claimed:false});
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:preview.unit.id,actor:'mem_worker',now:f.now+13}))
      .toMatchObject({ok:false,refusal:{code:'already_undone',message:expect.stringContaining('already undone')}});
  }finally{f.sqlite.close();}
});

const merge = async(f:Awaited<ReturnType<typeof fixture>>,suffix:string)=>{
  const source='source-'+suffix,target='wisdom-'+suffix;await f.add(source);
  await consolidateSpores(f.db,scope,{wisdom:{id:target,agentId:'myco-agent',sessionId:null,observationType:'wisdom',content:'Merged '+suffix,context:null,filePath:null,tags:null,contentHash:null,properties:null,author:null,agentLine:'When changing capture, keep history.',createdAt:f.now},sources:[{id:source,revision:0}],event:{agentId:'myco-agent',author:null,reason:'One situation.',sessionId:null,createdAt:f.now},now:f.now});
  return {source,target};
};

test('undo names edited, replaced and missing notes, rejects incomplete history and leaves each unit unchanged',async()=>{
  const f=await fixture();
  try{
    for(const [suffix,change,words] of [
      ['edited',"UPDATE spores SET content='Human edit',revision=revision+1 WHERE id=?",'different body'],
      ['replaced',"UPDATE spores SET status='superseded',revision=revision+1 WHERE id=?",'was replaced'],
      ['source',"UPDATE spores SET content='Changed original',revision=revision+1 WHERE id=?",'different body'],
      ['missing','DELETE FROM spores WHERE id=?','no longer held'],
      ['source-retired',"UPDATE spores SET status='obsolete',revision=revision+1 WHERE id=?",'was retired by hand'],
    ]){
      const {source,target}=await merge(f,suffix!);
      f.sqlite.run('PRAGMA foreign_keys=OFF');f.sqlite.run(change!,[suffix==='source'||suffix==='source-retired'||suffix==='missing'?source:target]);f.sqlite.run('PRAGMA foreign_keys=ON');
      const before=await Promise.all([getSpore(f.db,scope,source),getSpore(f.db,scope,target)]);
      expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:target,actor:'mem_worker',now:f.now+1}))
        .toMatchObject({ok:false,refusal:{noteId:suffix==='source'||suffix==='source-retired'||suffix==='missing'?source:target,message:expect.stringContaining(words!)}});
      expect(await Promise.all([getSpore(f.db,scope,source),getSpore(f.db,scope,target)])).toEqual(before);
      expect((await sporeCurationUndo(f.db,scope,target))!.unit.undoneAt).toBeNull();
    }
    const {target}=await merge(f,'incomplete');
    f.sqlite.run('DELETE FROM spore_curation_unit_members WHERE unit_id=? AND role=\'source\'',[target]);
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:target,actor:'mem_worker',now:f.now+1}))
      .toMatchObject({ok:false,refusal:{code:'history_incomplete',message:expect.stringContaining('can no longer be undone')}});
    expect((await getSpore(f.db,scope,target))!.status).toBe('active');
    const damaged=await merge(f,'snapshot');
    f.sqlite.run("UPDATE spore_curation_unit_members SET after_json='{}' WHERE unit_id=? AND role='output'",[damaged.target]);
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:damaged.target,actor:'mem_worker',now:f.now+1})).toMatchObject({ok:false});
    expect((await getSpore(f.db,scope,damaged.source))!.status).toBe('consolidated');
    const legacy=await merge(f,'legacy-missing');
    f.sqlite.run('DELETE FROM spore_curation_units WHERE id=?',[legacy.target]);
    f.sqlite.run('DELETE FROM spores WHERE id=?',[legacy.target]);
    for (const sql of CURATION_HISTORY_BACKFILL) f.sqlite.run(sql);
    expect((await sporeCurationUndo(f.db,scope,legacy.source))!.blocker).toBeNull();
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:legacy.target,actor:'mem_worker',now:f.now+1})).toMatchObject({ok:true});
    expect((await getSpore(f.db,scope,legacy.source))!.status).toBe('active');
  }finally{f.sqlite.close();}
});

test('an undo rolls back after writing events, rechecks races and requires a live administrator',async()=>{
  const f=await fixture();
  try{
    const {source,target}=await merge(f,'failure');
    const before=await Promise.all([getSpore(f.db,scope,source),getSpore(f.db,scope,target)]);
    const options={projectId:'proj_1',unitId:target,actor:'mem_worker',now:f.now+1};
    f.sqlite.run("CREATE TRIGGER fail_undo BEFORE UPDATE ON spores WHEN NEW.status='active' BEGIN SELECT RAISE(ABORT,'fixture undo failure'); END");
    await expect(undoSporeCuration(f.db,options)).rejects.toThrow('fixture undo failure');
    expect(await latestSporeResolution(f.db,scope,target)).toBeNull();
    expect(await Promise.all([getSpore(f.db,scope,source),getSpore(f.db,scope,target)])).toEqual(before);
    expect((await sporeCurationUndo(f.db,scope,target))!.blocker).toBeNull();
    f.sqlite.run('DROP TRIGGER fail_undo');
    const raced=changingAtStatement(f.db,'curationUndo.admitted',()=>f.sqlite.run("UPDATE spores SET content='Concurrent edit',revision=revision+1 WHERE id=?",[target]));
    expect(await undoSporeCuration(raced.store,options)).toMatchObject({ok:false,refusal:{noteId:target,message:expect.stringContaining('different body')}});
    const fresh=await merge(f,'authority');
    expect(await undoSporeCuration(f.db,{...options,unitId:fresh.target,actor:'mem_harness'})).toMatchObject({ok:false,refusal:{code:'not_admin',message:expect.stringContaining('active administrator')}});
    expect((await getSpore(f.db,scope,fresh.source))!.status).toBe('consolidated');
  }finally{f.sqlite.close();}
});

test('only an admin session can preview and undo a Project unit through the serving routes',async()=>{
  const f=await fixture();
  try{
    seedMemberRoleAccount(f.sqlite);const {source,target}=await merge(f,'routes');
    const server=createServer({now:()=>f.now,sourceOf:()=> '127.0.0.1',fetchImpl:fetch});
    const serve=(request:Request)=>server.handleRequest(request,{...f.env,secrets:OWNER_ENV});
    const preview='/api/projects/proj_1/spores/'+source+'/curation',undo='/api/projects/proj_1/curation/'+target+'/undo';
    expect(await (await serve(await asOwner(f.db,preview))).json()).toMatchObject({curation:{unit:{id:target},blocker:null}});
    const member=await ownerCookie(f.db,f.now,MEMBER_SUB);
    for(const [path,method] of [[preview,'GET'],[undo,'POST']])expect((await serve(new Request('https://s'+path,{method,headers:{cookie:member,origin:'https://s','content-type':'application/json'},...(method==='POST'?{body:'{}'}:{})}))).status).toBe(403);
    expect((await serve(await asOwnerPost(f.db,undo.replace('proj_1','proj_2'),{}))).status).toBe(404);
    expect(await (await serve(await asOwnerPost(f.db,undo,{}))).json()).toMatchObject({ok:true});
    expect((await getSpore(f.db,scope,source))!.status).toBe('active');
  }finally{f.sqlite.close();}
});

async function resolveInto(f:Awaited<ReturnType<typeof fixture>>,source:string,target:string,action:'consolidate'|'supersede',at:number){
  const id=crypto.randomUUID();
  expect(await resolveSpore(f.db,scope,{status:action==='consolidate'?'consolidated':'superseded',now:at,event:{id,sporeId:source,newSporeId:target,
    action,agentId:'myco-agent',author:null,sessionId:null,reason:'The target carries this guidance.',createdAt:at}})).toBe(true);
  return id;
}

test('later consolidate and supersede links block the creator; each one-source undo preserves its existing target',async()=>{
  const f=await fixture();
  try{
    const {source,target}=await merge(f,'incoming');const output=(await getSpore(f.db,scope,target))!;
    for(const [id,action] of [['late-merge','consolidate'],['late-replace','supersede']] as const){
      await f.add(id);const operation=await resolveInto(f,id,target,action,f.now+1);
      expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:target,actor:'mem_worker',now:f.now+2}))
        .toMatchObject({ok:false,refusal:{code:'incoming_resolution',noteId:id,outputId:target,laterUnitId:operation,
          message:expect.stringContaining(action==='consolidate'?'was later merged into':'was later replaced by')}});
      expect((await getSpore(f.db,scope,source))!.status).toBe('consolidated');expect(await getSpore(f.db,scope,target)).toEqual(output);
      for (const sql of CURATION_HISTORY_BACKFILL) f.sqlite.run(sql);
      const preview=(await sporeCurationUndo(f.db,scope,id))!;
      expect(preview.restore.map(note=>note.id)).toEqual([id]);expect(preview.retire).toEqual([]);
      expect(preview.leave).toEqual([{id:target,label:output.agentLine??target,status:'active'}]);
      expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:operation,actor:'mem_worker',now:f.now+3})).toMatchObject({ok:true});
      expect((await getSpore(f.db,scope,id))!.status).toBe('active');expect(await listSupersedingSporeIds(f.db,scope,id)).toEqual([]);
      expect(await getSpore(f.db,scope,target)).toEqual(output);
    }
    const repeated=await resolveInto(f,'late-merge',target,'consolidate',f.now+4);
    expect(await listSupersedingSporeIds(f.db,scope,'late-merge')).toEqual([target]);
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:repeated,actor:'mem_worker',now:f.now+5})).toMatchObject({ok:true});
    await f.add('recipient');const consuming=await resolveInto(f,target,'recipient','consolidate',f.now+6);
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:target,actor:'mem_worker',now:f.now+7}))
      .toMatchObject({ok:false,refusal:{laterUnitId:consuming,laterNoteId:target}});
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:consuming,actor:'mem_worker',now:f.now+8})).toMatchObject({ok:true});
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:target,actor:'mem_worker',now:f.now+9})).toMatchObject({ok:true});
    expect((await getSpore(f.db,scope,source))!.status).toBe('active');
    await f.enable();await f.discover();expect(await f.poll(f.now+10)).toMatchObject({claimed:false});
  }finally{f.sqlite.close();}
});

test.each([['merged','wrote'],['gotcha-d','retired'],['gotcha-k','kept']] as const)('erasing %s, which a curation %s, clears its own entries and ends that undo; the rest of the decision keeps its text',async(named,_role)=>{
  const f=await fixture();
  try{
    await f.enable();for(const [i,id] of ['decision-a','decision-b','gotcha-d','gotcha-k'].entries())await f.add(id,[1,0],10+i,'heliotrope '+id);
    await f.discover();const claim=await f.poll();if(!claim.claimed)throw new Error('not claimed');
    const applied=await f.call(claim.run.runToken,'myco_run_curation',{...keepAnswer(['gotcha-k']),reason:'Only one says saffron.',notes:[note(['decision-a','decision-b'],'The marigold guidance.')],
      retire:[{id:'gotcha-d',reason:'It repeats the primrose rule.',made_unnecessary_by:'new:0'}]}) as {notes:{id:string}[]};
    const id=named==='merged'?applied.notes[0]!.id:named,own={merged:'marigold','gotcha-d':'primrose','gotcha-k':'heliotrope gotcha-k'};
    const held=()=>JSON.stringify(['spore_curation_answers','spore_curation_unit_members','resolution_events','spores'].map(table=>f.sqlite.query(`SELECT * FROM ${table}`).all()));
    for(const word of Object.values(own))expect(held()).toContain(word);
    expect((await sporeCurationUndo(f.db,scope,'decision-a'))!.blocker).toBeNull();
    await answerSporeErase({env:f.env,projectId:'proj_1',id,revision:(await getSpore(f.db,scope,id))!.revision,memberId:'mem_machine_1',now:f.now+3});
    for(const [whose,word] of Object.entries(own))expect({whose,held:held().includes(word)}).toEqual({whose,held:whose!==named});
    for(const word of ['saffron','heliotrope decision-a'])expect(held()).toContain(word);
    const before=held();
    expect(await undoSporeCuration(f.db,{projectId:'proj_1',unitId:claim.run.id,actor:'mem_worker',now:f.now+10}))
      .toMatchObject({ok:false,refusal:{code:'note_erased',message:expect.stringContaining('can no longer be undone')}});
    expect(held()).toBe(before);
  }finally{f.sqlite.close();}
});

test.each(['assignment','requested preview'])('an %s prepared before one of its notes was erased is not handed out with that note',async kind=>{
  const f=await fixture();
  try{
    await f.enable();for(const id of ['one','two','three'])await f.add(id,[1,0],f.now,'heliotrope '+id);await f.discover();
    if(kind==='requested preview')await dispatchTask(f.env,'curate-spores','proj_1',{serverUrl:'https://fixture.test',actor:'mem_worker',options:{dryRun:true}},f.now);
    const raced=changingAtStatement(f.db,'curation.claimedMembersCurrent',()=>answerSporeErase({env:f.env,projectId:'proj_1',id:'one',revision:0,memberId:'mem_machine_1',now:f.now}));
    const claim=await claimNextRun({...f.env,db:raced.store},{principal:f.principal,harnesses:[offeredHarness('claude-code')],capabilities:WORKER_CAPABILITIES,now:f.now});
    expect(raced.landed()).toBe(true);
    expect(JSON.stringify(claim)).not.toContain('heliotrope one');
    expect(JSON.stringify(f.sqlite.query('SELECT * FROM agent_runs').all())).not.toContain('heliotrope one');
  }finally{f.sqlite.close();}
});
