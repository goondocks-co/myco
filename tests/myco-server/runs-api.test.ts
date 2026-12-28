import { indexFixture } from './helpers/vector-index.js';
import { runRouteFixture } from './helpers/run-routes.js';
import { shapeRunError } from '@goondocks/myco-shared/run-text';
import { runErrorCode } from '@myco-server-worker/core/reader-codes.js';
/**
 * The run control plane over HTTP, through the deployed entry.
 *
 * `runs.test.ts` proves the store's atomicity directly. This proves the surface
 * the agent actually calls: that the compare-and-swap survives being split into
 * a read and a guarded write across two requests, which is the only form
 * `mutateState` can take once its caller is in another process.
 */
import { describe, expect, it } from 'bun:test';
import { memberPost, sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV } from './helpers/owner.js';
import { issueMemberToken } from './helpers/member-token.js';
import worker from '@myco-server-worker/index.js';

import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';

const AGENT = 'agent_1';

const harness = () => runRouteFixture(AGENT);

describe('server-owned run refusal codes', () => {
  for (const code of ['parse', 'invalid_field', 'project_mismatch']) {
    it(`does not accept a client's forged ${code} refusal sentence`, async () => {
      const f = await harness();
      await f.post('/runs/claim', { id: 'forged', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
      expect(await f.post('/runs/update', { runId: 'forged', update: { status: 'failed', error: `the server refused run control (${code})` } }))
        .toMatchObject({ persisted: true, applied: true });
      const row = f.sqlite.query('SELECT error, error_code FROM agent_runs WHERE id = ?').get('forged');
      expect(row).toEqual({ error: shapeRunError(`the server refused run control (${code})`, null), error_code: 'agent_failed' });
      expect(runErrorCode(`the server refused run control (${code})`)).toBe('run_failed');
    });
  }
});

describe('POST /runs/claim', () => {

  it('bounds embedding claim text, excludes controls, and refuses other tasks', async () => {
    const { post, sqlite } = await harness();
    for (const [i, model] of ['', 42, 'm'.repeat(1025), 'model\u0000name', 'model\u007fname', 'model\u0085name'].entries()) {
      expect(await post('/runs/claim', { id: `invalid_embedding_${i}`, agentId: AGENT, task: 'embedding-reconcile', captureDriven: true, model }))
        .toMatchObject({ persisted: false, code: 'parse' });
    }
    expect(await post('/runs/claim', { id: 'ordinary', agentId: AGENT, task: 'title-summary', capability: 'cortex', model: 'custom model' }))
      .toMatchObject({ persisted: false, code: 'run_scope' });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE status = 'running'").get()).toEqual({ n: 0 });
    sqlite.close();
  });

  it('claims per project: the same task in another Project is not blocked', async () => {
    const { post, sqlite } = await harness();
    sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_2', 'proj_2', ?)`).run(Date.now());
    sqlite.query(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_2', 'cortex', 1, ?, 'test')`).run(Date.now());
    await post('/runs/claim', { id: 'r1', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    const other = await post('/runs/claim', { id: 'r2', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' }, 'proj_2');
    expect(other).toEqual({ persisted: true, claimed: true, runId: 'r2' });
  });
});

describe('run lifecycle over HTTP', () => {

  it('keeps the ending a run already carries, whichever ending landed first', async () => {
    const { post, sqlite } = await harness();
    await post('/runs/claim', { id: 'r1', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    expect((await post('/runs/report', { runId: 'r1', agentId: AGENT, action: 'embedding', summary: 'index checked' }), await post('/runs/update', { runId: 'r1', update: { status: 'completed', completed_at: 42 } }))).toEqual({ persisted: true, changed: 1, applied: true });
    // The close releases the container, the container answers the release with an
    // ending of its own, and both writes are open at once. The row keeps the first.
    expect(await post('/runs/update', { runId: 'r1', update: { status: 'failed', completed_at: 43, error: 'the runtime was replaced while the run was in flight' } }))
      .toEqual({ persisted: true, changed: 0, applied: false, reason: 'terminal' });
    expect(sqlite.query(`SELECT status, completed_at c, error FROM agent_runs WHERE id = 'r1'`).get())
      .toEqual({ status: 'completed', c: 42, error: null });

    await post('/runs/claim', { id: 'r2', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    expect(await post('/runs/update', { runId: 'r2', update: { status: 'failed', completed_at: 50, error: 'the harness stopped: error (crashed; exit code 1)' } })).toEqual({ persisted: true, changed: 1, applied: true });
    expect((await post('/runs/report', { runId: 'r2', agentId: AGENT, action: 'embedding', summary: 'index checked' }), await post('/runs/update', { runId: 'r2', update: { status: 'completed', completed_at: 51 } })))
      .toEqual({ persisted: true, changed: 0, applied: false, reason: 'terminal' });
    expect(sqlite.query(`SELECT status, error FROM agent_runs WHERE id = 'r2'`).get()).toEqual({ status: 'failed', error: 'the harness stopped: error (crashed; exit code 1)' });
  });

  it('refuses accounting writes after the run credential is released', async () => {
    const { post, sqlite } = await harness();
    await post('/runs/claim', { id: 'r1', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    (await post('/runs/report', { runId: 'r1', agentId: AGENT, action: 'embedding', summary: 'index checked' }), await post('/runs/update', { runId: 'r1', update: { status: 'completed', completed_at: 42 } }));
    expect(await post('/runs/update', { runId: 'r1', update: { tokens_used: 99, cost_usd: 1 } })).toEqual({ error: 'unauthorized' });
    expect(sqlite.query(`SELECT status, tokens_used t FROM agent_runs WHERE id = 'r1'`).get()).toEqual({ status: 'completed', t: null });
  });
});

describe('the run routes no 2.0 path sends', () => {
  it('refuses every update column no runtime sets, and a claim that carries an instruction, with field_retired', async () => {
    const { post, sqlite } = await harness();
    await post('/runs/claim', { id: 'r1', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    for (const column of ['actions_taken', 'run_context', 'checkpoints', 'session_ref', 'instruction', 'execution_overrides', 'task', 'harness', 'provider', 'model', 'resumable', 'resume_status', 'resume_mode', 'resumed_at', 'resume_attempts', 'dry_run', 'reasoning_level']) {
      const answered = await post('/runs/update', { runId: 'r1', update: { [column]: 'x' } });
      expect({ column, code: answered.code }).toEqual({ column, code: 'field_retired' });
    }
    expect(await post('/runs/claim', { id: 'r2', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex', instruction: 'do it' })).toMatchObject({ persisted: false, code: 'field_retired' });
    expect(sqlite.query(`SELECT COUNT(*) c FROM agent_runs WHERE id = 'r2' AND status = 'running'`).get()).toEqual({ c: 0 });
  });
});

describe('POST /runs/update at a terminal status from the dispatched runtime', () => {
  async function dispatchedRun() {
    const fixture = sqliteEnv();
    const now = Date.now();
    fixture.sqlite.query(`INSERT OR IGNORE INTO members (id, label, created_at, revoked_at) VALUES ('mem_harness', 'harness runtime', ?, NULL)`).run(now);
    fixture.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`).run(now);
    fixture.sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, now);
    fixture.sqlite.query(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'cortex', 1, ?, 'test')`).run(now);
    const minted = await issueMemberToken(fixture.db, { memberId: 'mem_harness', machineId: 'harness' }, now);
    const env = { ...fixture.env, ...OWNER_ENV, VECTORIZE: indexFixture(), AI: { run: async () => ({ data: [[1, 0]] }) } };
    const post = async (token: string, path: string, body: unknown): Promise<Record<string, unknown>> =>
      await (await worker.fetch(memberPost(token, body, path), env)).json() as Record<string, unknown>;
    const credRevokedAt = (tokenId: string): unknown => (fixture.sqlite.query(`SELECT revoked_at r FROM member_credentials WHERE id = ?`).get(tokenId) as { r: unknown }).r;
    // The runtime member claims only a run the server dispatched under its credential: the dispatch record comes first.
    const dispatch = async (runId: string, credential: { tokenId: string }) => {
      const recorded = await recordDispatch(fixture.db, { projectId: 'proj_1' }, { id: runId, agentId: AGENT, task: 'embedding-reconcile', provider: null, model: null, runContext: null, dispatchedBy: credential.tokenId, startedAt: now });
      if (recorded) fixture.sqlite.query(`INSERT INTO agent_reports(project_id,run_id,agent_id,action,summary,created_at) VALUES('proj_1',?,?,'embedding','index checked',?)`).run(runId, AGENT, Date.now());
      return recorded;
    };
    const run = (runId: string) => fixture.sqlite.query(`SELECT status, dispatched_by AS dispatchedBy FROM agent_runs WHERE id = ?`).get(runId) as { status: string; dispatchedBy: string | null } | null;
    return { ...fixture, env, minted, post, credRevokedAt, dispatch, run };
  }

  it('refuses another run credential changing error-only accounting on a sibling run', async () => {
    const f = await dispatchedRun();
    const sibling = await issueMemberToken(f.db, { memberId: 'mem_harness', machineId: 'harness' }, Date.now());
    await f.dispatch('own-run', f.minted);
    await f.dispatch('sibling-run', sibling);
    expect(await f.post(f.minted.token, '/runs/update', { runId: 'sibling-run', update: { error: 'the server refused run control (parse)' } }))
      .toMatchObject({ persisted: false, code: 'no_run' });
    expect(f.sqlite.query('SELECT error, error_code FROM agent_runs WHERE id = ?').get('sibling-run')).toEqual({ error: null, error_code: null });
  });

  it('keeps issued receipts across overlapping routes and resolves the receipt the runtime returns', async () => {
    const f = await dispatchedRun();
    await f.dispatch('refusal-overlap', f.minted);
    const claim = () => f.post(f.minted.token, '/runs/claim', { id: 'refusal-overlap', agentId: '', task: 'embedding-reconcile', capability: 'cortex' });
    const first = await claim();
    const [again, second, accepted] = await Promise.all([
      claim(),
      f.post(f.minted.token, '/runs/update', { runId: 'refusal-overlap', update: { cost_source: 'not a name' } }),
      f.post(f.minted.token, '/runs/update', { runId: 'refusal-overlap', update: { tokens_used: 5 } }),
    ]);
    expect({ ...first }).toMatchObject({ persisted: false, code: 'parse', refusalId: expect.any(String) });
    expect(again.refusalId).toBe(first.refusalId);
    expect({ ...second }).toMatchObject({ persisted: false, code: 'invalid_field', refusalId: expect.any(String) });
    expect(second.refusalId).not.toBe(first.refusalId);
    expect(accepted).toMatchObject({ persisted: true, applied: true });
    expect(await f.post(f.minted.token, '/runs/update', { runId: 'refusal-overlap', refusalId: first.refusalId,
      update: { status: 'failed', error: 'the server refused run control (invalid_field)' } })).toMatchObject({ persisted: true, applied: true });
    expect(f.sqlite.query('SELECT error_code FROM agent_runs WHERE id = ?').get('refusal-overlap')).toEqual({ error_code: 'parse' });
  });

  it('does not accept an invented receipt even after it issued another refusal', async () => {
    const f = await dispatchedRun();
    await f.dispatch('refusal-forged-receipt', f.minted);
    expect(await f.post(f.minted.token, '/runs/claim', { id: 'refusal-forged-receipt', agentId: '', task: 'embedding-reconcile', capability: 'cortex' }))
      .toMatchObject({ persisted: false, code: 'parse' });
    expect(await f.post(f.minted.token, '/runs/update', { runId: 'refusal-forged-receipt', refusalId: crypto.randomUUID(),
      update: { status: 'failed', error: 'the server refused run control (parse)' } })).toMatchObject({ persisted: true, applied: true });
    expect(f.sqlite.query('SELECT error_code FROM agent_runs WHERE id = ?').get('refusal-forged-receipt')).toEqual({ error_code: 'agent_failed' });
  });

  it('revokes its own credential at a terminal status, and admits no further write on it', async () => {
    const { env, minted, post, credRevokedAt, dispatch } = await dispatchedRun();
    await dispatch('run_t1', minted);
    const claim = await post(minted.token, '/runs/claim', { id: 'run_t1', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    expect(claim.claimed).toBe(true);

    const progress = await post(minted.token, '/runs/update', { runId: 'run_t1', update: { tokens_used: 5 } });
    expect({ persisted: progress.persisted, changed: progress.changed, revoked: credRevokedAt(minted.tokenId) }).toEqual({ persisted: true, changed: 1, revoked: null });

    const terminal = await post(minted.token, '/runs/update', { runId: 'run_t1', update: { status: 'completed', completed_at: Date.now() } });
    expect({ persisted: terminal.persisted, changed: terminal.changed }).toEqual({ persisted: true, changed: 1 });
    expect(typeof credRevokedAt(minted.tokenId)).toBe('number');

    const after = await worker.fetch(memberPost(minted.token, { runId: 'run_t1', update: { tokens_used: 6 } }, '/runs/update'), env);
    expect(after.status).toBe(401);
  });

  it('refuses member claims and terminal writes without revoking their credential', async () => {
    const { db, post, credRevokedAt } = await dispatchedRun();
    const member = await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const claim = await post(member.token, '/runs/claim', { id: 'run_t4', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    expect(claim).toEqual({ error: 'unauthorized' });
    const terminal = await post(member.token, '/runs/update', { runId: 'run_t4', update: { status: 'failed', completed_at: Date.now() } });
    expect(terminal).toEqual({ error: 'unauthorized' });
    expect(credRevokedAt(member.tokenId)).toBe(null);
  });

  it('holds the release until an update actually lands: a terminal status for a run outside the Project changes nothing', async () => {
    const { minted, post, credRevokedAt } = await dispatchedRun();
    const miss = await post(minted.token, '/runs/update', { runId: 'run_ghost', update: { status: 'completed' } });
    expect({ persisted: miss.persisted, changed: miss.changed, revoked: credRevokedAt(minted.tokenId) }).toEqual({ persisted: false, changed: undefined, revoked: null });
  });
});

it('judges a late harness error on the run update route after its accepted report', async () => {
  const f = await harness();
  try {
    await f.post('/runs/claim', { id: 'late_error', agentId: AGENT, task: 'embedding-reconcile', capability: 'cortex' });
    f.sqlite.run("UPDATE agent_runs SET run_context='7' WHERE id='late_error'");
    expect(await f.post('/runs/report', { runId: 'late_error', agentId: AGENT, action: 'embedding', summary: 'index checked' })).toMatchObject({ recorded: true });
    expect(await f.post('/runs/update', { runId: 'late_error', update: { status: 'failed', completed_at: 42, error: 'the harness stopped: error (crashed; exit code 1)' } })).toMatchObject({ persisted: true, changed: 1, applied: true });
    const row = f.sqlite.query('SELECT status,error,run_context FROM agent_runs WHERE id=?').get('late_error') as { status: string; error: string | null; run_context: string };
    expect(row).toMatchObject({ status: 'completed', error: null });
    expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_runs').get()).toEqual({ n: 1 });
    expect(JSON.parse(row.run_context)).toMatchObject({ unparsedRunContext: '7', endedNote: 'the agent session ended with an error after the work was done' });
    expect(JSON.parse(JSON.parse(row.run_context).harnessStop)).toMatchObject({ code: 'crashed', exitCode: 1 });
  } finally { f.sqlite.close(); }
});
