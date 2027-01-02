import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { SERVER_VALUE, MASKED_SERVER_VALUE } from '../helpers/secret-corpus.js';
import { backfillTitles } from '@myco-server-worker/core/titling.js';
import { runStaleSweep } from '@myco-server-worker/core/jobs-run.js';
import { CompletionUnavailable, DIRECT_TITLE_BUDGET_MS, DIRECT_TITLE_SETTLEMENT_MS, COMPLETION_ATTEMPTS } from '@myco-server-worker/core/completion/provider.js';
import { SESSION_END_SETTLE_MS, TITLING_MAX_ATTEMPTS } from '@myco-server-worker/constants.js';
import type { CompletionProvider } from '@myco-server-worker/core/completion/provider.js';
import { singleTurnMaterial } from '@myco-server-worker/content/single-turn-material.js';
/**
 * The titling gate: one harness dispatch per ended session, queued for a worker
 * to claim, with the queued row carrying the whole launch the dispatch asked for
 * and no credential at all, and nothing of the Deployment's secrets in telemetry.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import {
  titleSession,
} from '@myco-server-worker/core/titling.js';
import { OWNER_TITLING_WINDOW_MS } from '@myco-server-worker/db/sessions/title-work.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { insertFixtureEvents, publishFixture, sqliteEnv, withHarness } from './helpers/fixtures.js';
import { failingStatement } from './helpers/store-faults.js';

const NOW = 1_700_000_000_000;
const ORIGIN = 'https://deployment.example';
const WRAP_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const KEY = 'sk-ant-TEST-SECRET-VALUE-9f3b';

interface Launch { runId: string; timeoutSeconds: number; envVars: Record<string, string> }

function harness(opts: { bound?: boolean; refuse?: boolean } = {}) {
  const e = sqliteEnv();
  const launches: Launch[] = [];
  const sealed = serverEnvFromBindings({ ...e.env, SECRET_WRAP_KEY: { get: async () => WRAP_KEY } } as never);
  const env: ServerEnv = opts.bound === false ? sealed : withHarness(() => sealed, {
    launch: async (spec) => { if (opts.refuse) throw new Error('the runtime refused the launch'); launches.push(spec); },
  });
  const setting = (leaf: string, value: unknown) =>
    e.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, ?, 'mem_1')`, [leaf, JSON.stringify(value), NOW]);
  const session = (id: string, over: { endedAt?: number | null; agent?: string; branch?: string; project?: string } = {}) =>
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at)
                  VALUES (?, ?, 'm1', 'tok_1', ?, ?, ?, ?, ?, ?)`, [over.project ?? 'proj_1', id, NOW - 10_000, NOW, over.agent ?? 'claude-code', over.branch ?? 'main', NOW - 10_000, over.endedAt === undefined ? NOW : over.endedAt]);
  const prompt = (session: string, id: string, text: string | null, at: number, origin = 'user') =>
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS session_id,? AS prompt_id,? AS event_id,? AS text,? AS origin,? AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [session, id, `e_${id}`, text, origin, `h_${id}`, at, at, at]);
  const response = (session: string, promptId: string, id: string, text: string | null, at: number) =>
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'response','cli',json_object('responseId',response_id,'promptId',prompt_id,'text',text),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS session_id,? AS response_id,? AS prompt_id,? AS event_id,? AS text,? AS content_hash,? AS created_at,'tok_1' AS token_id,? AS received_at)`, [session, id, promptId, `e_${id}`, text, `h_${id}`, at, at]);
  const row = (id: string) => e.sqlite.query(`SELECT title, summary, titled_at, titled_by FROM sessions WHERE session_id = ?`).get(id) as { title: string | null; summary: string | null; titled_at: number | null; titled_by: string | null };
  const RUN_COLUMNS = `id, status, task, run_context, dispatch_spec, held_by, dispatched_by, agent_id, provider, model, error`;
  type RunRow = { id: string; status: string; task: string; run_context: string | null; dispatch_spec: string | null; held_by: string | null; dispatched_by: string | null; agent_id: string; provider: string | null; model: string | null; error: string | null };
  const runRow = (id: string) => e.sqlite.query(`SELECT ${RUN_COLUMNS} FROM agent_runs WHERE id = ?`).get(id) as RunRow | null;
  const runRows = () => e.sqlite.query(`SELECT ${RUN_COLUMNS} FROM agent_runs ORDER BY COALESCE(queued_at, started_at), id`).all() as RunRow[];
  const secrets = deploymentSecretStore(env.db, env.wrappingKey);
  // Queued events publish before titling reads the catalog.
  const convert = () => publishFixture({ sqlite: e.sqlite, serverEnv: env }, NOW);
  const title = async (id: string, now = NOW) => { await convert(); return titleSession(env, { projectId: 'proj_1', sessionId: id, now, origin: ORIGIN }); };
  const ask = async (id: string, now = NOW) => { await convert(); return titleSession(env, { projectId: 'proj_1', sessionId: id, now, origin: ORIGIN }, { mode: 'owner', by: 'mem_asker' }); };
  return { ...e, env, launches, setting, session, prompt, response, row, runRow, runRows, secrets, title, ask, convert };
}

/** The same Deployment with the queue's own write refused, so a dispatch that has spent a claim fails after it. */
const queueRefusing = (env: ServerEnv) => {
  const fault = failingStatement(env.db, 'runs.queueRecordWrite', { error: () => new Error('the queue refused the write') });
  return { env: { ...env, db: fault.store }, failures: fault.failures };
};

const logged: string[] = [];
const originalLog = console.log;
beforeEach(() => { logged.length = 0; console.log = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); }; });
afterEach(() => { console.log = originalLog; });

const seedAnthropic = async (h: ReturnType<typeof harness>, key = KEY) => {
  await h.secrets.put('anthropic', key, 'mem_1', NOW);
};
const untouched = { title: null, summary: null, titled_at: null, titled_by: null };

describe('titleSession', () => {
  it('makes one attempt per session even when two ends race, none for a session that has not ended, and one run each for two sessions ending together', async () => {
    const h = harness();
    await seedAnthropic(h);
    h.session('s1');
    h.prompt('s1', 'p1', 'hello', NOW - 9000);
    h.session('open', { endedAt: null });
    h.prompt('open', 'p2', 'hello', NOW - 9000);
    await h.convert();
    const [a, b] = await Promise.all([h.title('s1'), h.title('s1')]);
    expect([a.outcome, b.outcome].sort()).toEqual(['already', 'queued']);
    expect(h.runRows()).toHaveLength(1);
    expect((await h.title('open')).outcome).toBe('already');
    expect(h.runRows()).toHaveLength(1);

    h.session('s2');
    h.prompt('s2', 'p3', 'hello', NOW - 9000);
    h.session('s3');
    h.prompt('s3', 'p4', 'hello', NOW - 9000);
    await h.convert();
    const [c, d] = await Promise.all([h.title('s2'), h.title('s3')]);
    expect([c.outcome, d.outcome]).toEqual(['queued', 'queued']);
    expect(h.runRows()).toHaveLength(3);
    expect(new Set(h.runRows().map((r) => r.id)).size).toBe(3);
  });

  it('reaches no runtime at all, gives the claim back when the queue refuses the write, and resolves rather than rejecting', async () => {
    const h = harness({ refuse: true });
    await seedAnthropic(h);
    h.session('s1');
    h.prompt('s1', 'p1', 'hello', NOW - 9000);
    // The runtime bound here refuses every launch. A titling dispatch attempts none, and queues past it.
    expect((await h.title('s1')).outcome).toBe('queued');
    expect(h.launches).toHaveLength(0);
    expect(h.runRows().map((r) => ({ status: r.status, error: r.error }))).toEqual([{ status: 'queued', error: null }]);

    // A claim the dispatch then cannot spend comes back: the stamp an owner's claim replaced is whole again, and an owner may ask afresh.
    h.session('s2');
    h.sqlite.run(`UPDATE sessions SET titled_at = ?, titled_by = 'mem_earlier' WHERE session_id = 's2'`, [NOW - 60_000]);
    h.prompt('s2', 'p2', 'hello', NOW - 9000);
    const refusing = queueRefusing(h.env);
    await h.convert();
    expect((await titleSession(refusing.env, { projectId: 'proj_1', sessionId: 's2', now: NOW + OWNER_TITLING_WINDOW_MS, origin: ORIGIN }, { mode: 'owner', by: 'mem_asker' })).outcome).toBe('error');
    expect(refusing.failures()).toBeGreaterThan(0);
    expect(h.row('s2')).toEqual({ ...untouched, titled_at: NOW - 60_000, titled_by: 'mem_earlier' });

    // The session's own attempt is untouched by the same refusal, and stays open.
    h.session('s3');
    h.prompt('s3', 'p3', 'hello', NOW - 9000);
    await h.convert();
    expect((await titleSession(refusing.env, { projectId: 'proj_1', sessionId: 's3', now: NOW, origin: ORIGIN })).outcome).toBe('error');
    expect(h.row('s3')).toEqual(untouched);
    expect(logged.filter((l) => l.includes('session_title_failed'))).toHaveLength(2);

    const broken = { ...h.env, db: { prepare: () => { throw new Error('store detached'); } } as never };
    expect((await titleSession(broken, { projectId: 'proj_1', sessionId: 's1', now: NOW, origin: ORIGIN })).outcome).toBe('error');
    expect(logged.some((l) => l.includes('"outcome":"error"'))).toBe(true);
    expect(logged.join('\n')).not.toContain(KEY);
  });
});

describe('direct session titles', () => {
  const answer = { title: 'Shipped bounded session titles', summary: 'Built direct session titling. Verified title and summary persistence.' };
  function direct(complete: CompletionProvider['complete'], opening = 'Read docs/task.md and do it.') {
    const h = harness({ bound: false });
    const pending: Promise<void>[] = [];
    h.env.completionProvider = async () => ({ model: '@cf/openai/gpt-oss-20b', price: { input: 0.2, output: 0.3 }, complete });
    h.env.afterResponse = work => { pending.push(work()); };
    h.session('direct');
    h.prompt('direct', 'opening', opening, NOW - 8000);
    return { ...h, settle: () => Promise.all(pending) };
  }

  it('masks a configured secret in the stored direct title', async () => {
    const h = direct(async () => ({ text: JSON.stringify({ ...answer, title: 'Reviewed ' + SERVER_VALUE }), usage: null }));
    h.env.wrappingKey = wrappingKeyFromText(async () => undefined, 'test', undefined, { SESSION_SECRET: SERVER_VALUE });
    try {
      await h.title('direct');
      await h.settle();
      expect(h.row('direct').title).toBe('Reviewed ' + MASKED_SERVER_VALUE);
    } finally { h.sqlite.close(); }
  });

  it('settles a direct run interrupted by maintenance and titles the session on a later wake', async () => {
    const entered = Promise.withResolvers<void>(), answerReady = Promise.withResolvers<void>();
    const h = direct(async () => {
      entered.resolve();
      await answerReady.promise;
      return { text: JSON.stringify(answer), usage: null };
    });
    const work: Promise<void>[] = [];
    h.env.afterResponse = (run) => { work.push(run()); };
    try {
      const interrupted = await h.title('direct');
      await entered.promise;
      h.sqlite.run("INSERT INTO schema_meta VALUES ('maintenance_claim', '{}')");
      answerReady.resolve();
      await expect(work.shift()).rejects.toThrow('maintenance_claim');
      expect(h.row('direct').title).toBeNull();
      expect(h.runRow(interrupted.runId!)?.status).toBe('running');
      h.sqlite.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
      const recoveredAt = NOW + DIRECT_TITLE_BUDGET_MS + DIRECT_TITLE_SETTLEMENT_MS + 1;
      await runStaleSweep(h.env, recoveredAt);
      expect(h.runRow(interrupted.runId!)?.status).toBe('skipped');
      expect(await backfillTitles(h.env, recoveredAt + OWNER_TITLING_WINDOW_MS, 'active')).toBe(1);
      await Promise.all(work);
      expect(h.row('direct')).toMatchObject(answer);
    } finally { h.sqlite.close(); }
  });

  it('bounds repeated failures over ticks and titles a healthy session behind failing ones', async () => {
    let calls = 0;
    const h = direct(async request => {
      calls++;
      return { text: request.messages[1]!.content.includes('poison') ? '{}' : JSON.stringify(answer), usage: { input: 40, output: 10 } };
    });
    for (let i = 0; i < 5; i++) { h.session('poison-' + i, { endedAt: NOW + i + 1 }); h.prompt('poison-' + i, 'bad-' + i, 'poison', NOW - 100); }
    await h.convert();
    for (const at of [NOW + 10, NOW + 61_010, NOW + OWNER_TITLING_WINDOW_MS + 61_010, NOW + 2 * OWNER_TITLING_WINDOW_MS + 122_010]) {
      await backfillTitles(h.env, at, 'active'); await h.settle();
    }
    expect(h.row('direct')).toMatchObject(answer);
    const attempts = h.sqlite.query('SELECT titling_attempts FROM sessions WHERE session_id=?').get('poison-0') as { titling_attempts: number };
    expect(attempts.titling_attempts).toBe(TITLING_MAX_ATTEMPTS);
    expect(calls).toBeLessThanOrEqual(5 * TITLING_MAX_ATTEMPTS * COMPLETION_ATTEMPTS + 1);
    const spent = calls;
    await backfillTitles(h.env, NOW + 4 * OWNER_TITLING_WINDOW_MS, 'active'); await h.settle();
    expect(calls).toBe(spent);
    h.sqlite.close();
  });

  it.each([['that has ended', 'ended'], ['at work, which sends something every minute', 'working'], ['resumed every minute, which ends again each time', 'resumed']])('gives back an attempt the provider failed, waits longer after each fault, and titles the session once the provider answers: one %s', async (_, state) => {
    let down = true, calls = 0;
    const h = direct(async () => {
      calls++;
      if (down) throw new CompletionUnavailable('timeout');
      return { text: JSON.stringify(answer), usage: { input: 40, output: 10 } };
    });
    if (state === 'working') h.sqlite.run('UPDATE sessions SET ended_at=NULL,first_received_at=? WHERE session_id=?', [NOW - 3_600_000, 'direct']);
    await h.convert();
    const tickAt = async (at: number) => {
      if (state !== 'ended') h.sqlite.run('UPDATE sessions SET last_received_at=? WHERE session_id=?', [at - SESSION_END_SETTLE_MS, 'direct']);
      if (state === 'resumed') h.sqlite.run('UPDATE sessions SET ended_at=? WHERE session_id=?', [at - SESSION_END_SETTLE_MS, 'direct']);
      await backfillTitles(h.env, at, 'active');
      await h.settle();
    };
    const attempts = () => (h.sqlite.query('SELECT titling_attempts FROM sessions WHERE session_id=?').get('direct') as { titling_attempts: number }).titling_attempts;
    const MINUTE = 60_000;
    for (let tick = 0; tick < 40; tick++) await tickAt(NOW + 10 + MINUTE * tick);
    // Forty minutes of outage: far more than three tries, each later than the last, and none of them spent.
    expect(calls).toBeGreaterThan(TITLING_MAX_ATTEMPTS);
    expect(calls).toBeLessThan(40 * MINUTE / OWNER_TITLING_WINDOW_MS);
    expect(h.runRows().every(run => run.status === 'failed' && run.error === 'completion_timeout')).toBe(true);
    expect(attempts()).toBe(0);
    expect(h.row('direct')).toEqual(untouched);
    down = false;
    for (let tick = 40; tick < 130; tick++) await tickAt(NOW + 10 + MINUTE * tick);
    expect(h.row('direct')).toMatchObject(answer);
    expect(attempts()).toBe(0);
    h.sqlite.close();
  });

  it('refreshes a continued session once quiet and writes an ended session through its final turn', async () => {
    const instructions: string[] = [];
    const h = direct(async request => {
      instructions.push(request.messages.map(message => message.content).join('\n'));
      return { text: JSON.stringify(answer), usage: { input: 100, output: 20 } };
    });
    h.sqlite.run("UPDATE sessions SET ended_at=NULL WHERE session_id='direct'");
    h.sqlite.run("UPDATE events SET payload=json_set(payload,'$.origin','agent_dispatch') WHERE kind='prompt'");
    await h.ask('direct'); await h.settle();
    const coverage = () => h.sqlite.query("SELECT title_through_turn_key AS turn FROM sessions WHERE session_id='direct'").get() as { turn: string };
    expect(coverage().turn).toBe('opening');
    h.prompt('direct', 'relayed', 'Relayed message', NOW - 1500, 'system'); h.response('direct', 'relayed', 'relayed-reply', 'Earlier harness work done', NOW - 1450); h.prompt('direct', 'ping', 'Ping', NOW - 1400, 'system');
    h.prompt('direct', 'finished', 'Complete the implementation', NOW - 1000, 'agent_dispatch');
    h.response('direct', 'finished', 'result', 'Committed three changes and verified all checks.', NOW - 500);
    h.sqlite.run("UPDATE sessions SET last_received_at=? WHERE session_id='direct'", [NOW]);
    await h.convert();
    expect(await backfillTitles(h.env, NOW + 1000, 'idle')).toBe(0);
    const quiet = NOW + 3 * 3_600_000;
    expect(await backfillTitles(h.env, quiet, 'idle')).toBe(1);
    await h.settle();
    expect(coverage().turn).toBe('finished');
    expect(instructions.at(-1)).toContain('[Agent closing reply] Earlier harness work done');
    expect(await backfillTitles(h.env, quiet + 1000, 'idle')).toBe(0);
    h.response('direct', 'finished', 'final', 'All work is committed.', quiet + 3000);
    h.sqlite.run("UPDATE sessions SET ended_at=?,last_received_at=? WHERE session_id='direct'", [quiet + 4000, quiet + 4000]);
    await h.convert();
    expect(await backfillTitles(h.env, quiet + 60_000, 'idle')).toBe(1);
    await h.settle();
    expect(coverage().turn).toBe('finished');
    expect(instructions.at(-1)).toContain('All work is committed.');
    expect(instructions.at(-1)).toContain('Recorded person turns: 0');
    h.sqlite.close();
  });

  it('does not send archived project material to a provider', async () => {
    let calls = 0;
    const h = direct(async () => { calls++; return { text: JSON.stringify(answer), usage: null }; });
    h.sqlite.run('UPDATE projects SET archived_at=? WHERE project_id=?', [NOW, 'proj_1']);
    expect((await h.title('direct')).outcome).toBe('error');
    await h.settle();
    expect(calls).toBe(0);
    expect(h.runRows()).toEqual([]);
    h.sqlite.close();
  });

  it.each([['Read @docs/task.md.', 'docs/task.md']])('uses captured reads for %s, with head, tail and closing replies', async (opening, file) => {
    const h = direct(async () => ({ text: JSON.stringify(answer), usage: null }), opening);
    insertFixtureEvents(h.sqlite, "INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) VALUES('proj_1','read-task','direct','tok_1','tool.use','cli',?,'hash',?,?)",
      [JSON.stringify({ toolCallId: 'read-task', promptId: 'opening', toolName: 'Read', input: { file_path: `/work/${file}` }, output: 'Build direct session titles with bounded calls.', success: true }), NOW - 7900, NOW - 7900]);
    for (const [id, toolName, input] of [['shell', 'Bash', { command: 'env | head' }], ['unrelated', 'Read', { file_path: '/work/docs/other-task.md' }]] as const) {
      insertFixtureEvents(h.sqlite, "INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) VALUES('proj_1',?,'direct','tok_1','tool.use','cli',?,'hash',?,?)",
        [id, JSON.stringify({ toolCallId: id, promptId: 'opening', toolName, input, output: 'DO NOT SEND UNRELATED OUTPUT', success: true }), NOW - 7950, NOW - 7950]);
    }
    for (let i = 0; i < 14; i++) {
      h.prompt('direct', 'turn-' + i, 'Human requirement ' + i, NOW - 7000 + i * 10);
      h.response('direct', 'turn-' + i, 'early-' + i, 'I will investigate.', NOW - 6999 + i * 10);
      h.response('direct', 'turn-' + i, 'closing-' + i, 'Completed requirement ' + i, NOW - 6998 + i * 10);
      if (i === 7) h.prompt('direct', 'middle-notice', 'Recorded harness notice', NOW - 6997 + i * 10, 'system');
    }
    h.prompt('direct', 'notice', 'Later harness message', NOW - 2, 'system');
    h.response('direct', 'notice', 'closing-notice', 'Finished after the message\n\n<oai-mem-citation>\n<rollout_ids>\n01a2\n</rollout_ids>\n</oai-mem-citation>', NOW - 1);
    h.sqlite.run("UPDATE sessions SET agent='codex' WHERE session_id='direct'");
    await h.convert();
    const material = await singleTurnMaterial(h.env, 'proj_1', 'direct');
    expect(material.text).not.toContain('rollout_ids');
    h.session('one'); h.prompt('one', 'only', 'Review the change', NOW - 9);
    h.response('one', 'only', 'report', `Still reviewing. ${'x'.repeat(5000)} VERDICT: done. ${'y'.repeat(900)}`, NOW - 8);
    await h.convert();
    expect((await singleTurnMaterial(h.env, 'proj_1', 'one')).text).toContain('VERDICT: done.');
    expect(material.text).toContain('Human requirement 13');
    expect(material.text).toContain('\n[Agent closing reply] Completed requirement 13');
    expect(material.text).toContain('\n[Middle turn; System] Recorded harness notice');
    expect(material.text).toContain('Build direct session titles');
    expect(material.text).toContain('\n[System] Later harness message\n[Agent closing reply] Finished after the message');
    expect(material.text).not.toContain('DO NOT SEND UNRELATED OUTPUT');
    expect(material.text.length).toBeLessThanOrEqual(10000);
    h.sqlite.close();
  });
});
