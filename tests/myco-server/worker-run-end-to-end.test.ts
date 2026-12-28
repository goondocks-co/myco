import { RUN_CLOSE_ARTIFACT_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { UNSIGNED_APP } from './helpers/github-app.js';
import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { EXTRACTION_RULES } from '@myco-server-worker/core/extraction-rules.js';
import { queuePrePauseExtraction, claimPrePauseExtraction } from './helpers/held-extraction.js';
import { issueMemberToken } from './helpers/member-token.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { MAX_REPOSITORY_HISTORY_DEPTH, WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
/**
 * A worker's run, from the claim to the work it owed: it does its task over its own credential, reaches no other tool,
 * and reads as completed only when what it owed is there.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { dispatchTask as currentDispatch, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { HARNESS_MEMBER_ID, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { MASKED_SERVER_VALUE, SERVER_VALUE } from '../helpers/secret-corpus.js';
import { expectRunRefusal } from '../helpers/run-refusal.js';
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

/**
 * A worker sees a harness end its turn. That is a fact about the harness, not
 * about the task: a harness that never called the Deployment at all ends its
 * turn exactly as one that did the work does, and taking the worker's word for
 * it records a green run that did nothing.
 */
describe('what a worker reporting `completed` actually closes', () => {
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

  it('stores a run\'s report with this server\'s secrets masked', async () => {
    const r = await rig();
    const run = await r.claimedTitling(NOW + 1);
    r.e.env.SESSION_SECRET = SERVER_VALUE;
    await r.asRun(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: RUN_SKIP_ACTION, summary: SERVER_VALUE, details: SERVER_VALUE });
    expect(r.e.sqlite.query('SELECT summary, details FROM agent_reports WHERE run_id = ?').get(run.id)).toEqual({ summary: MASKED_SERVER_VALUE, details: MASKED_SERVER_VALUE });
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
