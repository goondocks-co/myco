import { RUN_CLOSE_ARTIFACT_ERROR, RUN_CLOSE_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { UNSIGNED_APP } from './helpers/github-app.js';
import { expectRunRefusal } from '../helpers/run-refusal.js';
import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { EXTRACTION_RULES } from '@myco-server-worker/core/extraction-rules.js';
import { queuePrePauseExtraction, claimPrePauseExtraction } from './helpers/held-extraction.js';
import { issueMemberToken } from './helpers/member-token.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { MAX_REPOSITORY_HISTORY_DEPTH, WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
/**
 * A worker's run, from the claim to the work it owed.
 *
 * The claim and the lease are held elsewhere; what this holds is that a run a
 * worker took can actually do its task. Both of these fail the moment a
 * worker-claimed run reaches the harness without the context its dispatch
 * decided, which is invisible to any test that seeds that context by hand:
 *
 * - a titling run reads its own session's material and writes its title, both
 *   over the run's own credential, which the session and mode on the run's
 *   context are what make possible;
 * - an extraction run reads its page, writes under its own credential, and is
 *   held to the mark it landed rather than to its report.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { dispatchTask as currentDispatch, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { HARNESS_MEMBER_ID, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { EXTRACTION_REPORT_ACTION, RUN_SKIP_ACTION, runCloseRefusal, SEEDING_REPORT_ACTION, TITLING_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { RUN_TOOL_EVENT } from '@myco-server-worker/db/runs/evidence.js';
import { EXTRACTION_TASK, SEEDING_TASK } from '@myco-server-worker/core/task-catalogue.js';
import { AGENT_LINE_MAX_CHARS } from '@myco-server-worker/core/injection.js';
import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { titleSession } from '@myco-server-worker/core/titling.js';
import { insertFixtureEvents, publishFixture, memberHeaders, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { verifyWorkerOutcome } from '../helpers/worker-smoke-evidence.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';

const claimNextRun = claimPrePauseExtraction;
const dispatchTask = (...args: Parameters<typeof currentDispatch>) =>
  args[1] === EXTRACTION_TASK ? queuePrePauseExtraction(args[0],args[2],args[3],args[4]) : currentDispatch(...args);

const NOW = 4_000_000_000_000;
const ORIGIN = 'https://s';
const OFFERED = [offeredHarness('claude-code')];

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  Object.assign(e.env, UNSIGNED_APP);
  turnOnGatedCapabilities(e.sqlite);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  await ensureMember(e.db, 'mem_worker', NOW, 'admin', 'a worker');
  const workerCredential = await runnerCredential(e.db, 'm1', NOW);
  const workerToken = workerCredential.tokenId;
  const reader = await issueMemberToken(e.db, { memberId: 'mem_worker', machineId: 'm1' }, NOW);
  const attempt = (runId: string) => (e.sqlite.query('SELECT dispatched_by AS id FROM agent_runs WHERE project_id = ? AND id = ?').get('proj_1', runId) as { id: string } | null)?.id;
  const verifyOutcome = async (runId: string) => {
    const client = new Client({ name: 'worker-smoke-test', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        requestInit: { headers: memberHeaders(reader.token, { [PROJECT_HEADER]: 'proj_1' }) },
        fetch: (input, init) => worker.fetch(new Request(input, init), e.env),
      }));
      return await verifyWorkerOutcome(client, 'proj_1', runId);
    } finally { await client.close(); }
  };
  /** A tool call over a run's own credential, as the harness child makes it. */
  const asRun = async (token: string, name: string, input: Record<string, unknown>) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: memberHeaders(token, { [PROJECT_HEADER]: 'proj_1' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }),
    }), e.env);
    const body = await res.json() as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
    if (body.error !== undefined) return { failed: body.error.message };
    return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
  };
  /** The row a worker's outcome left behind. */
  const outcome = (runId: string) =>
    e.sqlite.query(`SELECT status, error FROM agent_runs WHERE id = ?`).get(runId) as { status: string; error: string | null };
  /** Every call a run made back, as the Deployment recorded it. */
  const calls = (runId: string) =>
    e.sqlite.query(`SELECT tool_name AS tool, outcome FROM agent_run_events WHERE run_id = ? AND event_type = ? ORDER BY id`)
      .all(runId, RUN_TOOL_EVENT) as Array<{ tool: string; outcome: string }>;
  /** A titling run a worker has claimed, for the session this rig seeds. */
  const claimedTitling = async (now: number) => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES ('proj_1', 's1', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [NOW - 10_000, NOW, NOW - 10_000, NOW]);
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s1' AS session_id,'p1' AS prompt_id,'e1' AS event_id,'add a retry to the runner' AS text,'user' AS origin,'h1' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [NOW - 5000, NOW - 5000, NOW - 5000]);
    await publishFixture(e);
    const asked = await titleSession(e.serverEnv, { projectId: 'proj_1', sessionId: 's1', now, origin: ORIGIN });
    expect(asked.outcome).toBe('queued');
    const claimed = await claimNextRun(e.serverEnv, { principal: runnerWorker(workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: now + 1 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) throw new Error('the titling run was not claimed');
    return claimed.run;
  };
  /** An owner's re-title run a worker has claimed, over a session that already carries a title. */
  const claimedRetitle = async (now: number) => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at, title, summary) VALUES ('proj_1', 's2', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?, 'A title an earlier run wrote', 'And its summary.')`, [NOW - 10_000, NOW, NOW - 10_000, NOW]);
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s2' AS session_id,'p2' AS prompt_id,'e2' AS event_id,'rename the thing' AS text,'user' AS origin,'h2' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [NOW - 5000, NOW - 5000, NOW - 5000]);
    await publishFixture(e);
    const asked = await titleSession(e.serverEnv, { projectId: 'proj_1', sessionId: 's2', now, origin: ORIGIN }, { mode: 'owner', by: 'mem_worker' });
    expect(asked.outcome).toBe('queued');
    const claimed = await claimNextRun(e.serverEnv, { principal: runnerWorker(workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: now + 1 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) throw new Error('the re-title run was not claimed');
    return claimed.run;
  };
  /** The worker's own report that the harness ended its turn. */
  const workerEnds = (runId: string, status: 'completed' | 'failed', now: number, error?: string) =>
    endLeasedRun(e.serverEnv, { principal: runnerWorker(workerToken, 'm1'), now }, { projectId: 'proj_1', runId, attemptId: attempt(runId), status, ...(error === undefined ? {} : { error }) });
  /** A session with one carded turn learning has not covered, eligible now. */
  const learningDue = (sessionId: string, promptId: string) => {
    e.sqlite.run(`INSERT OR IGNORE INTO learning_sessions (project_id, session_id) VALUES ('proj_1', ?)`, [sessionId]);
    e.sqlite.run(`INSERT INTO turn_cards (project_id, session_id, turn_key, state, records, input_hash, card, signal, created_at, carded_at)
      VALUES ('proj_1', ?, ?, 'carded', ?, 'h', 'asked: why the claim retries', 'high', ?, ?)
      ON CONFLICT (project_id, session_id, turn_key) DO UPDATE SET state = 'carded', records = excluded.records, input_hash = excluded.input_hash,
        card = excluded.card, signal = excluded.signal, carded_at = excluded.carded_at, settle_at = NULL, due_at = NULL`, [sessionId, promptId, JSON.stringify([['prompt', promptId]]), NOW, NOW]);
    e.sqlite.run(`UPDATE learning_sessions SET init_state = 'ready', pending_cards = 0, due_cards = 1, eligible_at = ?, source_activity_at = ? WHERE project_id = 'proj_1' AND session_id = ?`, [NOW - 1, NOW, sessionId]);
  };
  return { e, workerToken, asRun, outcome, calls, claimedTitling, claimedRetitle, workerEnds, verifyOutcome, learningDue };
}

describe('a titling run a worker claimed', () => {
  it('reads its own session\'s material and writes its title, over the run\'s own credential', async () => {
    const r = await rig();
    // The Deployment asks for a title the way a session's end does, and a worker takes it.
    const run = await r.claimedTitling(NOW + 1);
    expect(run.task).toBe('title-summary');
    expect(run.profile).toEqual({ tier: 'low', model: 'haiku', effort: 'low', sources: { tier: 'task', model: 'default' } });

    // The run's own credential reaches its session, which only the session and
    // mode on the run's context make possible.
    const material = await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material', project: 'proj_1' });
    expect(material.session_id).toBe('s1');
    expect(material.material).toContain('add a retry to the runner');

    const written = await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', project: 'proj_1', title: 'Add a retry to the runner', summary: 'The runner gained a retry around its one flaky call.' });
    expect(written).toEqual({ session_id: 's1', written: true });
    expect(r.e.sqlite.query(`SELECT title, summary FROM sessions WHERE session_id = 's1'`).get())
      .toEqual({ title: 'Add a retry to the runner', summary: 'The runner gained a retry around its one flaky call.' });
  });
});

describe('the context a claimed run carries', () => {
  it('is the one the dispatch decided: the task\'s budget and the hash the server filed it under', async () => {
    const r = await rig();
    await settingsWriter(r.e.db).setLeaf('agent.scheduled_tasks_enabled', true, 'mem_worker', NOW);
    r.learningDue('s9', 'p9');
    r.e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
       VALUES ('proj_1', 'run_x', 'myco-agent', ?, 'queued', ?, 'worker', ?, ?, 'read the prompts')`,
      [EXTRACTION_TASK, NOW, JSON.stringify({ serverUrl: ORIGIN, actor: 'deployment', timeoutSeconds: 900 }), JSON.stringify({ timeoutSeconds: 900, input_hash: 'a'.repeat(64), counts: { page: 20 } })],
    );
    const claimed = await claimNextRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 1 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;

    // What the dispatch decided survives the claim: the run's own budget, and a
    // hash the SERVER filed the ask under rather than one a harness reports.
    const context = JSON.parse((r.e.sqlite.query(`SELECT run_context AS c FROM agent_runs WHERE id = 'run_x'`).get() as { c: string }).c) as Record<string, unknown>;
    expect(context.timeoutSeconds).toBe(900);
    expect(typeof context.input_hash).toBe('string');
    expect((context.input_hash as string).length).toBe(64);
    expect(context.counts).toEqual(expect.any(Object));
  });
});

/**
 * A worker sees a harness end its turn. That is a fact about the harness, not
 * about the task: a harness that never called the Deployment at all ends its
 * turn exactly as one that did the work does, and taking the worker's word for
 * it records a green run that did nothing.
 */
describe('what a worker reporting `completed` actually closes', () => {
  it('records a titling run whose session has no title as failed, naming what it owed', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);

    // The harness ended its turn without ever calling back.
    expect(r.calls(run.id)).toEqual([]);
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'failed' });
    expect(r.outcome(run.id)).toEqual({ status: 'failed', error: RUN_CLOSE_ERROR });
  });

  it('records a titling run that reported but wrote no title as failed on the row it owed', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);

    expect(await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'nothing to do' }))
      .toMatchObject({ recorded: true });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'failed' });
    expect(r.outcome(run.id)).toEqual({ status: 'failed', error: RUN_CLOSE_ARTIFACT_ERROR });
    await expect(r.verifyOutcome(run.id)).rejects.toThrow();
    r.e.sqlite.run('UPDATE agent_runs SET status = ? WHERE id = ?', ['completed', run.id]);
    await expect(r.verifyOutcome(run.id)).rejects.toThrow('The run left no task artifact');
  });

  it('records what cut a run short beside the artifact it owed, where the worker saw calls fail before the turn ended', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'could not read the session' });
    const note = '2 calls failed or were refused: myco_run_sessions (failed) ×2; the turn ended right after the last of them';
    expect(await r.workerEnds(run.id, 'completed', NOW + 3, note)).toEqual({ ended: true, status: 'failed' });
    expect(r.outcome(run.id)).toEqual({ status: 'failed', error: `${RUN_CLOSE_ARTIFACT_ERROR}: ${note}` });
  });

  it('keeps no error on a run that closed, whatever calls failed along the way', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);
    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material' });
    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'Add a retry to the runner', summary: 'The runner gained a retry around its one flaky call.' });
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'titled one session' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3, 'a call failed or was refused: Bash (outside the run\'s grant)')).toEqual({ ended: true, status: 'completed' });
    expect(r.outcome(run.id)).toEqual({ status: 'completed', error: null });
  });

  it('completes a titling run that wrote the title under its own credential', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);

    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material' });
    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'Add a retry to the runner', summary: 'The runner gained a retry around its one flaky call.' });
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'titled one session' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'completed' });
    expect(r.outcome(run.id)).toEqual({ status: 'completed', error: null });
    expect(await r.verifyOutcome(run.id)).toMatchObject({ task: 'title-summary', outcome: 'write', title: 'Add a retry to the runner' });
  });

  it('refuses a report under an action the task\'s close rule cannot hear, naming the ones it can, and records nothing', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);
    const refused = await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'title', summary: 'wrote the title' });
    expectRunRefusal(refused, `a title-summary run closes with action "${TITLING_REPORT_ACTION}" or "${RUN_SKIP_ACTION}"`, { tool: 'myco_run', op: 'report' });
    expect(r.e.sqlite.query(`SELECT COUNT(*) AS n FROM agent_reports WHERE run_id = ?`).get(run.id)).toEqual({ n: 0 });
    // A retry under an accepted action lands. The skip is still the model's word:
    // the session carries no title, so the server does not agree and the run fails on its artifact.
    expect(await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: RUN_SKIP_ACTION, summary: 'nothing to do' })).toEqual({ recorded: true, action: RUN_SKIP_ACTION });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'failed' });
    expect(r.outcome(run.id)).toEqual({ status: 'failed', error: RUN_CLOSE_ARTIFACT_ERROR });
  });

  it('lets a titling skip close only where a title stands, which is the one case the write was refused for', async () => {
    const r = await rig();
    const run = await r.claimedRetitle(NOW + 1);
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: RUN_SKIP_ACTION, summary: 'a title stands' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'completed' });
    expect(await r.verifyOutcome(run.id)).toMatchObject({ outcome: 'skip', title: 'A title an earlier run wrote' });
  });

  it('holds a learning pass to the slice it completed: a report alone fails, its own completion completes', async () => {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'vault_evolution', 1, ?, 'test')`, [NOW]);
    r.e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES ('proj_1', 's3', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [NOW - 10_000, NOW, NOW - 10_000, NOW]);
    insertFixtureEvents(r.e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s3' AS session_id,'p3' AS prompt_id,'e3' AS event_id,'why does the runner retry the claim twice' AS text,'user' AS origin,'h3' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [NOW - 5000, NOW - 5000, NOW - 5000]);
    insertFixtureEvents(r.e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'response','cli',json_object('responseId',response_id,'promptId',prompt_id,'text',text),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'resp3' AS response_id,'s3' AS session_id,'p3' AS prompt_id,'e3r' AS event_id,'The lease renewal re-claims it; wrap only the claim call.' AS text,'hr3' AS content_hash,? AS created_at,'tok_1' AS token_id,? AS received_at)`, [NOW - 4000, NOW - 4000]);
    await publishFixture(r.e);
    r.learningDue('s3', 'p3');
    const asked = await dispatchTask(r.e.serverEnv, EXTRACTION_TASK, 'proj_1', { serverUrl: ORIGIN, actor: 'mem_worker' }, NOW);
    expect(asked).toMatchObject({ dispatched: true, queued: true });
    r.e.sqlite.run(`UPDATE schema_meta SET value = ? WHERE key = 'ledger_enabled_at'`, [String(NOW + 1)]);
    const claimed = await claimNextRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 1 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    const run = claimed.run;
    expect(run.task).toBe(EXTRACTION_TASK);
    expect(run.instructions).toBe(EXTRACTION_RULES);
    expect(r.e.sqlite.query('SELECT queued_at AS queuedAt FROM agent_runs WHERE id = ?').get(run.id)).toEqual({ queuedAt: NOW });

    expect(await r.asRun(run.runToken, 'myco_run_learning', { op: 'material' })).toMatchObject({ session_id: 's3', cards: [{ turn_key: 'p3' }] });

    // The report alone is the model's word; the run owed the mark.
    expect(await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: EXTRACTION_REPORT_ACTION, summary: 'read one prompt', details: '{"prompts":1,"created":0}' })).toMatchObject({ recorded: true });
    expect(await runCloseRefusal(r.e.db, { projectId: 'proj_1' }, (await getRun(r.e.db, { projectId: 'proj_1' }, run.id))!)).toBe(RUN_CLOSE_ARTIFACT_ERROR);

    // A spore written under the run's credential names the run as its author.
    const line = 'Wrap only the claim call in the retry: the lease renewal re-claims a run another worker holds.';
    const saved = await r.asRun(run.runToken, 'myco_spores', { op: 'save', type: 'gotcha', content: `${line}\n\nThe renewal path is idempotent on the worker that holds the lease and a re-claim on any other.`, tags: ['runner', 'lease'], agent_line: `  ${line}  `, session_id: 's3' });
    expect(saved.id).toEqual(expect.any(String));
    // The spore names the run as its author, and carries the agent line the run gave it, as one line.
    expect(r.e.sqlite.query(`SELECT author, agent_line AS agentLine FROM spores WHERE id = ?`).get(saved.id as string)).toEqual({ author: run.id, agentLine: line });
    // A line past the bound the injection renders is refused whole, and no spore lands.
    expect(await r.asRun(run.runToken, 'myco_spores', { op: 'save', type: 'gotcha', content: 'x', agent_line: 'y'.repeat(AGENT_LINE_MAX_CHARS + 1) })).toMatchObject({ ok: false });
    expect(r.e.sqlite.query(`SELECT COUNT(*) AS n FROM spores WHERE author = ?`).get(run.id)).toEqual({ n: 1 });

    // Another run's completion in the same Project is not this run's work.
    r.e.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', 'run_other', 'myco-agent', ?, 'completed', ?)`, [EXTRACTION_TASK, NOW - 100]);
    r.e.sqlite.run(`INSERT INTO agent_run_events (project_id, run_id, phase_name, event_type, tool_name, outcome, duration_ms, payload, recorded_at) VALUES ('proj_1', 'run_other', NULL, 'run_write', 'myco_run_learning', 'written', NULL, '{"op":"complete"}', ?)`, [NOW - 100]);
    expect(await runCloseRefusal(r.e.db, { projectId: 'proj_1' }, (await getRun(r.e.db, { projectId: 'proj_1' }, run.id))!)).toBe(RUN_CLOSE_ARTIFACT_ERROR);

    // The completion is the landed write the close rule reads, and it acknowledges the slice's prompts.
    expect(await r.asRun(run.runToken, 'myco_run_learning', { op: 'complete', handoff: '' })).toEqual({ completed: true, covered: 1 });
    expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM extraction_acks WHERE run_id=?').get(run.id)).toEqual({n:1});
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'completed' });
    expect(r.outcome(run.id)).toEqual({ status: 'completed', error: null });
    expect(await r.verifyOutcome(run.id)).toMatchObject({ task: 'extract-curate', outcome: 'write', spores: [saved.id] });
  });

  it('limits seeding to spores and a report, refusing managed rules writes', async () => {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'vault_evolution', 1, ?, 'test')`, [NOW]);
    r.e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [NOW]);
    r.e.sqlite.run(`INSERT OR REPLACE INTO project_repositories (project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by) VALUES ('proj_1','rev_1','https://github.com/goondocks-co/myco','main',1296269,41,?,'mem_x')`, [NOW]);
    expect(await dispatchTask(r.e.serverEnv, SEEDING_TASK, 'proj_1', { serverUrl: ORIGIN, actor: 'mem_worker' }, NOW)).toMatchObject({ dispatched: true, queued: true });
    const claimed = await claimNextRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 1 });
    expect(claimed.claimed).toBe(true);
    if (!claimed.claimed) return;
    const run = claimed.run;
    expect(run.repository).toMatchObject({ historyDepth: MAX_REPOSITORY_HISTORY_DEPTH });
    expect(run.repository).not.toHaveProperty('credential');
    expect(run.instruction).not.toContain('agents_block');
    expect(run.instruction).not.toContain('Compose the managed guidance block');
    const block = '## Myco\nSearch `myco_search` before a design decision.';
    expect(await r.asRun(run.runToken, 'myco_run', { op: 'agents_block', block })).toEqual({ failed: 'Unknown tool: myco_run' });
    expect(r.e.sqlite.query(`SELECT COUNT(*) AS n FROM agent_state WHERE key = 'agents_block'`).get()).toEqual({ n: 0 });

    // The report alone closes nothing, and a spore another run authored is not this run's.
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: SEEDING_REPORT_ACTION, summary: 'seeded', details: '{"spores":0}' });
    r.e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, importance, author, created_at, embedded) VALUES ('proj_1', 'sp_other', 'myco-agent', 'gotcha', 'active', 'x', 5, 'run_other', ?, 0)`, [NOW]);
    expect(await runCloseRefusal(r.e.db, { projectId: 'proj_1' }, (await getRun(r.e.db, { projectId: 'proj_1' }, run.id))!)).toBe(RUN_CLOSE_ARTIFACT_ERROR);
    await r.asRun(run.runToken, 'myco_spores', { op: 'save', type: 'architecture', content: 'One server product, two front doors.', agent_line: 'Both front doors share one core: change core/, never a platform adapter alone.' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'completed' });
  });

  it('completes seeding from its own spores and report, and rejects an unsupported skip', async () => {
    const r = await rig();
    const queue = (id: string, at: number) => r.e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
       VALUES ('proj_1', ?, 'myco-agent', ?, 'queued', ?, 'worker', ?, ?, NULL)`,
      [id, SEEDING_TASK, at, JSON.stringify({ serverUrl: ORIGIN, actor: 'deployment', timeoutSeconds: 3600 }), JSON.stringify({ timeoutSeconds: 3600 })],
    );
    r.e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [NOW]);
    r.e.sqlite.run(`INSERT OR REPLACE INTO project_repositories (project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by) VALUES ('proj_1','rev_1','https://github.com/goondocks-co/myco','main',1296269,41,?,'mem_x')`, [NOW]);
    queue('run_seed_a', NOW);
    const a = await claimNextRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 1 });
    if (!a.claimed) throw new Error('not claimed');
    await r.asRun(a.run.runToken, 'myco_spores', { op: 'save', type: 'architecture', content: 'One core.', agent_line: 'One core, two doors.' });
    await r.asRun(a.run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: SEEDING_REPORT_ACTION, summary: 'seeded' });
    expect(await r.workerEnds(a.run.id, 'completed', NOW + 2)).toEqual({ ended: true, status: 'completed' });
    expect(r.outcome(a.run.id)).toEqual({ status: 'completed', error: null });
    expect((await r.verifyOutcome(a.run.id)).spores).toHaveLength(1);
    queue('run_seed_b', NOW + 3);
    const b = await claimNextRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 4 });
    if (!b.claimed) throw new Error('not claimed');
    // A skip over a Project with one spore is the model's word; the server reads it unseeded.
    await r.asRun(b.run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: RUN_SKIP_ACTION, summary: 'already seeded' });
    expect(await r.workerEnds(b.run.id, 'completed', NOW + 5)).toEqual({ ended: true, status: 'failed' });
  });

  it('refuses managed rules writes through the extraction run surface', async () => {
    const r = await rig();
    r.e.sqlite.run(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'vault_evolution', 1, ?, 'test')`, [NOW]);
    r.learningDue('s9', 'p9');
    await dispatchTask(r.e.serverEnv, EXTRACTION_TASK, 'proj_1', { serverUrl: ORIGIN, actor: 'mem_worker' }, NOW);
    const claimed = await claimNextRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 1 });
    if (!claimed.claimed) throw new Error('not claimed');
    expect(await r.asRun(claimed.run.runToken, 'myco_run', { op: 'agents_block', block: 'Generated rule' })).toEqual({ failed: 'Unknown tool: myco_run' });
    expect(r.e.sqlite.query(`SELECT COUNT(*) AS n FROM agent_state WHERE key = 'agents_block'`).get()).toEqual({ n: 0 });
    expect(await r.asRun(claimed.run.runToken, 'myco_run', { op: 'state_set', key: 'cursor_note', value: 'fine' })).toEqual({ key: 'cursor_note', applied: true });
  });

  it('refuses extraction skip while retaining marked-write completion', async () => {
    const r = await rig();
    r.learningDue('s9', 'p9');
    await dispatchTask(r.e.serverEnv, EXTRACTION_TASK, 'proj_1', {serverUrl:ORIGIN,actor:'mem_worker'}, NOW);
    const claimed = await claimNextRun(r.e.serverEnv, {principal:runnerWorker(r.workerToken,'m1'),harnesses:OFFERED,capabilities:WORKER_CAPABILITIES,now:NOW+1});
    if (!claimed.claimed) throw new Error('held extraction fixture was not claimed');
    expectRunRefusal(await r.asRun(claimed.run.runToken,'myco_run',{op:'report',audit:RUN_AUDIT,action:RUN_SKIP_ACTION,summary:'nothing to read'}), 'a extract-curate run closes with action "extract"', { tool: 'myco_run', op: 'report' });
    expect(await r.workerEnds(claimed.run.id,'completed',NOW+3)).toEqual({ended:true,status:'failed'});
    expect(r.outcome(claimed.run.id)).toEqual({status:'failed',error:RUN_CLOSE_ERROR});
  });

  it('keeps a worker\'s own failure as the coded failure it reported, and codes a worker\'s words again', async () => {
    for (const [error, kept] of [
      ['the harness stopped: error (login_missing; exit code 1)', 'the harness stopped: error (login_missing; exit code 1)'],
      ['the harness answered 401 Unauthorized', 'the worker reported a failure (login_missing)'],
    ] as const) {
      const r = await rig();
      const run = await r.claimedTitling(NOW + 1);
      expect(await endLeasedRun(r.e.serverEnv, { principal: runnerWorker(r.workerToken, 'm1'), now: NOW + 3 }, { projectId: 'proj_1', runId: run.id, attemptId: run.attemptId, status: 'failed', error }))
        .toEqual({ ended: true, status: 'failed' });
      expect(r.outcome(run.id)).toEqual({ status: 'failed', error: kept });
    }
  });
});

/**
 * The only part of a run the Deployment observes directly is the calls the run
 * makes back to it. A run that made none is the case worth being able to read.
 */
describe('the record of what a run called', () => {
  it('names every call a run made under its own credential, and records nothing for a refused one', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);

    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material' });
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'read it' });
    // A tool this task never declared is off the run's surface, and a credential
    // may not turn a call it is not admitted to make into a row.
    await r.asRun(run.runToken, 'myco_spores', { op: 'save', title: 'x', content: 'y' });

    expect(r.calls(run.id).map((c) => `${c.tool} ${c.outcome}`))
      .toEqual(['myco_run_sessions success', 'myco_run success']);

    // The same record is what a person opening the run reads.
    const detail = await getRunDetail(r.e.db, { projectId: 'proj_1' }, run.id, Date.now(), 'mem_viewer');
    expect(detail?.toolCalls.map((c) => `${c.tool} ${c.op ?? ''}`))
      .toEqual(['myco_run_sessions material', 'myco_run report']);
  });

  it('reads a run whose harness never called the Deployment as having called nothing', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);
    await r.workerEnds(run.id, 'completed', NOW + 3);

    const detail = await getRunDetail(r.e.db, { projectId: 'proj_1' }, run.id, Date.now(), 'mem_viewer');
    expect({ status: detail?.run.status, calls: detail?.toolCalls, error: detail?.run.error })
      .toEqual({ status: 'failed', calls: [], error: RUN_CLOSE_ERROR });
  });
});

/**
 * A title standing on a session is not proof THIS run wrote it.
 *
 * An owner may re-title any session, titled or not, and that write goes over
 * whatever is there; a session may also carry a title with no claim stamp at
 * all. A rule that asked only whether the session has a title would pass a run
 * that filed its report, called nothing, and left an earlier run's title
 * standing — the same defect one re-title later.
 */
describe('whose title a titling run is held to', () => {
  it('fails an owner\'s re-title that reported over a titled session and wrote nothing', async () => {
    const r = await rig();
    const run = await r.claimedRetitle(NOW + 1);

    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'looked at it' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'failed' });
    expect(r.outcome(run.id)).toEqual({ status: 'failed', error: RUN_CLOSE_ARTIFACT_ERROR });
    // The title the earlier run wrote is untouched, which is the whole point:
    // the row looks titled and the run still did nothing.
    expect(r.e.sqlite.query(`SELECT title FROM sessions WHERE session_id = 's2'`).get())
      .toEqual({ title: 'A title an earlier run wrote' });
  });

  it('completes an owner\'s re-title that actually wrote over the title that stood', async () => {
    const r = await rig();
    const run = await r.claimedRetitle(NOW + 1);

    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material' });
    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'What the session really did', summary: 'A truer summary of the same work.' });
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 're-titled it' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'completed' });
    expect(r.e.sqlite.query(`SELECT title FROM sessions WHERE session_id = 's2'`).get())
      .toEqual({ title: 'What the session really did' });
  });

  it('fails a claim-mode run whose write took nothing because a title already stood', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);
    // A title lands between the dispatch and the run's own write, so the run's
    // `claim` write takes nothing while answering that it ran.
    r.e.sqlite.run(`UPDATE sessions SET title = 'A title that arrived first', summary = 's' WHERE session_id = 's1'`);

    await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material' });
    expect(await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'What this run would have written', summary: 'Its own summary of the work.' }))
      .toEqual({ session_id: 's1', written: false });
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'summary', summary: 'tried' });
    expect(await r.workerEnds(run.id, 'completed', NOW + 3)).toEqual({ ended: true, status: 'failed' });
    expect(r.outcome(run.id)).toEqual({ status: 'failed', error: RUN_CLOSE_ARTIFACT_ERROR });
  });
});

describe('a harness error after the task evidence', () => {
  for (const evidence of ['complete', 'missing artifact', 'missing report', 'missing audit', 'error before report'] as const) {
    it(`keeps the outcome honest: ${evidence}`, async () => {
      const r = await rig();
      try {
        const run = await r.claimedTitling(NOW + 1);
        if (evidence !== 'missing artifact') {
          await r.asRun(run.runToken, 'myco_run_sessions', { op: 'material' });
          expect(await r.asRun(run.runToken, 'myco_run_sessions', { op: 'title', title: 'The work is done', summary: 'Recorded.' })).toMatchObject({ written: true });
        }
        if (evidence !== 'missing report' && evidence !== 'error before report') {
          expect(await r.asRun(run.runToken, 'myco_run', { op: 'report', action: 'summary', summary: 'Done', ...(evidence === 'missing audit' ? {} : { audit: RUN_AUDIT }) })).toMatchObject(evidence === 'missing audit' ? { ok: false } : { recorded: true });
        }
        if (evidence === 'complete') {
          expect(await r.asRun(run.runToken, 'myco_run', {})).not.toMatchObject({ recorded: true });
          expect(await r.asRun(run.runToken, 'myco_run', { op: 'report', action: 'summary', summary: 'Done', audit: RUN_AUDIT })).toMatchObject({ recorded: true });
        }
        const logged: string[] = [];
        const originalLog = console.log;
        let ended;
        console.log = (line: string) => { logged.push(line); };
        try { ended = await r.workerEnds(run.id, 'failed', NOW + 3, 'the harness stopped: error (crashed; exit code 3; signal SIGTERM)'); }
        finally { console.log = originalLog; }
        const lateEvents = logged.map(line => JSON.parse(line)).filter(event => event.kind === 'run_late_harness_error');
        expect(lateEvents).toEqual(evidence === 'complete' ? [{ kind: 'run_late_harness_error', runId: run.id, projectId: 'proj_1', task: 'title-summary', code: 'crashed' }] : []);
        expect(ended).toEqual({ ended: true, status: evidence === 'complete' ? 'completed' : 'failed' });
        expect(r.outcome(run.id).status).toBe(evidence === 'complete' ? 'completed' : 'failed');
        if (evidence === 'complete') {
          const detail = await getRunDetail(r.e.db, { projectId: 'proj_1' }, run.id, NOW + 4, 'mem_worker');
          expect(detail?.run).toMatchObject({ error: null, endedNote: 'the agent session ended with an error after the work was done', harnessStop: { code: 'crashed', exitCode: 3, signal: 'SIGTERM' } });
        }
        if (evidence === 'missing artifact') expect(r.outcome(run.id).error).toContain(RUN_CLOSE_ARTIFACT_ERROR);
        if (evidence === 'error before report') {
          expect(await r.asRun(run.runToken, 'myco_run', { op: 'report', action: 'summary', summary: 'Too late', audit: RUN_AUDIT })).not.toMatchObject({ recorded: true });
          expect(r.outcome(run.id).status).toBe('failed');
        }
      } finally { r.e.sqlite.close(); }
    });
  }
});

it('keeps an unruled leased task failed after a harness error, without a completion note', async () => {
  const r = await rig();
  try {
    const run = await r.claimedTitling(NOW + 1);
    r.e.sqlite.run("UPDATE agent_runs SET task='legacy-unknown' WHERE id=?", [run.id]);
    expect(await r.workerEnds(run.id, 'failed', NOW + 3, 'the harness stopped: error (harness_error)')).toEqual({ ended: true, status: 'failed' });
    const detail = await getRunDetail(r.e.db, { projectId: 'proj_1' }, run.id, NOW + 4, 'mem_worker');
    expect(detail?.run.status).toBe('failed');
    expect(detail?.run.endedNote).toBeUndefined();
  } finally { r.e.sqlite.close(); }
});
