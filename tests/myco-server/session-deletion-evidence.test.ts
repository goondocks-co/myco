import { claimRun, recordDispatch, recordQueued, RUN_SESSION_TOMBSTONED } from '@myco-server-worker/db/runs/claim.js';
import { drainQueue } from '@myco-server-worker/core/harness.js';
import { planCurationPrompt } from '@myco-server-worker/core/plan-curation.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { requestReread } from '@myco-server-worker/db/documents/reread.js';
import { tombstoneSession as acceptSessionDeletion } from '@myco-server-worker/core/tombstones.js';
import { advanceSessionDeletions, deletionProgress } from '@myco-server-worker/db/sessions/deletion.js';
import { refused } from '@myco-server-worker/db/index.js';
import { expect, spyOn, test } from 'bun:test';
import { registerBlob } from './helpers/d1.js';
import { drainSessionDeletions, tombstoneSession } from './helpers/session-deletion.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { captureDocumentSession, withDocumentStores } from './helpers/document-stores.js';
import { count, sqliteEnv, uuid } from './helpers/fixtures.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueMemberToken } from './helpers/member-token.js';

await withDocumentStores(async () => {});

test('erases session evidence and unlinks retained history', async () => {
  const e = sqliteEnv();
  const NOW = Date.now(), SCOPE = { projectId: 'proj_1' }, S = 'erased-session';
  const eventId = uuid(1);
  await captureDocumentSession(e.db, SCOPE.projectId, S, { blobs: e.serverEnv.blobs, idOffset: 800 });
  e.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
    VALUES('proj_1',?,?,'test','prompt','cli','{}','hash',1,1)`, [eventId, S]);
  try {
    e.sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,parent_session_id,parent_reason,launch_parent_session_id)
      VALUES('proj_1','child','machine_1','t',0,0,?,'resume',?)`, [S, S]);
    e.sqlite.run(`INSERT INTO knowledge_git_provenance(project_id,identity_key,session_id,capture_point,captured_at,project_root,status_hash,created_at)
      VALUES('proj_1','git',?,'session_start',1,'/private/example','',1)`, [S]);
    e.sqlite.run(`INSERT INTO agents(id,name,source,enabled,created_at) VALUES('deletion-test','a','built-in',1,0)`);
    e.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,session_ref,run_context,dispatch_spec,task,status,started_at,completed_at)
      VALUES('proj_1','title-run','deletion-test',?,?,?,'title-summary','completed',1,2)`, [
      S, JSON.stringify({ session_id: S, execution: 'direct' }), JSON.stringify({ params: { session_id: S, mode: 'owner' } }),
    ]);
    e.sqlite.run(`INSERT INTO agent_run_events(project_id,run_id,event_type,tool_name,payload,recorded_at)
      VALUES('proj_1','title-run','run_write','myco_run_sessions',?,2)`, [JSON.stringify({ session_id: S })]);
    e.sqlite.run(`INSERT INTO knowledge_release_state(project_id,id,identity_key,namespace,record_id,source_session_id,state,confidence,evidence_json,checked_at,created_at)
      VALUES('proj_1','release','release','spores','record',?,'released','high',?,1,1)`, [S, JSON.stringify({ source: 'session_start:commit:0' })]);
    e.sqlite.run(`INSERT INTO run_served_material(project_id,served_id,run_id,session_id,record_id,served_at) VALUES('proj_1','served','title-run',?,'record',1)`, [S]);
    e.sqlite.run(`INSERT INTO raw_resources(project_id,kind,resource_id,reference_id) VALUES('proj_1','event',?,'')`, [eventId]);
    await requestReread(e.db, { projectId: SCOPE.projectId, sessionId: S }, 'owner', NOW);
    const shared = await requestReread(e.db, { agent: 'claude-code' }, 'owner', NOW);
    const countEvidence = () => ({
      git: count(e.sqlite, 'knowledge_git_provenance'),
      raw: count(e.sqlite, 'raw_resources'),
      served: count(e.sqlite, 'run_served_material'),
      parent: e.sqlite.query(`SELECT parent_session_id,parent_reason,launch_parent_session_id FROM sessions WHERE session_id='child'`).get(),
      run: e.sqlite.query(`SELECT session_ref,run_context,dispatch_spec FROM agent_runs WHERE id='title-run'`).get(),
      release: e.sqlite.query(`SELECT source_session_id,evidence_json FROM knowledge_release_state WHERE id='release'`).get(),
      title: e.sqlite.query(`SELECT title_session FROM work_run_contribution WHERE run_id='title-run'`).get(),
      memberships: [count(e.sqlite, 'run_output_membership'), count(e.sqlite, 'work_window_sessions')],
    });
    const expected = {
      git: 0, raw: 0, served: 0,
      // A surviving child keeps its own start fact; the family read never names the deleted session.
      parent: { parent_session_id: S, parent_reason: 'resume', launch_parent_session_id: S },
      run: { session_ref: null, run_context: '{"execution":"direct"}', dispatch_spec: '{"params":{"mode":"owner"},"sessionDeleted":true}' },
      release: { source_session_id: null, evidence_json: '{"source":"session_start:commit:0"}' },
      title: { title_session: null }, memberships: countEvidence().memberships,
    };
    await acceptSessionDeletion(e.serverEnv, SCOPE, S, 'owner', NOW);
    await drainSessionDeletions(e.serverEnv, NOW);
    expect({ ...countEvidence(), ...await deletionProgress(e.db, SCOPE.projectId, S, NOW) }).toMatchObject({ ...expected, state: 'complete' });
    expect(e.sqlite.query('SELECT id FROM transcript_reread_jobs').all()).toEqual([{ id: shared.id }]);
    e.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,status,run_context)
      VALUES('proj_1','late-run','deletion-test','running',?)`, [JSON.stringify({ session_id: S, execution: 'direct' })]);
    expect(e.sqlite.query("SELECT run_context FROM agent_runs WHERE id='late-run'").get()).toEqual({ run_context: '{"execution":"direct"}' });
  } finally { e.sqlite.close(); }
});

test('the tombstone refuses queued work and deletion clears run payloads while an attempt is still live', async () => {
  const e = sqliteEnv(), scope = { projectId: 'proj_1' };
  const dead = 'dated-session', live = 'dated-session-live', now = Date.now();
  try {
    e.sqlite.run(`INSERT INTO projects(project_id,name,created_at) VALUES('another','Another project',0)`);
    e.sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES
      ('proj_1',?,'m','t',0,0),('proj_1',?,'m','t',0,0),('another',?,'m','t',0,0)`, [dead, live, dead]);
    e.sqlite.run(`INSERT INTO agents(id,name,source,enabled,created_at) VALUES('deletion-runner','a','built-in',1,0)`);
    const ctx = JSON.stringify({ session_id: dead, assignment: { handoff: 'private handoff' },
      materialRead: { sources: [{ turnKey: 'private prompt' }] }, learningRetry: { turns: [{ turnKey: 'private prompt' }] } });
    const queued = { id: 'queued', agentId: 'deletion-runner', task: 'title-summary', instruction: 'private title material',
      provider: null, model: null, heldBy: 'worker', queuedAt: now, dispatchSpec: JSON.stringify({ params: { session_id: dead } }), runContext: ctx } as const;
    expect(await recordQueued(e.db, scope, queued)).toBe(true);
    await ensureMember(e.db, 'mem_deletion_runtime', now, 'admin', 'Runtime');
    const runtime = await issueMemberToken(e.db, { memberId: 'mem_deletion_runtime', machineId: 'runtime' }, now);
    const pending = { ...queued, id: 'pending', dispatchedBy: runtime.tokenId, startedAt: now };
    expect(await recordDispatch(e.db, scope, pending)).toBe(true);
    e.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,origin,subject,status,run_context,session_ref,instruction,started_at)
      VALUES ('proj_1','ended','deletion-runner','extract-curate','automatic',?,'running',?,?,?,1),
      ('proj_1','active','deletion-runner','extract-curate','automatic',?,'running',?,?,?,1),
      ('proj_1','neighbor','deletion-runner','title-summary','manual',NULL,'running',?,?,?,1),
      ('another','same-id','deletion-runner','title-summary','manual',NULL,'running',?,?,?,1)`, [
      `session:${dead}`, ctx, dead, 'private handoff', `session:${dead}`, ctx, dead, 'private handoff',
      JSON.stringify({ session_id: live }), dead, 'live instruction', ctx, dead, 'different project instruction',
    ]);
    const interrupt = (run: string) => e.sqlite.run("UPDATE agent_runs SET status='skipped',error_code='run_interrupted',completed_at=? WHERE id=?", [now, run]);
    interrupt('ended');
    expect(count(e.sqlite, 'run_subject_interruptions')).toBe(1);

    const deadPlan = { key: 'private-plan', revision: 12, sessions: dead, evidence: ['pr:private'] };
    const livePlan = { key: 'live-plan', revision: 14, sessions: [live, true, dead], evidence: ['progress', false, `session:${live}`, `session:${dead}`] };
    const plan = (...plans: unknown[]) => ({ planCuration: { kind: 'plan-curation', plans } });
    const keptPlan = { ...livePlan, sessions: [live, true], evidence: ['progress', false, `session:${live}`] };
    const keptMaterial = { plan_id: livePlan.key, title: 'Live plan', opening: 'Live opening', evidence: [{ id: `session:${live}` }, { id: 'session:[deleted session]' }] };
    const prompt = (material: unknown[]) => planCurationPrompt(JSON.stringify(material, null, 1));
    const instruction = prompt([{ plan_id: deadPlan.key, title: 'Private title', opening: 'Private opening', evidence: ['pr:private'] },
      { ...keptMaterial, evidence: [{ id: `session:${live}` }, { id: `session:${dead}` }] }]);
    const context = JSON.stringify(plan(deadPlan, true, livePlan));
    e.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,run_context,instruction,started_at,completed_at)
      VALUES('proj_1','plans-inline','deletion-runner','curate-plans','completed',?,?,1,2),
      ('proj_1','plans-moved','deletion-runner','curate-plans','completed',?,NULL,1,2)`, [context, instruction, context]);
    const body = async (run: string, text: string, kind = 'instruction', item = 0) => {
      const key = await sha256Hex(text), size = new TextEncoder().encode(text).length;
      const physical = registerBlob(e.sqlite, { projectId: scope.projectId, key, size });
      if (await e.serverEnv.blobs.get(physical) === null) {
        await e.serverEnv.blobs.put(physical, new Response(text).body!);
      }
      e.sqlite.run(`INSERT INTO run_bodies(project_id,run_id,body_kind,item_id,key,size,moved_at)
        VALUES('proj_1',?,?,?,?,?,1)`, [run, kind, item, key, size]);
      return physical;
    };
    e.sqlite.run("UPDATE agent_runs SET instruction=NULL WHERE id='ended'");
    await body('ended', 'private handoff');
    const sharedPlanBody = await body('plans-moved', instruction);
    e.sqlite.run(`INSERT INTO agent_reports(id,project_id,run_id,agent_id,action,summary,details,audit,created_at) VALUES
      (1,'proj_1','ended','deletion-runner','captured','private report','private details',NULL,1),
      (2,'proj_1','neighbor','deletion-runner','captured','live report',NULL,NULL,1)`);
    await body('ended', 'private audit', 'report_audit', 1);
    await body('neighbor', instruction, 'report_details', 2);
    e.sqlite.run(`INSERT INTO knowledge_release_state(project_id,id,identity_key,namespace,record_id,source_session_id,state,confidence,checked_at,created_at)
      VALUES('proj_1','own','own','sessions',?,?,'released','high',1,1)`, [dead, dead]);

    await acceptSessionDeletion(e.serverEnv, scope, dead, 'owner', now);
    e.sqlite.run("UPDATE agent_runs SET run_context='{}',subject=NULL,session_ref=NULL,dispatch_spec=NULL WHERE id='ended'");
    const denied = await recordQueued(e.db, scope, { ...queued, id: 'new' }).catch(error => refused(error, RUN_SESSION_TOMBSTONED) ? 'tombstoned' : Promise.reject(error));
    expect(denied).toBe('tombstoned');
    const claim = await claimRun(e.db, scope, { ...queued, dryRun: false, harness: null, startedAt: now, dispatchedBy: null, id: 'attempt' },
      { taskName: 'title-summary', admission: { kind: 'capture' } }, now);
    expect(claim.claimed).toBe(false);
    expect((await claimRun(e.db, scope, { ...pending, instruction: null, dryRun: false, harness: null, runContext: null },
      { taskName: 'title-summary', admission: { kind: 'capture' }, dispatchedOnly: true }, now)).claimed).toBe(false);
    await drainQueue(e.serverEnv, now);
    const held = (id: string) => e.sqlite.query<{ status: string; instruction: string | null; context: string; session_ref: string | null }, [string]>(
      'SELECT status,instruction,run_context AS context,session_ref FROM agent_runs WHERE id=?').get(id)!;
    expect(held('queued')).toMatchObject({ status: 'skipped', instruction: null, context: '{"reason":"session_tombstoned"}' });
    const interrupted = spyOn(e.serverEnv.blobs, 'get').mockRejectedValueOnce(new Error('Object store interrupted'));
    try {
      for (let wake = 0; wake < 10; wake++) {
        if ((await advanceSessionDeletions(e.db, now, undefined, undefined, e.serverEnv.blobs)).failed === 1) break;
      }
      expect(held('plans-inline').instruction).toBe(prompt([keptMaterial]));
      expect(await deletionProgress(e.db, scope.projectId, dead, now)).toMatchObject({ state: 'running', failure: expect.any(Object) });
    } finally { interrupted.mockRestore(); }

    await drainSessionDeletions(e.serverEnv, now);
    expect(await deletionProgress(e.db, scope.projectId, dead, now)).toMatchObject({ state: 'complete' });
    expect(held('active')).toMatchObject({ status: 'running', instruction: null, context: '{}', session_ref: null });
    expect(held('neighbor')).toMatchObject({ instruction: 'live instruction', context: JSON.stringify({ session_id: live }), session_ref: null });
    expect(held('same-id')).toMatchObject({ instruction: 'different project instruction', context: ctx, session_ref: dead });
    expect(JSON.parse(held('plans-moved').context)).toEqual(plan(true, keptPlan));
    expect(held('plans-moved').instruction).toBe(prompt([keptMaterial]));
    expect(['run_bodies', 'knowledge_release_state', 'run_subject_interruptions'].map(table => count(e.sqlite, table))).toEqual([1, 0, 0]);
    await drainObjectReleases(e.serverEnv, now);
    expect(await e.serverEnv.blobs.get(sharedPlanBody)).not.toBeNull();
    e.sqlite.run(`INSERT INTO agent_reports(id,project_id,run_id,agent_id,action,summary,details,audit,created_at) VALUES
      (3,'proj_1','active','deletion-runner','captured','late report','late details','late audit',2)`);
    expect(e.sqlite.query('SELECT action,summary,details,audit FROM agent_reports ORDER BY id').all()).toEqual([
      { action: 'captured', summary: '', details: null, audit: null }, { action: 'captured', summary: 'live report', details: null, audit: null },
      { action: 'captured', summary: '', details: null, audit: null },
    ]);

    e.sqlite.run(`UPDATE agent_runs SET run_context=?,instruction='private handoff',subject=? WHERE id='active'`, [ctx, `session:${dead}`]);
    e.sqlite.run(`UPDATE agent_runs SET run_context=json_set(run_context,'$.materialRead',json(?)) WHERE id='active'`,
      [JSON.stringify({ sources: [{ turnKey: 'late prompt' }] })]);
    interrupt('active');
    expect(held('active')).toMatchObject({ instruction: null, context: '{}', session_ref: null });
    expect(count(e.sqlite, 'run_subject_interruptions')).toBe(0);
  } finally { e.sqlite.close(); }
});
