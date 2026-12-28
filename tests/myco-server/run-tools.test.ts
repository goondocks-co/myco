import { SERVER_VALUE, MASKED_SERVER_VALUE } from '../helpers/secret-corpus.js';
import { toolReply } from '../helpers/served-answer.js';
import { expectRunRefusal } from '../helpers/run-refusal.js';

import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';

import { recordServedPrompts } from '@myco-server-worker/db/runs/served.js';

import { estimateKey } from '@myco-server-worker/core/budget-estimates.js';
/**
 * The run-only tool surface: what a run calls that a member and a grant cannot.
 *
 * Two things are held here that no other suite can. That the two surfaces do
 * not overlap — a member or a grant naming a run-only tool is told it does not
 * exist — and that the read discipline the deleted `/runs/*` routes carried
 * (previews, a full-read budget, body truncation, digest windows, full-fidelity
 * material) still binds now that those reads are MCP calls.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';

import { readWindowFor } from '@myco-server-worker/core/read-window.js';

import { RUN_TOOL_REGISTRY } from '@myco-server-worker/mcp/run-surface.js';

import { insertFixtureEvents, publishFixture, memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';

const NOW = Date.now();
const SWEEP = 'extract-curate';
const TITLING = 'title-summary';

const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) });
const post = (token: string, body: string, extra: Record<string, string> = {}) =>
  new Request('https://s/mcp', { method: 'POST', headers: { ...memberHeaders(token), ...extra }, body });
/** A grant presents its key and a source identity; it carries no member headers. */
const grantRequest = (key: string, body: string) =>
  new Request('https://s/mcp', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'cf-connecting-ip': '1.2.3.4' }, body });

async function setup() {
  const e = sqliteEnv();
  e.sqlite.run(`UPDATE schema_meta SET value = ? WHERE key = 'ledger_enabled_at'`, [String(NOW)]);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'myco-agent', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at)
                VALUES ('proj_1', 'sess_1', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [NOW - 10_000, NOW, NOW - 10_000, NOW]);
  await ensureMember(e.db, HARNESS_MEMBER_ID, NOW, 'member', 'harness runtime');
  const harness = await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, NOW);
  const member = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);

  const dispatch = async (runId: string, task: string, over: { sessionId?: string | null; dryRun?: boolean; mode?: string } = {}) => {
    const runContext = JSON.stringify({
      ...(over.sessionId === null ? {} : { session_id: over.sessionId ?? 'sess_1' }),
      ...(over.mode === undefined ? {} : { mode: over.mode }),
      timeoutSeconds: 300,
    });
    expect(await recordDispatch(e.db, { projectId: 'proj_1' }, {
      id: runId, agentId: 'myco-agent', task, provider: 'anthropic', model: null,
      runContext, dispatchedBy: harness.tokenId, startedAt: NOW, dryRun: over.dryRun,
    })).toBe(true);
    e.sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE project_id = 'proj_1' AND id = ?`, [runId]);
  };

  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    if (name === 'myco_spores' && ['save', 'consolidate'].includes(String(args.op))) args = { agent_line: 'When using this fixture, retain its evidence.', ...args };
    const res = await worker.fetch(post(token, rpc('tools/call', { name, arguments: args })), e.env);
    return toolReply(res, name, args);
  };
  const list = async (token: string) => {
    const res = await worker.fetch(post(token, rpc('tools/list')), e.env);
    return ((await res.json() as any).result.tools as Array<{ name: string }>).map((t) => t.name);
  };
  const initialize = async (token: string) => {
    const res = await worker.fetch(post(token, rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })), e.env);
    return (await res.json() as any).result.instructions as string;
  };
  const spore = (id: string, content: string) =>
    e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, importance, tags, created_at, updated_at)
                  VALUES ('proj_1', ?, 'myco-agent', 'gotcha', 'active', ?, 5, '[]', ?, ?)`, [id, content, NOW, NOW]);
  const prompt = (id: string, over: { origin?: string; session?: string; createdAt?: number; text?: string } = {}) =>
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS session_id,? AS prompt_id,? AS event_id,? AS text,? AS origin,? AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`,
      [over.session ?? 'sess_1', id, `e_${id}`, over.text ?? `body of ${id}`, over.origin ?? 'user', `h_${id}`, over.createdAt ?? NOW, over.createdAt ?? NOW, NOW]);

  return { ...e, harness, member, dispatch, call, list, initialize, spore, prompt, [Symbol.dispose]: () => e.sqlite.close() };
}

describe('the run surface and the member surface do not overlap', () => {
  for (const change of ['archive', 'learning-off'] as const) it(`stops an active extraction run's MCP work after ${change}`, async () => {
    using f = await setup();
    await f.dispatch('run_1', SWEEP);
    if (change === 'archive') f.sqlite.run("UPDATE projects SET archived_at=? WHERE project_id='proj_1'", [NOW]);
    else await settingsWriter(f.db).setCapability('proj_1', 'vault_evolution', false, 'test', NOW);
    const response = await worker.fetch(post(f.harness.token, rpc('tools/call', { name: 'myco_spores', arguments: { op: 'save', content: 'must not learn', observation_type: 'gotcha' } })), f.env);
    expect(await response.json()).toMatchObject({ error: { data: { code: 'unknown_tool' } } });
    expect(f.sqlite.query('SELECT count(*) AS n FROM spores').get()).toEqual({ n: 0 });
    const report = await f.call(f.harness.token, 'myco_run', { op: 'report', action: 'extract', summary: 'project work switched off' });
    expect(report.error).toBeUndefined();
    expect(report.result).toMatchObject({ recorded: true });
  });

  it('applies a fresh Project opt-out to discovery and calls on a live run', async () => {
    using f = await setup();
    await f.dispatch('opt-out', SWEEP);
    expect(await f.list(f.harness.token)).toContain('myco_run_learning');
    expect((await f.call(f.harness.token, 'myco_run_spores', { op: 'list' })).result).toMatchObject({ total: 0 });
    await settingsWriter(f.db).setCapability('proj_1', 'vault_evolution', false, 'test', NOW);
    expect(await f.list(f.harness.token)).toEqual(['myco_run']);
    expect((await f.call(f.harness.token, 'myco_run_spores', { op: 'list' })).error?.data?.code).toBe('unknown_tool');
  });

  it('tells a member and a grant that every run-only (tool, op) does not exist, and writes nothing', async () => {
    const { env, executed, db, member, call } = await setup();
    const grant = await issueExternalGrant(db, { projectId: 'proj_1' }, 'copilot', 'owner', NOW);
    const args = { key: 'k', value: 'v', prompt_id: 'p_1', title: 't', summary: 's', id: 'x', action: 'a' };
    const asGrant = async (name: string, a: Record<string, unknown>) => {
      const res = await worker.fetch(grantRequest(grant.key, rpc('tools/call', { name, arguments: a })), env);
      return (await res.json() as any).error;
    };
    const before = executed.length;
    for (const [tool, entry] of Object.entries(RUN_TOOL_REGISTRY)) {
      for (const op of Object.keys(entry.ops)) {
        expect({ who: 'member', tool, op, code: (await call(member.token, tool, { op, ...args })).error?.data?.code })
          .toEqual({ who: 'member', tool, op, code: 'unknown_tool' });
        expect({ who: 'grant', tool, op, code: (await asGrant(tool, { op, ...args }))?.data?.code })
          .toEqual({ who: 'grant', tool, op, code: 'unknown_tool' });
      }
    }
    // A grant's own `last_used_at` stamp is authentication bookkeeping the
    // credential earns by presenting, not a write the refused call made.
    const domainWrites = executed.slice(before)
      .filter((sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql))
      .filter((sql) => !/UPDATE external_grants SET last_used_at/.test(sql));
    expect(domainWrites).toEqual([]);
  });
});

describe('a run reports whatever its task declares', () => {

  it('keeps report on a dry run, which writes nothing else', async () => {
    const { harness, dispatch, call, list } = await setup();
    await dispatch('run_dry', SWEEP, { dryRun: true });
    expect(await list(harness.token)).toContain('myco_run');
    expect((await call(harness.token, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: 'extract', summary: 'nothing to do' })).result)
      .toEqual({ recorded: true, action: 'extract' });
    expect((await call(harness.token, 'myco_spores', { op: 'save', content: 'x', type: 'gotcha' })).error.data.code).toBe('unknown_tool');
  });
});

describe('the read window binds on the MCP path', () => {

  it('spends a full read per get, refuses past the budget, and spends one even for an id the Project does not hold', async () => {
    const { harness, dispatch, call, spore } = await setup();
    await dispatch('run_1', SWEEP);
    const budget = readWindowFor(SWEEP).sporeFullReads;
    for (let i = 0; i < budget; i += 1) spore(`sp_${i}`, 'body');
    // A read of an id the Project does not hold still spends a unit: the count
    // is taken before the row is fetched.
    expectRunRefusal((await call(harness.token, 'myco_run_spores', { op: 'get', id: 'sp_absent' }) as any).result, 'spore sp_absent not found', { tool: 'myco_run_spores', op: 'list' });
    for (let i = 1; i < budget; i += 1) {
      expect((await call(harness.token, 'myco_run_spores', { op: 'get', id: `sp_${i}` }) as any).result.spore.id).toBe(`sp_${i}`);
    }
    expect((await call(harness.token, 'myco_run_spores', { op: 'get', id: 'sp_0' }) as any).result).toMatchObject({ spore: null, budget: 'spent',error:expect.stringContaining('Next call: myco_run_spores') });
  });

  it('reads material at full fidelity, so a degraded transcript is not material a run reasons over', async () => {
    const { harness, member, dispatch, call, sqlite } = await setup();
    await dispatch('run_s', SWEEP);
    sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, started_at, ended_at)
                VALUES ('proj_1', 'sess_degraded', 'm1', 'tok_1', ?, ?, ?, ?)`, [NOW - 5_000, NOW, NOW - 5_000, NOW]);
    sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, first_received_at, last_received_at, token_id, fidelity)
                VALUES ('proj_1', 't_1', 'sess_degraded', 'm1', ?, ?, 'tok_1', 'partial')`, [NOW, NOW]);

    const forRun = (await call(harness.token, 'myco_run_sessions', { op: 'list' }) as any).result.sessions.map((s: any) => s.id);
    expect(forRun).not.toContain('sess_degraded');
    const forMember = await call(member.token, 'myco_sessions', { op: 'list' }) as any;
    expect((forMember.result.sessions as Array<{ id: string }>).map((s) => s.id)).toContain('sess_degraded');
  });
});

describe('a run\'s state is a compare-and-set', () => {
  it('refuses run writes to server scheduler control state and leaves it unchanged', async () => {
    using f = await setup();
    await f.dispatch('run_e', SWEEP);
    for (const key of ['spore_reads:run_e', 'server.schedule.extract-curate.ramp', 'server.schedule.skip.canopy-map', estimateKey('title-summary','codex',{tier:'low',model:'fixture'})]) {
      const result = await f.call(f.harness.token, 'myco_run', { op: 'state_set', key, value: 'oops' });
      expectRunRefusal(result.result, 'is read-only', { tool: 'myco_run', op: 'report' });
      expect(f.sqlite.query('SELECT value FROM agent_state WHERE key=?').get(key)).toBeNull();
    }
  });

  it('carries a read-modify-write, refuses the write whose version is stale, and lets the loser retry from a fresh read', async () => {
    const { harness, dispatch, call } = await setup();
    await dispatch('run_e', SWEEP);

    expect((await call(harness.token, 'myco_run', { op: 'state_get', key: 'k' }) as any).result)
      .toEqual({ key: 'k', value: null, updated_at: null });

    // Both callers read the same absent value; only one write may land.
    const a = await call(harness.token, 'myco_run', { op: 'state_set', key: 'k', value: 'from-a' }) as any;
    const b = await call(harness.token, 'myco_run', { op: 'state_set', key: 'k', value: 'from-b' }) as any;
    expect([a.result.applied, b.result.applied]).toEqual([true, false]);

    const read = (await call(harness.token, 'myco_run', { op: 'state_get', key: 'k' }) as any).result;
    expect(read.value).toBe('from-a');
    expect(typeof read.version).toBe('string');

    const stale = await call(harness.token, 'myco_run', { op: 'state_set', key: 'k', value: 'from-b' }) as any;
    expect(stale.result.applied).toBe(false);
    const retry = await call(harness.token, 'myco_run', { op: 'state_set', key: 'k', value: 'from-b', version: read.version }) as any;
    expect(retry.result.applied).toBe(true);
    expect((await call(harness.token, 'myco_run', { op: 'state_get', key: 'k' }) as any).result.value).toBe('from-b');
  });

  it('keeps state under the run\'s own agent and its own Project, and loses state_set on a dry run', async () => {
    const { harness, dispatch, call, sqlite, env } = await setup();
    await dispatch('run_e', SWEEP);
    env.SESSION_SECRET = SERVER_VALUE;
    await call(harness.token, 'myco_run', { op: 'state_set', key: SERVER_VALUE, value: SERVER_VALUE });
    expect((await call(harness.token, 'myco_run', { op: 'state_get', key: SERVER_VALUE })).result)
      .toMatchObject({ key: MASKED_SERVER_VALUE, value: MASKED_SERVER_VALUE });
    await call(harness.token, 'myco_run', { op: 'state_set', key: 'shared', value: 'one' });
    expect(sqlite.query(`SELECT agent_id AS a, value AS v FROM agent_state WHERE project_id = 'proj_1' AND key = 'shared'`).all())
      .toEqual([{ a: 'myco-agent', v: 'one' }]);

    // A second Project's run moves its own row and leaves the first standing.
    const other = await setup();
    other.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_2', 'proj_2', ?)`, [NOW]);
    other.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, dry_run, started_at, dispatched_by, run_context)
                      VALUES ('proj_2', 'run_o', 'myco-agent', ?, 'running', 0, ?, ?, '{"timeoutSeconds":300}')`, [SWEEP, NOW, other.harness.tokenId]);
    const res = await worker.fetch(new Request('https://s/mcp', {
      method: 'POST',
      headers: { ...memberHeaders(other.harness.token), 'x-myco-project': 'proj_2' },
      body: rpc('tools/call', { name: 'myco_run', arguments: { op: 'state_set', key: 'shared', value: 'two' } }),
    }), other.env);
    expect(((await res.json() as any).result.structuredContent.result).applied).toBe(true);
    expect(other.sqlite.query(`SELECT project_id AS p, value AS v FROM agent_state WHERE key = 'shared' ORDER BY p`).all())
      .toEqual([{ p: 'proj_2', v: 'two' }]);

    const dry = await setup();
    await dry.dispatch('run_dry', SWEEP, { dryRun: true });
    const ops = (await dry.list(dry.harness.token)).includes('myco_run');
    expect(ops).toBe(true);
    expect((await dry.call(dry.harness.token, 'myco_run', { op: 'state_set', key: 'k', value: 'v' })).error.data.code).toBe('unknown_tool');
    expect((await dry.call(dry.harness.token, 'myco_run', { op: 'state_get', key: 'k' })).error).toBeUndefined();
  });
});

describe('a titling run reads and writes its own session', () => {
  it('refuses incomplete material and title writes on the run MCP path until publication catches up', async () => {
    for (const mode of ['claim', 'owner']) {
      const { harness, dispatch, call, sqlite, prompt, serverEnv } = await setup();
      prompt('first');
      await dispatch('run_t', TITLING, { mode });
      sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, first_received_at, last_received_at, token_id, size, parsed_offset, fidelity)
        VALUES ('proj_1', 'tx_pending', 'sess_1', 'm1', ?, ?, 'tok_1', 200, 100, 'no_tool_results')`, [NOW, NOW]);
      expect((await call(harness.token, 'myco_run_sessions', { op: 'material' })).result?.error).toContain('Session capture is incomplete');
      expect((await call(harness.token, 'myco_run_sessions', { op: 'title', title: 'Premature', summary: 'First turn only' })).result?.error).toContain('Session capture is incomplete');
      expect(sqlite.query(`SELECT title FROM sessions WHERE session_id = 'sess_1'`).get()).toEqual({ title: null });
      expect(sqlite.query(`SELECT count(*) AS n FROM agent_run_events WHERE event_type = 'run_write'`).get()).toEqual({ n: 0 });
      prompt('second');
      sqlite.run(`UPDATE transcripts SET parsed_offset = size WHERE transcript_id = 'tx_pending'`);
      await publishFixture({ sqlite, serverEnv });
      const material = (await call(harness.token, 'myco_run_sessions', { op: 'material' })).result;
      expect(material.material).toContain('body of second');
      expect(material).toMatchObject({ prompt_count: 2, turnCount: 2 });
      expect((await call(harness.token, 'myco_run_sessions', { op: 'title', title: 'Both turns', summary: 'Complete material' })).result.written).toBe(true);
    }
  });

  it('refuses a run whose dispatch named no session, rather than failing its write', async () => {
    const { harness, dispatch, call } = await setup();
    await dispatch('run_t', TITLING, { sessionId: null, mode: 'claim' });
    expectRunRefusal((await call(harness.token, 'myco_run_sessions', { op: 'material' }) as any).result, 'this run names no session', { tool: 'myco_run', op: 'report' });
  });
});

describe('a sweep consolidates through the member op', () => {
  it('records the wisdom spore and moves every active source in one write, and refuses by name a source already resolved', async () => {
    const { harness, dispatch, call, spore, prompt, sqlite, db } = await setup();
    await dispatch('run_s', SWEEP);
    prompt('source-prompt');
    await recordServedPrompts(db, {projectId:'proj_1'}, 'run_s', [{promptId:'source-prompt',sessionId:'sess_1',createdAt:NOW,endedAt:NOW}], NOW);
    spore('sp_a', 'first source');
    spore('sp_b', 'second source');
    spore('sp_gone', 'already resolved');
    sqlite.run(`UPDATE spores SET status = 'superseded' WHERE id = 'sp_gone'`);

    const answered = (await call(harness.token, 'myco_spores', {
      op: 'consolidate', source_spore_ids: [{ id: 'sp_a', revision: 0 }, { id: 'sp_b', revision: 0 }], consolidated_content: 'the wisdom', observation_type: 'wisdom', project: 'proj_1', session_id: 'sess_1',
    }) as any).result;
    expect(answered.sources_consolidated).toBe(2);
    expect(sqlite.query(`SELECT status FROM spores WHERE id IN ('sp_a','sp_b') ORDER BY id`).all())
      .toEqual([{ status: 'consolidated' }, { status: 'consolidated' }]);
    expect(sqlite.query(`SELECT author FROM spores WHERE id = ?`).get(answered.new_spore_id)).toEqual({ author: 'run_s' });

    // A source already resolved refuses the whole consolidation by name: no wisdom spore is stored and it stays where it stands.
    const second = (await call(harness.token, 'myco_spores', {
      op: 'consolidate', source_spore_ids: [{ id: 'sp_gone', revision: 0 }], consolidated_content: 'again', observation_type: 'wisdom', project: 'proj_1', session_id: 'sess_1',
    }) as any).result;
    expect(second).toMatchObject({ ok: false, spore_id: 'sp_gone', revision: 0,
      error: expect.stringMatching(/^Not saved: .*source sp_gone is superseded at revision 0.*Next call: myco_run_spores \{"op":"get","id":"sp_gone"\}/) });
    // The named next call is one this run can make, and it answers.
    const reread = (await call(harness.token, 'myco_run_spores', { op: 'get', id: 'sp_gone' }) as any).result;
    expect(reread).toMatchObject({ spore: { id: 'sp_gone', status: 'superseded' } });
    expect({
      gone: sqlite.query(`SELECT status FROM spores WHERE id = 'sp_gone'`).get(),
      wisdom: sqlite.query(`SELECT COUNT(*) AS n FROM spores WHERE content = 'again'`).get(),
    }).toEqual({ gone: { status: 'superseded' }, wisdom: { n: 0 } });
  });
});
