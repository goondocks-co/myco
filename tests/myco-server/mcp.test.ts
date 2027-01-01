import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { utf8, sha256Hex } from '@myco-server-worker/hash.js';
import { CAPTURE_TEXT, MASKED_TEXT, SERVER_VALUE } from '../helpers/secret-corpus.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { toolReply } from '../helpers/served-answer.js';
import { expectRunRefusal } from '../helpers/run-refusal.js';

import { recordServedPrompts } from '@myco-server-worker/db/runs/served.js';
/**
 * `POST /mcp` through the deployed entry: the member tool surface as a client
 * meets it. JSON-RPC in, JSON-RPC out; a tool the caller may not call an error
 * envelope whose `data.code` the member-side CLI classifies; every other
 * refusal a result flagged `isError`; every result the shape the member-side
 * tool answers.
 */
import { jsonBody } from '../helpers/json-body.js';
import type { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';

/** Published prompt metadata for tests that read the catalog without document bodies. */
function catalogPrompts(sqlite: Database): void {
  sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, updated_at)
    SELECT DISTINCT project_id, session_id, 'live', 1, 1 FROM events WHERE kind='prompt'
    ON CONFLICT (project_id, session_id) DO UPDATE SET state = 'live', generation = 1`);
  sqlite.run(`INSERT OR IGNORE INTO session_prompts (project_id, session_id, generation, prompt_id, turn_key, ord, origin, created_at)
    SELECT project_id,session_id,1,json_extract(payload,'$.promptId'),COALESCE(json_extract(payload,'$.parentPromptId'),json_extract(payload,'$.promptId')),
      rowid,json_extract(payload,'$.origin'),created_at FROM events WHERE kind='prompt'`);
  sqlite.run(`DELETE FROM publish_queue WHERE event_id IN (SELECT event_id FROM events WHERE kind='prompt')`);
}

import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { PROJECT_HEADER, HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { isServedTool, isWriteOp, PROJECT_PIVOT } from '@myco-server-worker/core/tool-catalogue.js';
import { MAX_SPORE_CONTENT_BYTES } from '@myco-server-worker/core/spores.js';
import { archiveProject } from '@myco-server-worker/db/storage/s2a3.js';

import { PLAN_BODY_CALL } from '@myco-server-worker/mcp/definitions.js';

import { callTool } from '@myco-server-worker/mcp/server.js';
import { issueExternalGrant, revokeExternalGrant, rotateExternalGrant } from '@myco-server-worker/auth/grants.js';

import { isExternalCall } from '@myco-server-worker/mcp/external.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { launchQueued, recordDispatch, returnToQueue } from '@myco-server-worker/db/runs/claim.js';
import { TASK_TOOLS } from '@myco-server-worker/core/task-catalogue.js';
import type { ServedTool } from '@myco-server-worker/core/tool-catalogue.js';
import { NO_OP, TOOL_REGISTRY, opOf } from '@myco-server-worker/mcp/registry.js';
import { runAllowlist } from '@myco-server-worker/mcp/run-surface.js';
import { createServer, NO_LIVE_RUN } from '@myco-server-worker/pipeline.js';
import { handlePromptContext } from '@myco-server-worker/api/recall.js';
import { asCaller, askAsMachine } from './helpers/capture.js';
import { blobPost, envelope, memberHeaders, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { semanticRecall } from './helpers/semantic-recall.js';
import { changingAtStatement } from './helpers/store-faults.js';

/** The Project every fixture request names in its header, and the one a write falls back to here. */
const FIXTURE_PROJECT = 'proj_1';
const MISSING = { ok: false, code: 'invalid_input', error: 'Project not found' };

const rpc = (method: string, params?: any, id: number = 1) => {
  if (params?.name === 'myco_spores' && ['save', 'consolidate'].includes(params.arguments?.op)) {
    params = { ...params, arguments: { agent_line: 'When using this fixture, retain its evidence.', ...params.arguments } };
  }
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
};
const post = (token: string, body: string, extra: Record<string, string> = {}) => new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token, extra), body });

function memberCalls(e: ReturnType<typeof sqliteEnv>) {
  // A write names its Project, as a well-behaved caller does. A test whose
  // subject IS the tenancy rule passes `project` itself, or none deliberately.
  const named = (name: string, args: Record<string, unknown>): Record<string, unknown> =>
    isServedTool(name) && isWriteOp(name, opOf(name, args)) && args[PROJECT_PIVOT] === undefined
      ? { ...args, [PROJECT_PIVOT]: FIXTURE_PROJECT }
      : args;
  return async (token: string, name: string, args: Record<string, unknown> = {}, extra: Record<string, string> = {}) => {
    const input = named(name, args);
    return toolReply(await worker.fetch(post(token, rpc('tools/call', { name, arguments: input }), extra), e.env), name, input);
  };
}

async function setup() {
  const e = sqliteEnv();
  const now = Date.now();
  const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const t2 = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
  const call = memberCalls(e);
  return { ...e, now, t1, t2, call };
}

/** An empty plan list: one page holding no plan and none after it. */
const NO_PLANS = { plans: [], has_more: false, cursor: null, body_call: PLAN_BODY_CALL };

describe('POST /mcp', () => {
  it('shares and indexes only masked notes and plans from member routes and tools', async () => {
    const { env, t1, t2, call, sqlite, db } = await setup();
    const wrap = btoa('w'.repeat(32));
    env.SECRET_WRAP_KEY = { get: async () => wrap };
    env.SESSION_SECRET = 'synthetic session signing material';
    const key = wrappingKeyFromText(async () => wrap, 'test');
    await deploymentSecretStore(db, key).put('openai', SERVER_VALUE, 'operator', 1);
    const values = [SERVER_VALUE, wrap, env.SESSION_SECRET];
    const content = [CAPTURE_TEXT, ...values].join('\n');
    const expected = [MASKED_TEXT, ...values.map(value => '*'.repeat(utf8(value).length))].join('\n');
    const save = (path: string, data: unknown) => worker.fetch(new Request('https://s/' + path, {
      method: 'POST', headers: memberHeaders(t1.token), body: JSON.stringify(data),
    }), env).then(jsonBody);
    const note = await save('spores/save', { id: 'note', observationType: 'gotcha', content, agentLine: 'Check credentials.' });
    expect(note).toMatchObject({ persisted: true, spore: { content: expected } });
    const saved = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content })).result;
    expect((await call(t2.token, 'myco_spores', { op: 'get', id: saved.id })).result.content).toBe(expected);
    const first = crypto.randomUUID();
    expect(await save('events', envelope({ kind: 'plan', sessionId: 'writing', payload: { planKey: first, content } }))).toMatchObject({ persisted: true });
    const plan = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'writing', plan_key: 'second', content })).result;
    const spilled = crypto.randomUUID();
    const blob = await sha256Hex(content);
    expect((await worker.fetch(blobPost(t1.token, blob, utf8(content)), env)).status).toBe(200);
    expect(await save('events', envelope({ eventId: crypto.randomUUID(), kind: 'plan', sessionId: 'writing', payload: { planKey: spilled, blob } })))
      .toMatchObject({ persisted: true });
    for (const id of [first, plan.id, spilled]) expect((await call(t2.token, 'myco_plans', { op: 'get', id })).result.content).toBe(expected);
    const indexed = sqlite.query('SELECT body FROM search_documents WHERE project_id=?').all(FIXTURE_PROJECT) as { body: string }[];
    expect(indexed.filter(row => row.body?.trim() === expected)).toHaveLength(4);
    sqlite.close();
  });

  it('resolves each call independently and never registers a stale connection default', async () => {
    const { env, t1, t2, sqlite } = await setup();
    const body = '[' + [
      rpc('tools/call', { name: 'myco_spores', arguments: { op: 'list' } }, 1),
      rpc('tools/call', { name: 'myco_spores', arguments: { op: 'list', project: FIXTURE_PROJECT } }, 2),
      rpc('tools/call', { name: 'myco_cortex', arguments: { op: 'projects_activity' } }, 3),
      rpc('tools/list', {}, 4),
    ].join(',') + ']';
    const answers = async (token: string) => {
      const replies = await (await worker.fetch(post(token, body, { [PROJECT_HEADER]: 'proj_stale' }), env)).json() as Array<{ id: number; result: any }>;
      return (id: number) => replies.find(r => r.id === id)!.result;
    };
    const answer = await answers(t1.token);
    const listed = (reply: any) => reply.structuredContent.result.projects.map((p: { id: string }) => p.id).sort();
    expect({ missing: answer(1).structuredContent.result, total: answer(2).structuredContent.result.total, projects: listed(answer(3)), tools: answer(4).tools.length > 0 }).toEqual({ missing: MISSING, total: 0, projects: ['proj_1', 'proj_2'], tools: true });
    sqlite.run("UPDATE member_credentials SET rotates=0, purpose='sandbox', bound_project_id='proj_2', source_enrollment_id='e' WHERE id=?", [t2.tokenId]);
    expect(listed((await answers(t2.token))(3))).toEqual(['proj_2']);
  });

  it('saves one call of an array while another loses its Project, and answers each for itself', async () => {
    const { serverEnv, db, sqlite, t1 } = await setup();
    const save = (project: string, id: number) => rpc('tools/call', { name: 'myco_spores', arguments: { op: 'save', project, type: 'gotcha', content: `seen in ${project}` } }, id);
    const { store } = changingAtStatement(db, 'spores.insertUnlessHeld', () => sqlite.run("DELETE FROM projects WHERE project_id='proj_2'"));
    const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: fetch });
    const response = await server.handleRequest(post(t1.token, `[${save('proj_1', 1)},${save('proj_2', 2)}]`), { ...serverEnv, db: store });
    const replies = await response.json() as Array<{ id: number; result: any }>;
    expect(replies.sort((a, b) => a.id - b.id).map(r => r.result.structuredContent.result)).toEqual([
      expect.objectContaining({ status: 'active' }), { ok: false, code: 'tool_call_failed', error: expect.stringContaining('Nothing was saved: the Project') }]);
    expect(sqlite.query('SELECT project_id, content FROM spores').all()).toEqual([{ project_id: 'proj_1', content: 'seen in proj_1' }]);
  });

  it('files a spore under the session the caller names, storing no prompt, and answers one refusal for every id the caller\'s machine does not hold', async () => {
    const { call, sqlite, t1, t2 } = await setup();
    sqlite.query(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
      VALUES ('proj_1', 'sess_mine', 'machine_1', ?, 1000, 1000)`).run(t1.tokenId);
    sqlite.query(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
      VALUES ('proj_1', 'sess_theirs', 'machine_2', ?, 1000, 1000)`).run(t2.tokenId);
    const prompt = sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS prompt_id,'sess_mine' AS session_id,? AS event_id,'user' AS origin,'h' AS content_hash,? AS created_at,? AS updated_at,? AS token_id,? AS received_at)`);
    prompt.run('p_first', 'e1', 1_000, 1_000, t1.tokenId, 1_000);
    prompt.run('p_last', 'e2', 2_000, 2_000, t1.tokenId, 2_000);
    catalogPrompts(sqlite);

    const saved = (await call(t1.token, 'myco_spores', { op: 'save', type: 'decision', content: 'named', session_id: 'sess_mine', prompt_id: 'p_first' })).result;
    expect(sqlite.query(`SELECT session_id, prompt_id FROM spores WHERE id = ?`).get(saved.id)).toEqual({ session_id: 'sess_mine', prompt_id: null });

    const refusal = { ok: false, error: expect.stringContaining('session_id not found') };
    expect({ nowhere: (await call(t1.token, 'myco_spores', { op: 'save', type: 'decision', content: 'x', session_id: 'sess_nowhere' })).result, theirs: (await call(t1.token, 'myco_spores', { op: 'save', type: 'decision', content: 'x', session_id: 'sess_theirs' })).result, saved: (sqlite.query(`SELECT COUNT(*) c FROM spores WHERE content = 'x'`).get() as any).c }).toEqual({ nowhere: refusal, theirs: refusal, saved: 0 });

    const second = (await call(t1.token, 'myco_spores', { op: 'save', type: 'decision', content: 'replacement', session_id: 'sess_mine' })).result;
    expect({ foreign: (await call(t1.token, 'myco_spores', { op: 'supersede', old_spore_id: saved.id, new_spore_id: second.id, session_id: 'sess_theirs' })).result, events: (sqlite.query(`SELECT COUNT(*) c FROM resolution_events`).get() as any).c }).toEqual({ foreign: refusal, events: 0 });
    expect({ status: (await call(t1.token, 'myco_spores', { op: 'supersede', old_spore_id: saved.id, new_spore_id: second.id, session_id: 'sess_mine' })).result.status, session: sqlite.query(`SELECT session_id FROM resolution_events WHERE spore_id = ?`).get(saved.id) }).toEqual({ status: 'superseded', session: { session_id: 'sess_mine' } });

    const got = (await call(t1.token, 'myco_spores', { op: 'get', id: second.id })).result;
    expect({ predecessors: got.predecessors, superseded_by: got.superseded_by }).toEqual({ predecessors: [saved.id], superseded_by: [] });
  });

  it('carries the named session onto a consolidation, its wisdom row and every source event alike, and refuses to retire a spore in another machine\'s session', async () => {
    const { call, sqlite, t1, t2 } = await setup();
    sqlite.query(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
      VALUES ('proj_1', 'sess_mine', 'machine_1', ?, 1000, 1000)`).run(t1.tokenId);
    sqlite.query(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
      VALUES ('proj_1', 'sess_theirs', 'machine_2', ?, 1000, 1000)`).run(t2.tokenId);
    sqlite.query(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'p_only' AS prompt_id,'sess_mine' AS session_id,'e1' AS event_id,'user' AS origin,'h' AS content_hash,1000 AS created_at,1000 AS updated_at,? AS token_id,1000 AS received_at)`).run(t1.tokenId);
    catalogPrompts(sqlite);
    const a = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'a' })).result;
    const b = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'b' })).result;

    const merged = (await call(t1.token, 'myco_spores', { op: 'consolidate', source_spore_ids: [a.id, b.id], consolidated_content: 'wisdom', observation_type: 'wisdom', session_id: 'sess_mine' })).result;
    expect({ sources: merged.sources_consolidated, spore: sqlite.query(`SELECT session_id, prompt_id FROM spores WHERE id = ?`).get(merged.new_spore_id), events: sqlite.query(`SELECT session_id, COUNT(*) c FROM resolution_events WHERE new_spore_id = ? GROUP BY session_id`).get(merged.new_spore_id) }).toEqual({ sources: 2, spore: { session_id: 'sess_mine', prompt_id: null }, events: { session_id: 'sess_mine', c: 2 } });

    const third = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'c' })).result;
    expect({ refused: (await call(t1.token, 'myco_spores', { op: 'obsolete', id: third.id, reason: 'gone', session_id: 'sess_theirs' })).result, status: sqlite.query(`SELECT status FROM spores WHERE id = ?`).get(third.id), events: (sqlite.query(`SELECT COUNT(*) c FROM resolution_events WHERE spore_id = ?`).get(third.id) as any).c }).toEqual({ refused: { ok: false, error: expect.stringContaining('session_id not found') }, status: { status: 'active' }, events: 0 });
  });

  it('names the prompt a plan came from only when the caller names it, refuses a prompt another machine captured, and lands a tags-only update on identical content', async () => {
    const { call, sqlite, env, t1, t2 } = await setup();
    const p1 = '00000000-0000-7000-8000-000000000101';
    const p2 = '00000000-0000-7000-8000-000000000102';
    await worker.fetch(new Request('https://s/events', { method: 'POST', headers: memberHeaders(t1.token), body: JSON.stringify(envelope({ sessionId: 'sess_a', createdAt: 100, payload: { promptId: p1, text: 'one', origin: 'user' } })) }), env);
    await worker.fetch(new Request('https://s/events', { method: 'POST', headers: memberHeaders(t1.token), body: JSON.stringify(envelope({ eventId: '00000000-0000-7000-8000-000000000110', sessionId: 'sess_a', createdAt: 200, payload: { promptId: p2, text: 'two', origin: 'user' } })) }), env);
    const unnamed = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'latest', content: 'c' })).result;
    const named = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'named', content: 'c', prompt_id: p1 })).result;
    const foreign = (await call(t2.token, 'myco_plans', { op: 'save', session_id: 'sess_b', plan_key: 'foreign', content: 'c', prompt_id: p1 })).result;
    const retagged = (await call(t1.token, 'myco_plans', { op: 'save', id: named.id, session_id: 'sess_a', tags: ['later'] })).result;
    expect({ unnamed: [unnamed.ok, unnamed.prompt_id], named: [named.ok, named.prompt_id], foreign: { ok: foreign.ok, code: foreign.code }, retagged: [retagged.ok, retagged.prompt_id, retagged.tags], tags: (sqlite.query(`SELECT tag FROM tags WHERE entity_id = ?`).all(named.id) as any[]).map((r) => r.tag) })
      .toEqual({ unnamed: [true, null], named: [true, p1], foreign: { ok: false, code: 'identity_mismatch' }, retagged: [true, p1, ['later']], tags: ['later'] });
  });

  it('lets another member update a plan, keeping the creating session and machine and recording the updating member, while a session another machine captured stays its own', async () => {
    const { call, sqlite, env, t1, t2 } = await setup();
    const created = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'shared', content: 'v1' })).result;
    const updated = (await call(t2.token, 'myco_plans', { op: 'save', id: created.id, session_id: 'sess_b', status: 'abandoned' })).result;
    const row = sqlite.query(`SELECT machine_id, session_id, token_id, updated_by, status FROM plans WHERE plan_key = ?`).get(created.id) as any;
    const t2Member = (sqlite.query(`SELECT member_id FROM member_credentials WHERE id = ?`).get(t2.tokenId) as any).member_id;
    const foreign = await worker.fetch(new Request('https://s/events', { method: 'POST', headers: memberHeaders(t2.token), body: JSON.stringify(envelope({ sessionId: 'sess_a' })) }), env);
    expect({ updated: { ok: updated.ok, status: updated.status, session: updated.session_id }, row, foreign: await jsonBody(foreign) })
      .toEqual({ updated: { ok: true, status: 'abandoned', session: 'sess_a' }, row: { machine_id: 'machine_1', session_id: 'sess_a', token_id: t1.tokenId, updated_by: t2Member, status: 'abandoned' }, foreign: { persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' } });
  });

  it('projects a same-millisecond status update as the newer write, whatever the event-id tiebreak says', async () => {
    const { serverEnv, t1 } = await setup();
    const ctx = asCaller(serverEnv, { kind: 'member', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId: t1.tokenId }, { now: 5_000 });
    const save = async (args: object) => (await callTool(ctx, 'myco_plans', { op: 'save', project: 'proj_1', session_id: 'sess_a', ...args })).result as any;
    for (let i = 0; i < 10; i++) {
      const created = await save({ plan_key: `race-${i}`, content: 'v1' });
      const updated = await save({ id: created.id, status: 'abandoned' });
      expect({ i, ok: updated.ok, status: updated.status }).toEqual({ i, ok: true, status: 'abandoned' });
    }
  });

  it('refuses a plan into an archived Project from the ingest path while an editorial spore still lands, and reads the archived Project', async () => {
    const { call, db, t1 } = await setup();
    await archiveProject(db, 'proj_1', 'mem_machine_1', Date.now());
    const plan = await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'k', content: 'c' });
    expect({ plan: { status: plan.status, result: plan.result }, spore: (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'still editable' })).result.status, read: (await call(t1.token, 'myco_plans', {})).result })
      .toEqual({ plan: { status: 200, result: { ok: false, code: 'project_archived', error: 'this project is archived on the server; unarchive it from the dashboard to resume capture' } }, spore: 'active', read: NO_PLANS });
  });

  it('caps a spore body, and consolidates all sources or none: a source retired meanwhile refuses the call by name and saves nothing', async () => {
    const { call, sqlite, t1 } = await setup();
    expect((await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'x'.repeat(MAX_SPORE_CONTENT_BYTES + 1) })).result).toEqual({ ok: false, error: expect.stringContaining(`content exceeds ${MAX_SPORE_CONTENT_BYTES} bytes`) });
    const lined = async (agent_line: string) => (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'upload stall', agent_line })).result;
    // A refused save is flagged as the tool's error; the text an agent reads is the refusal, its repair call included.
    const pathed = await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'upload stall', agent_line: 'When the upload stalls, read core/upload.ts first.' });
    expect({ isError: pathed.body.result.isError, text: JSON.parse(pathed.body.result.content[0].text), result: pathed.result }).toEqual({ isError: true, text: pathed.result, result: { ok: false, repairCall: { tool: 'myco_spores', op: 'save' },
      error: 'agent_line contains code notation "core/upload.ts"; nothing was saved. Say the situation and guidance in plain words, keep the path, flag or symbol in the body, and call myco_spores op "save" again.' } });
    const notation = { 'Inspect (--force) first.': '--force', 'Inspect (./scripts/build).': './scripts/build', 'Check "~/repo" first.': '~/repo', 'Open (C:\\Users) first.': 'C:\\Users',
      'Read https://docs.example.com/guide.html first.': 'docs.example.com/guide.html', 'Call retry() on the queue.': 'retry()', 'Run fn(a, b) first.': 'fn(a, b)',
      'When MYCO_HOME is unset, set it.': 'MYCO_HOME', 'Use capture_spool to retain data.': 'capture_spool', 'Look at worker-steps.test.ts first.': 'worker-steps.test.ts' };
    for (const [line, token] of Object.entries(notation)) expect([line, (await lined(line)).error]).toEqual([line, expect.stringContaining(`code notation ${JSON.stringify(token)};`)]);
    expect(sqlite.query(`SELECT COUNT(*) c FROM spores WHERE content = 'upload stall'`).get()).toEqual({ c: 0 });
    for (const line of ['When using Bun/Node.js or node.js(22), pin one runtime.', 'When the status(retry once) or on/off(e.g. maintenance) shows, wait.', 'When reads and/or read/write tokens stall, check I/O.',
      'Upgrading from 2.0: rerun set-up (e.g. after a re-install) at /api/projects.', 'When a step -- the build -- fails, check outboxLease and exit code 1(retry).', 'The fix is on branch fx-retry; check if merged.'])
      expect([line, (await lined(line)).status]).toEqual([line, 'active']);
    const a = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'a' })).result;
    const b = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'b' })).result;
    expect((await call(t1.token, 'myco_spores', { op: 'obsolete', id: b.id, reason: 'gone' })).result.status).toBe('obsolete');
    const refused = (await call(t1.token, 'myco_spores', { op: 'consolidate', source_spore_ids: [a.id, b.id], consolidated_content: 'ab', observation_type: 'wisdom' })).result;
    expect(refused).toMatchObject({ ok: false, error: 'stale', spore_id: b.id, status: 'obsolete', repairCall: { tool: 'myco_spores', op: 'get', id: b.id },
      reason: expect.stringContaining('Nothing was saved') });
    expect({ sources: sqlite.query(`SELECT id, status FROM spores WHERE id IN (?, ?) ORDER BY id`).all(a.id, b.id), wisdom: sqlite.query(`SELECT COUNT(*) c FROM spores WHERE observation_type = 'wisdom'`).get(), lineage: sqlite.query(`SELECT COUNT(*) c FROM resolution_events WHERE action = 'consolidate'`).get() })
      .toEqual({ sources: [{ id: a.id, status: 'active' }, { id: b.id, status: 'obsolete' }].sort((x, y) => x.id.localeCompare(y.id)), wisdom: { c: 0 }, lineage: { c: 0 } });
    const c = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'c' })).result;
    const merged = (await call(t1.token, 'myco_spores', { op: 'consolidate', source_spore_ids: [a.id, c.id], consolidated_content: 'ac', observation_type: 'wisdom' })).result;
    expect({ sources: merged.sources_consolidated, status: merged.status, events: (sqlite.query(`SELECT COUNT(*) c FROM resolution_events WHERE new_spore_id = ?`).get(merged.new_spore_id) as any).c }).toEqual({ sources: 2, status: 'consolidated', events: 2 });
  });

  it('answers an id two Projects hold from the one the call names, and an id only another Project holds as one never recorded', async () => {
    const { call, sqlite, t1 } = await setup();
    const read = async (name: string, args: Record<string, unknown>) => (await call(t1.token, name, args)).result;
    sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('user', 'user', 'built-in', 1, 0)`);
    for (const [project, id] of [['proj_1', 'both'], ['proj_2', 'both'], ['proj_2', 'theirs']] as const) {
      sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, title, created_by_token_id, first_received_at, last_received_at) VALUES (1, ?, ?, ?, ?, 1, 1)`, [project, id, `cobalt in ${project}`, t1.tokenId]);
      sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES (?, ?, 'user', ?, 'completed', 1)`, [project, id, project]);
    }
    for (const project of ['proj_1', 'proj_2']) {
      expect({ title: (await read('myco_sessions', { op: 'get', id: 'both', project })).title, task: (await read('myco_agent', { op: 'run', id: 'both', project })).data.run.task, hits: [...new Set((await read('myco_search', { query: 'cobalt', type: 'session', project })).hits.map((hit: any) => hit.title))] })
        .toEqual({ title: `cobalt in ${project}`, task: project, hits: [`cobalt in ${project}`] });
    }
    for (const [name, op] of [['myco_sessions', 'get'], ['myco_agent', 'run']] as const) expect(await read(name, { op, id: 'theirs' }), name).toEqual(await read(name, { op, id: 'never' }));
  });

  it('refuses a list it cannot read as asked, and never answers it with a wider one', async () => {
    const { call, t1 } = await setup();
    for (const [name, op, wrong] of [
      ['myco_sessions', 'list', { since: 'last tuesday' }], ['myco_sessions', 'list', { since: '' }],
      ['myco_sessions', 'list', { since: '2027-02-30T00:00:00Z' }], ['myco_sessions', 'list', { plan: 'missing', cursor: '' }],
      ...(['myco_sessions', 'myco_agent'] as const).flatMap((tool) => [{ limit: 0 }, { limit: 201 }, { cursor: '' }].map((args) => [tool, tool === 'myco_agent' ? 'runs' : 'list', args] as const)),
    ] as const) {
      const { result } = await call(t1.token, name, { op, ...wrong });
      expect([name, wrong, result.ok, typeof result.error]).toEqual([name, wrong, false, 'string']);
    }
  });

  it('previews what the prompt hook attaches for the same text, with a stored key masked for both', async () => {
    const { db, sqlite, serverEnv, t1, now } = await setup();
    turnOnGatedCapabilities(sqlite, ['proj_1']);
    sqlite.run(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('recall', 'recall', 'built-in', 1, 0)`);
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES ('proj_1', 'sp1', 'recall', 'Retry the delivery once.', 'gotcha', 1)`);
    const wrappingKey = wrappingKeyFromText(async () => btoa('7'.repeat(32)), 'test'), key = 'stored-provider-key-0123456789', prompt = `How is a delivery retried with ${key}?`;
    await deploymentSecretStore(db, wrappingKey).put('typesafe', key, 'test', now);
    const { provider, vectors } = await semanticRecall(db, { projectId: 'proj_1' })(), embedded: string[] = [];
    const env = { ...serverEnv, wrappingKey, vectors, embeddingProvider: async () => ({ ...provider, embed: async (text: string) => { embedded.push(text); return provider.embed(text); } }) };
    const caller = { memberId: 'mem_machine_1', machineId: 'machine_1', tokenId: t1.tokenId };
    const { result } = await callTool(asCaller(env, { kind: 'member', ...caller }, { projectId: 'proj_1', now }), 'myco_cortex', { op: 'prompt_preview', prompt });
    const hook = await (await askAsMachine(handlePromptContext, env, { projectId: 'proj_1', ...caller, now }, { sessionId: 's1', promptId: 'p1', text: prompt })).json() as any;
    expect({ attached: hook.context.includes('[sp1]'), preview: result, embedded }).toEqual({ attached: true, preview: expect.objectContaining({ context: hook.context }), embedded: Array(2).fill(prompt.replace(key, '*'.repeat(key.length))) });
  });
});

/** A request over a grant key: the bearer alone — no protocol header, no Project header. */
const grantRequest = (key: string, body: string | undefined, over: { path?: string; method?: string; headers?: Record<string, string> } = {}) =>
  new Request(`https://s${over.path ?? '/mcp'}`, { method: over.method ?? 'POST', headers: { authorization: `Bearer ${key}`, 'cf-connecting-ip': '1.2.3.4', ...over.headers }, body });

async function grantSetup(opts: Parameters<typeof sqliteEnv>[0] = {}) {
  const e = sqliteEnv(opts);
  const now = Date.now();
  const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const grant = await issueExternalGrant(e.db, { projectId: 'proj_1' }, 'review bot', 'mem_machine_1', now);
  const callAs = async (key: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    toolReply(await worker.fetch(grantRequest(key, rpc('tools/call', { name, arguments: args }), { headers }), e.env), name, args);
  const memberCall = async (name: string, args: Record<string, unknown> = {}, extra: Record<string, string> = {}) =>
    toolReply(await worker.fetch(post(t1.token, rpc('tools/call', { name, arguments: args }), extra), e.env), name, args);
  const lastUsed = () => (e.sqlite.query(`SELECT last_used_at FROM external_grants WHERE id = ?`).get(grant.id) as any).last_used_at;
  return { ...e, now, t1, grant, callAs, memberCall, lastUsed };
}

describe('POST /mcp over an External Agent grant', () => {

  it('finds nothing of another Project for an access key, whose cursor carrying that Project\'s document number answers as one carrying nobody\'s', async () => {
    const { sqlite, grant, callAs, memberCall } = await grantSetup();
    for (const [project, content] of [['proj_1', 'cobalt'], ['proj_1', 'cobalt amber'], ['proj_1', 'cobalt again'], ['proj_2', 'cobalt amber elsewhere']]) {
      await memberCall('myco_spores', { op: 'save', type: 'gotcha', content, project });
      sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, machine_id, event_id, token_id, status, title, content, content_hash, created_at, updated_at, received_at) VALUES (?, ?, 's', 'm', 'e', 't', 'active', 'plan', ?, 'h', 1000, 1000, 1000)`, [project!, content!, content!]);
    }
    for (const [type, other] of [['spore', 'plan'], ['plan', 'spore']]) {
      const search = async (cursor?: string) => (await callAs(grant.key, 'myco_search', { query: 'cobalt amber', match: 'any', mode: 'fts', type, limit: 1, cursor })).result;
      const cursor = JSON.parse(Buffer.from((await search()).nextCursor, 'base64url').toString());
      const crafted = (over: object) => search(Buffer.from(JSON.stringify({ ...cursor, ...over })).toString('base64url'));
      const carrying = async (id: number) => (await crafted({ l: [...cursor.l, [id, 0]] })).hits;
      const theirs = sqlite.query("SELECT doc_id FROM search_documents WHERE project_id = 'proj_2' AND kind = ?").get(type!) as { doc_id: number };
      const nobody = await carrying(1);
      expect({ theirs: await carrying(theirs.doc_id), nobody, length: nobody.length }).toEqual({ theirs: nobody, nobody, length: 1 });
      // A kind is a word of the query: text that would widen it past the Project, or one this search does not read, is refused.
      for (const kind of ['x OR {headline body}:("elsewhere") OR facets:kx', other!]) expect(await crafted({ f: { ...cursor.f, [kind]: theirs.doc_id } })).toMatchObject({ error: expect.stringContaining('cursor_foreign') });
    }
    expect((await callAs(grant.key, 'myco_search', { query: 'elsewhere' })).result.hits).toEqual([]);
  });

  it('refuses conversation content to a grant and names the summary call it can make', async () => {
    const { grant, callAs } = await grantSetup();
    const answer = (await callAs(grant.key, 'myco_sessions', { op: 'get', id: 'session', prompt_id: 'prompt', collection: 'responses' })).result;
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('Next call: myco_sessions {"op":"get","id":"session"} without prompt_id or collection') });
  });

  it('refuses every write, every admin read, myco_agent, an op outside the enum and an empty op exactly as a tool that does not exist', async () => {
    const { grant, callAs } = await grantSetup();
    const unknown = await callAs(grant.key, 'myco_nope');
    expect({ status: unknown.status, error: unknown.error }).toEqual({ status: 200, error: { code: -32000, message: 'Unknown tool: myco_nope', data: { code: 'unknown_tool' } } });
    // The refusals are the registry minus the surface, enumerated rather than
    // listed: an op added to a tool is refused here from the moment it exists,
    // and an op added to the surface leaves this list by the same edit.
    const refused: Array<[string, Record<string, unknown>]> = [];
    for (const [tool, entry] of Object.entries(TOOL_REGISTRY)) {
      for (const op of Object.keys(entry.ops)) {
        const args = op === NO_OP ? {} : { op };
        if (isExternalCall(tool as ServedTool, opOf(tool as ServedTool, args))) continue;
        refused.push([tool, args]);
      }
    }
    refused.push(['myco_plans', { op: '' }]);
    const named = refused.map(([tool, args]) => `${tool}:${args.op ?? ''}`);
    expect({ consolidate: named.includes('myco_spores:consolidate'), erase: named.includes('myco_spores:erase'), savePlan: named.includes('myco_plans:save'), runs: named.includes('myco_agent:runs'), saveSpore: named.includes('myco_spores:save'), supersede: named.includes('myco_spores:supersede') })
      .toEqual({ consolidate: true, erase: true, savePlan: true, runs: true, saveSpore: false, supersede: false });
    for (const [name, args] of refused) {
      const res = await callAs(grant.key, name, args);
      expect({ name, args, status: res.status, error: res.error }).toEqual({ name, args, status: 200, error: { ...unknown.error, message: `Unknown tool: ${name}` } });
    }
  });

  it('binds the grant to its Project regardless of header and gives one answer to missing and foreign names', async () => {
    const { grant, callAs, memberCall } = await grantSetup();
    await memberCall('myco_spores', { op: 'save', type: 'gotcha', content: 'in proj_1', project: 'proj_1' });
    const plain = await callAs(grant.key, 'myco_spores', { op: 'list' });
    const own = await callAs(grant.key, 'myco_spores', { op: 'list', project: 'proj_1' });
    const foreign = await callAs(grant.key, 'myco_spores', { op: 'list', project: 'proj_2' });
    const absent = await callAs(grant.key, 'myco_spores', { op: 'list', project: 'proj_nowhere' });
    const misnamed = await callAs(grant.key, 'myco_spores', { op: 'list' }, { [PROJECT_HEADER]: 'proj_2' });
    expect({ same: own.body, foreign: foreign.result, absent: absent.result, header: misnamed.result.total, member: (await memberCall('myco_spores', { op: 'list' }, { [PROJECT_HEADER]: 'proj_2' })).result.total })
      .toEqual({ same: plain.body, foreign: MISSING, absent: MISSING, header: 1, member: 0 });
  });

  it('refuses a rotated grant and its revoked successor at discovery', async () => {
    const { env, db, grant, now } = await grantSetup();
    const discover = async (key: string) => (await worker.fetch(grantRequest(key, rpc('tools/list')), env)).status;
    const next = await rotateExternalGrant(db, { projectId: 'proj_1' }, grant.id, 'mem_machine_1', now);
    expect(await discover(grant.key)).toBe(401);
    expect(await discover(next!.key)).toBe(200);
    await revokeExternalGrant(db, { projectId: 'proj_1' }, next!.id, 'mem_machine_1', now);
    expect(await discover(next!.key)).toBe(401);
  });

  it('reaches POST /mcp alone: every other path answers 401, and a served path asked with the wrong method answers 405 naming the method, to a member and to a grant alike', async () => {
    const { env, grant, t1 } = await grantSetup();
    for (const [method, path, body] of [['POST', '/events', envelope()], ['POST', '/spores/save', '{}'], ['GET', '/api/enrollment', undefined], ['DELETE', '/api/secrets/x', undefined], ['POST', '/nope', '{}']] as Array<[string, string, string | undefined]>) {
      const res = await worker.fetch(grantRequest(grant.key, body, { method, path }), env);
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 401 });
    }
    const grantGet = await worker.fetch(grantRequest(grant.key, undefined, { method: 'GET' }), env);
    const memberGet = await worker.fetch(new Request('https://s/mcp', { method: 'GET', headers: memberHeaders(t1.token) }), env);
    expect({ grant: { status: grantGet.status, allow: grantGet.headers.get('allow') }, member: { status: memberGet.status, allow: memberGet.headers.get('allow') }, anonymous: (await worker.fetch(new Request('https://s/mcp', { method: 'GET', headers: { 'cf-connecting-ip': '1.2.3.4' } }), env)).status })
      .toEqual({ grant: { status: 405, allow: 'POST' }, member: { status: 405, allow: 'POST' }, anonymous: 401 });
  });

  it('names a served tool or the literal unknown in telemetry, never the caller\'s text, counts a refusal by its code and writes no line for a success', async () => {
    const { grant, callAs } = await grantSetup();
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try {
      await callAs(grant.key, 'myco_<script>', {});
      await callAs(grant.key, 'myco_spores', { op: 'consolidate' });
      await callAs(grant.key, 'myco_spores_write', { op: 'save', content: 'x', type: 'gotcha', agent_line: 'When saving, say so.' });
      await callAs(grant.key, 'myco_spores_write', { op: 'save', content: 'x', type: 'gotcha', agent_line: 'When saving, say so.', session_id: 'sess_any' });
    } finally {
      console.log = original;
    }
    const tools = lines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'mcp_tool').map((e) => ({ tool: e.tool, status: e.status, grantId: e.grantId }));
    expect(tools).toEqual([
      { tool: 'unknown', status: 'unknown_tool', grantId: grant.id },
      { tool: 'myco_spores', status: 'unknown_tool', grantId: grant.id },
      { tool: 'myco_spores', status: 'tool_failure', grantId: grant.id },
    ]);
  });
});

/**
 * The run principal: a credential the dispatcher minted for one run, presented
 * to `/mcp`. Bound to the run's Project, admitted to the `(tool, op)` pairs its
 * task declares and to nothing else, refused on every member route that is not
 * the run-control plane, and every write it makes names the run as author.
 */
const RUN_NOW = 1_700_000_000_000;
const SWEEP = 'extract-curate';

async function runSetup(options: Parameters<typeof sqliteEnv>[0] = {}) {
  const e = sqliteEnv(options);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'myco-agent', 'built-in', 1, ?)`, [RUN_NOW]);
  e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at)
                VALUES ('proj_1', 'sess_1', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [RUN_NOW - 10_000, RUN_NOW, RUN_NOW - 10_000, RUN_NOW]);
  e.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'sess_1' AS session_id,'p_1' AS prompt_id,'e_1' AS event_id,'hello' AS text,'user' AS origin,'h_1' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [RUN_NOW - 5_000, RUN_NOW - 5_000, RUN_NOW - 5_000]);
  catalogPrompts(e.sqlite);
  await ensureMember(e.db, HARNESS_MEMBER_ID, Date.now(), 'member', 'harness runtime');
  const harness = await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, Date.now());
  const member = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());

  /** A dispatched row for this credential; `running` unless the test wants it left `pending`. */
  const dispatch = async (credential: { tokenId: string }, runId: string, task: string, over: { sessionId?: string | null; status?: string; projectId?: string; startedAt?: number; dryRun?: boolean } = {}) => {
    const projectId = over.projectId ?? 'proj_1';
    const runContext = JSON.stringify({ ...(over.sessionId === null ? {} : { session_id: over.sessionId ?? 'sess_1' }), timeoutSeconds: 300 });
    expect(await recordDispatch(e.db, { projectId }, { id: runId, agentId: 'myco-agent', task, provider: 'anthropic', model: null, runContext, dispatchedBy: credential.tokenId, startedAt: over.startedAt ?? Date.now(), dryRun: over.dryRun })).toBe(true);
    e.sqlite.run(`UPDATE agent_runs SET status = ? WHERE project_id = ? AND id = ?`, [over.status ?? 'running', projectId, runId]);
  };
  const call = memberCalls(e);
  const list = async (token: string, extra: Record<string, string> = {}) => {
    const res = await worker.fetch(post(token, rpc('tools/list'), extra), e.env);
    return { status: res.status, body: await res.json() as any };
  };
  const writes = (from: number) => e.executed.slice(from).filter((sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
  const serve = (items = [{promptId:'p_1',sessionId:'sess_1',createdAt:RUN_NOW,endedAt:RUN_NOW}]) => recordServedPrompts(e.db, {projectId:'proj_1'}, 'run_1', items, RUN_NOW);
  return { ...e, harness, member, dispatch, call, list, writes, serve };
}

describe('POST /mcp addressed by git remote', () => {
  const REMOTE = 'git@github.com:Goondocks/Myco.git';
  const SSH_ON_443 = 'ssh://git@ssh.github.com:443/goondocks/myco.git';
  const NAME = 'github.com/goondocks/myco';
  const held = (sqlite: Database) => sqlite.run("INSERT INTO project_remotes (remote,project_id,first_seen_at) VALUES (?,'proj_1',1)", [NAME]);

  it('keeps the admitted Project when a remote moves before the tool reads or writes', async () => {
    const { serverEnv, sqlite, call, t1, now } = await setup();
    sqlite.query('INSERT INTO project_remotes (remote,project_id,first_seen_at) VALUES (?,?,?)').run(NAME, 'proj_1', now);
    const saved = await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'admitted observation' });
    const principal = { kind: 'member' as const, memberId: 'mem_machine_1', machineId: 'machine_1', tokenId: t1.tokenId };
    const point = (project: string) => sqlite.query('UPDATE project_remotes SET project_id=? WHERE remote=?').run(project, NAME);
    for (const [name, args, answer] of [['myco_spores', { op: 'get', id: saved.result.id }, { content: 'admitted observation' }], ['myco_cortex', {}, { project_id: 'proj_1' }],
      ['myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'k', content: 'c' }, { ok: true }], ['myco_spores', { op: 'obsolete', id: saved.result.id, reason: 'r' }, { status: 'obsolete' }]] as const) {
      point('proj_1');
      const answered = await callTool(asCaller(serverEnv, principal, { projectId: 'proj_2', now }), name, { ...args, project: REMOTE }, () => { point('proj_2'); });
      expect(answered.result).toMatchObject(answer);
    }
    expect(sqlite.query('SELECT project_id FROM plans').all()).toEqual([{ project_id: 'proj_1' }]);
  });

  it('admits a grant naming its own Project by remote, and refuses another Project by remote', async () => {
    const { sqlite, grant, callAs } = await grantSetup();
    held(sqlite);
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_other', 'proj_other', 0)`).run();
    sqlite.query(`INSERT INTO project_remotes (remote, project_id, first_seen_at) VALUES ('github.com/goondocks/other', 'proj_other', 0)`).run();

    expect({ own: (await callAs(grant.key, 'myco_spores', { op: 'list', project: SSH_ON_443 })).error, other: (await callAs(grant.key, 'myco_spores', { op: 'list', project: 'git@github.com:goondocks/other.git' })).result }).toEqual({ own: undefined, other: MISSING });
  });
});

/** Every `(tool, op)` the registry keys, as the registry resolves it. */
const everyRegistryCall = (): Array<{ tool: string; op: string; args: Record<string, unknown> }> =>
  Object.entries(TOOL_REGISTRY).flatMap(([tool, entry]) =>
    Object.keys(entry.ops).map((op) => ({ tool, op, args: op === NO_OP ? { query: 'x' } : { op, id: 'x', content: 'x', type: 'gotcha', query: 'x' } })));

describe('POST /mcp over a run credential', () => {

  it('refuses every (tool, op) the registry keys outside the run\'s allowlist as a tool that does not exist, writing nothing', async () => {
    const { harness, dispatch, call, executed, writes } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    const allow = runAllowlist(TASK_TOOLS[SWEEP], { dryRun: false });
    const outside = everyRegistryCall().filter(({ tool, op }) => !(allow.get(tool as any)?.has(op) ?? false));
    expect({ count: outside.length > 10, names: outside.map((c) => `${c.tool}:${c.op}`) }).toEqual({ count: true, names: expect.arrayContaining(['myco_plans:save', 'myco_spores:erase', 'myco_cortex:instructions', 'myco_agent:runs', 'myco_sessions:list', 'myco_spores:list']) });
    const from = executed.length;
    for (const { tool, op, args } of outside) {
      const answered = await call(harness.token, tool, args);
      expect({ tool, op, code: answered.error?.data?.code }).toEqual({ tool, op, code: 'unknown_tool' });
    }
    expect(writes(from)).toEqual([]);
  });

  it('is bound to the run\'s Project: a header naming another is refused before any handler, a foreign tenancy argument answers missing, and its own is admitted', async () => {
    const { harness, dispatch, call, list } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    const foreign = await list(harness.token, { [PROJECT_HEADER]: 'proj_2' });
    expect({ status: foreign.status, code: foreign.body.error.data.code, message: foreign.body.error.message }).toEqual({ status: 400, code: 'no_project', message: 'Project not found' });
    expect({ foreign: (await call(harness.token, 'myco_run_spores', { op: 'list', project: 'proj_2' })).result, absent: (await call(harness.token, 'myco_run_spores', { op: 'list', project: 'proj_nowhere' })).result, own: (await call(harness.token, 'myco_run_spores', { op: 'list', project: 'proj_1' })).result }).toEqual({ foreign: MISSING, absent: MISSING, own: expect.objectContaining({ total: 0 }) });
  });

  it('holds no surface without exactly one live run: none, pending, completed, stale, or two rows naming one credential', async () => {
    const none = await runSetup();
    const answered = await none.list(none.harness.token);
    const pending = await runSetup(); await pending.dispatch(pending.harness, 'run_1', SWEEP, { status: 'pending' });
    const completed = await runSetup(); await completed.dispatch(completed.harness, 'run_1', SWEEP, { status: 'completed' });
    const stale = await runSetup(); await stale.dispatch(stale.harness, 'run_1', SWEEP, { startedAt: Date.now() - 3_600_000 });
    const two = await runSetup(); await two.dispatch(two.harness, 'run_1', SWEEP); await two.dispatch(two.harness, 'run_2', SWEEP, { projectId: 'proj_2', sessionId: null });
    expect({ none: { status: answered.status, code: answered.body.error.data.code, message: answered.body.error.message }, pending: (await pending.list(pending.harness.token)).body.error.data.code, completed: (await completed.list(completed.harness.token)).body.error.data.code, stale: (await stale.list(stale.harness.token)).body.error.data.code, two: (await two.list(two.harness.token)).body.error.data.code })
      .toEqual({ none: { status: 400, code: 'no_run', message: NO_LIVE_RUN }, pending: 'no_run', completed: 'no_run', stale: 'no_run', two: 'no_run' });
  });

  it('admits every served session regardless of the dispatch-named session and refuses an unserved session', async () => {
    const { harness, dispatch, call, sqlite, serve } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP, { sessionId: 'sess_1' });
    for (const sessionId of ['sess_2', 'sess_3']) {
      sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,started_at,ended_at)
        VALUES ('proj_1',?,'m1','tok_1',?,?,?,?)`, [sessionId, RUN_NOW - 10_000, RUN_NOW, RUN_NOW - 10_000, RUN_NOW]);
    }
    sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'sess_2' AS session_id,'p_2' AS prompt_id,'e_2' AS event_id,'second session' AS text,'user' AS origin,'h_2' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [RUN_NOW, RUN_NOW, RUN_NOW]);
    catalogPrompts(sqlite);
    await serve([{promptId:'p_1',sessionId:'sess_1',createdAt:RUN_NOW,endedAt:RUN_NOW},{promptId:'p_2',sessionId:'sess_2',createdAt:RUN_NOW,endedAt:RUN_NOW}]);
    const args = { op: 'save', type: 'gotcha', content: 'A finding from the second session', session_id: 'sess_2' };
    const saved = (await call(harness.token, 'myco_spores', args)).result;
    const consolidation = { op: 'consolidate', source_spore_ids: [{ id: saved.id, revision: 0 }], consolidated_content: 'Served session wisdom', observation_type: 'wisdom', session_id: 'sess_2' };
    expect({ saved: saved.id, combined: (await call(harness.token, 'myco_spores', consolidation)).result.new_spore_id }).toEqual({ saved: expect.any(String), combined: expect.any(String) });
    for (const input of [args, consolidation]) {
      expectRunRefusal((await call(harness.token, 'myco_spores', { ...input, session_id: 'sess_3' })).result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
    }
  });

  it('refuses citation authority held only by another Project with the same run and session ids', async () => {
    const { harness, dispatch, call, sqlite } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      VALUES ('proj_2','sess_1','m1','tok_1',1,1)`);
    sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,status,started_at)
      VALUES ('proj_2','run_1','myco-agent','completed',1)`);
    sqlite.run(`INSERT INTO run_served_material(project_id,served_id,run_id,session_id,record_id,served_at)
      VALUES ('proj_2','foreign-served','run_1','sess_1','p_1',1)`);
    sqlite.run(`INSERT INTO spores(project_id,id,agent_id,session_id,observation_type,content,created_at)
      VALUES ('proj_1','source','myco-agent','sess_1','gotcha','existing',1)`);
    for (const input of [
      { op: 'save', type: 'gotcha', content: 'Foreign authority', session_id: 'sess_1' },
      { op: 'consolidate', source_spore_ids: [{ id: 'source', revision: 0 }], consolidated_content: 'Foreign wisdom', observation_type: 'wisdom', session_id: 'sess_1' },
    ]) {
      const answer = await call(harness.token, 'myco_spores', input);
      expect(answer.error).toBeUndefined();
      expectRunRefusal(answer.result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
    }
    expect(sqlite.query("SELECT id,status FROM spores WHERE project_id='proj_1'").all()).toEqual([{ id: 'source', status: 'active' }]);
  });

  it('preserves a pre-ledger dispatch across return to queue and relaunch after the boundary', async () => {
    const { db, harness, dispatch, call, sqlite } = await runSetup();
    const boundary = Date.now();
    const scope = { projectId: 'proj_1' };
    sqlite.run("UPDATE schema_meta SET value = ? WHERE key = 'ledger_enabled_at'", [String(boundary)]);
    await dispatch(harness, 'run_1', SWEEP, { status: 'pending', startedAt: boundary - 1 });
    const queued = await returnToQueue(db, scope, 'run_1', { heldBy: 'runtime', dispatchSpec: '{}', credential: harness.tokenId, now: boundary + 1 });
    const held = sqlite.query("SELECT queued_at AS queuedAt,started_at AS startedAt FROM agent_runs WHERE project_id='proj_1' AND id='run_1'").get();
    const launched = await launchQueued(db, scope, 'run_1', { task: SWEEP, dispatchedBy: harness.tokenId, startedAt: boundary + 2, runContext: null, provider: 'anthropic', model: null });
    expect({ queued, held, launched }).toEqual({ queued: true, held: { queuedAt: boundary - 1, startedAt: boundary - 1 }, launched: true });
    sqlite.run("UPDATE agent_runs SET status='running' WHERE project_id='proj_1' AND id='run_1'");
    const saved = (await call(harness.token, 'myco_spores', {
      op: 'save', type: 'gotcha', content: 'A finding from the original dispatch', prompt_id: 'p_1',
    })).result;
    expect({ id: saved.id, row: sqlite.query('SELECT session_id,prompt_id FROM spores WHERE id=?').get(saved.id), served: sqlite.query('SELECT * FROM run_served_material').all() }).toEqual({ id: expect.any(String), row: { session_id: 'sess_1', prompt_id: null }, served: [] });
  });

  it('rechecks a served citation at the save and consolidate commit after a concurrent tombstone', async () => {
    for (const op of ['save', 'consolidate']) {
      const { harness, dispatch, call, sqlite, serve, db, env } = await runSetup();
      await dispatch(harness, 'run_1', SWEEP, { sessionId: null });
      await serve();
      sqlite.run(`INSERT INTO spores(project_id,id,agent_id,session_id,observation_type,content,created_at)
        VALUES ('proj_1','source','myco-agent','sess_1','gotcha','existing',1)`);
      const raced = changingAtStatement(db, op === 'consolidate' ? 'spores.insert' : 'spores.insertUnlessHeld', () => {
        sqlite.run(`INSERT INTO session_tombstones(project_id,session_id,reason,created_at,created_by)
          VALUES ('proj_1','sess_1','deleted',1,'mem_machine_1')`);
      });
      env.MYCO_DB = raced.store;
      const answer = await call(harness.token, 'myco_spores', op === 'save'
        ? { op, type: 'gotcha', content: 'A raced finding', session_id: 'sess_1' }
        : { op, source_spore_ids: [{ id: 'source', revision: 0 }], consolidated_content: 'Raced wisdom', observation_type: 'wisdom', session_id: 'sess_1' });
      expectRunRefusal(answer.result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
      expect({ landed: raced.landed(), spores: sqlite.query('SELECT id,status FROM spores').all(), events: sqlite.query('SELECT * FROM resolution_events').all() }).toEqual({ landed: true, spores: [{ id: 'source', status: 'active' }], events: [] });
    }
  });

  it('fails serving evidence atomically when its ledger insert fails', async () => {
    const { harness, dispatch, sqlite, serve } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    sqlite.exec(`CREATE TRIGGER fail_served BEFORE INSERT ON run_served_material BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END`);
    await expect(serve()).rejects.toThrow('ledger unavailable');
    expect({ served: sqlite.query('SELECT * FROM run_served_material').all(), reads: sqlite.query('SELECT * FROM run_reads').all() }).toEqual({ served: [], reads: [] });
  });

  it('requires ledger authority at the exact dispatch boundary and preserves old queued and resumed runs', async () => {
    const { harness, dispatch, call, sqlite, serve } = await runSetup();
    const boundary = Date.now();
    sqlite.run(`UPDATE schema_meta SET value = ? WHERE key = 'ledger_enabled_at'`, [String(boundary)]);
    await dispatch(harness, 'run_1', SWEEP, { sessionId: null, startedAt: boundary });
    const args = { op: 'save', type: 'gotcha', content: 'Boundary finding', prompt_id: 'p_1' };
    expectRunRefusal((await call(harness.token, 'myco_spores', args)).result, 'session_id is missing', { tool: 'myco_run_learning', op: 'material', page: 1 });
    sqlite.run(`UPDATE agent_runs SET queued_at = ? WHERE id = 'run_1'`, [boundary - 1]);
    expect((await call(harness.token, 'myco_spores', args)).result.id).toEqual(expect.any(String));
    const modern = { op: 'save', type: 'gotcha', content: 'Claimed after the boundary', session_id: 'sess_1' };
    expectRunRefusal((await call(harness.token, 'myco_spores', modern)).result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
    await serve();
    const saved = (await call(harness.token, 'myco_spores', modern)).result;
    expect(saved.id).toEqual(expect.any(String));
    const combined = (await call(harness.token, 'myco_spores', {
      op: 'consolidate', source_spore_ids: [{ id: saved.id, revision: 0 }], consolidated_content: 'Claimed wisdom',
      observation_type: 'wisdom', session_id: 'sess_1',
    })).result;
    expect(combined.new_spore_id).toEqual(expect.any(String));
    sqlite.run(`UPDATE agent_runs SET queued_at = NULL, started_at = ?, resumed_at = ? WHERE id = 'run_1'`, [boundary - 1, boundary + 1]);
    expect((await call(harness.token, 'myco_spores', args)).result.id).toEqual(expect.any(String));
    sqlite.run(`UPDATE agent_runs SET started_at = ? WHERE id = 'run_1'`, [boundary + 1]);
    expectRunRefusal((await call(harness.token, 'myco_spores', args)).result, 'session_id is missing', { tool: 'myco_run_learning', op: 'material', page: 1 });
  });

  it('keeps old extraction prompt citation while storing only the source session', async () => {
    const { harness, member, dispatch, call, sqlite } = await runSetup();
    sqlite.run(`UPDATE schema_meta SET value = ? WHERE key = 'ledger_enabled_at'`, [String(Date.now() + 60_000)]);
    await dispatch(harness, 'run_1', SWEEP, { sessionId: null });
    sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'sess_1' AS session_id,'p_later' AS prompt_id,'e_later' AS event_id,'later prompt' AS text,'user' AS origin,'later' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [RUN_NOW, RUN_NOW, RUN_NOW]);
    catalogPrompts(sqlite);
    const args = { op: 'save', type: 'gotcha', content: 'A finding from the earlier prompt' };
    sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
      VALUES ('proj_2', 'foreign-session', 'm1', 'tok_1', ?, ?)`, [RUN_NOW, RUN_NOW]);
    sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_2' AS project_id,'foreign-session' AS session_id,'foreign-prompt' AS prompt_id,'foreign-event' AS event_id,'foreign' AS text,'user' AS origin,'foreign' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [RUN_NOW, RUN_NOW, RUN_NOW]);
    catalogPrompts(sqlite);
    expectRunRefusal((await call(harness.token, 'myco_spores', args)).result, 'prompt_id is required for extraction spore writes', { tool: 'myco_spores', op: 'save' });
    expectRunRefusal((await call(harness.token, 'myco_spores', { ...args, prompt_id: 'missing' })).result, 'prompt_id not found', { tool: 'myco_spores', op: 'save' });
    expectRunRefusal((await call(harness.token, 'myco_spores', { ...args, prompt_id: 'foreign-prompt' })).result, 'prompt_id not found', { tool: 'myco_spores', op: 'save' });
    expect((await call(member.token, 'myco_spores', { ...args, session_id: 'sess_1', prompt_id: 'p_1' })).result).toEqual({ ok: false, error: expect.stringContaining('session_id not found') });
    const saved = (await call(harness.token, 'myco_spores', { ...args, prompt_id: 'p_1' })).result;
    const read = (await call(member.token, 'myco_spores', { op: 'get', id: saved.id })).result;
    expect({ row: sqlite.query('SELECT author, session_id, prompt_id FROM spores WHERE id = ?').get(saved.id), read, prompt: 'prompt_id' in read })
      .toEqual({ row: { author: 'run_1', session_id: 'sess_1', prompt_id: null }, read: expect.objectContaining({ session_id: 'sess_1', source_created_at: RUN_NOW - 10_000 }), prompt: false });
    expectRunRefusal((await call(harness.token, 'myco_spores', { ...args, prompt_id: 'p_1', session_id: 'another-session' })).result, 'session_id not found', { tool: 'myco_spores', op: 'save' });
    const consolidation = { op: 'consolidate', source_spore_ids: [{ id: saved.id, revision: 0 }], consolidated_content: 'Combined observation', observation_type: 'wisdom' };
    expectRunRefusal((await call(harness.token, 'myco_spores', consolidation)).result, 'prompt_id is required for extraction spore writes', { tool: 'myco_spores', op: 'consolidate' });
    const combined = (await call(harness.token, 'myco_spores', { ...consolidation, prompt_id: 'p_1' })).result;
    expect(sqlite.query('SELECT session_id, prompt_id FROM spores WHERE id = ?').get(combined.new_spore_id)).toEqual({ session_id: 'sess_1', prompt_id: null });
  });

  it('gives a dry run its reads and none of its writes', async () => {
    const { harness, dispatch, call, list } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP, { dryRun: true });
    const tools = (await list(harness.token)).body.result.tools;
    expect({ names: tools.map((t: any) => t.name).sort(), ops: [...tools.find((t: any) => t.name === 'myco_run_spores').inputSchema.properties.op.enum].sort(), prompts: tools.find((t: any) => t.name === 'myco_run_prompts'), save: (await call(harness.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'x' })).error.data.code, list: (await call(harness.token, 'myco_run_spores', { op: 'list' })).result })
      .toEqual({ names: ['myco_run', 'myco_run_learning', 'myco_run_sessions', 'myco_run_spores', 'myco_search'], ops: ['get', 'list'], prompts: undefined, save: 'unknown_tool', list: expect.objectContaining({ total: 0 }) });
  });

  it('is refused on every member route that is not the run-control plane, live run or not, before admission and writing nothing, while a member is admitted', async () => {
    const { env, harness, member, dispatch, executed, writes } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    const from = executed.length;
    const asJson = async (token: string, path: string, body: unknown) => {
      const res = await worker.fetch(new Request(`https://s${path}`, { method: 'POST', headers: memberHeaders(token), body: JSON.stringify(body) }), env);
      return { status: res.status, body: await res.json() as any };
    };
    for (const [path, body] of [
      ['/spores/save', { id: 'sp_x', agentId: 'user', observationType: 'gotcha', content: 'x' }],
      ['/spores/list', {}],
      ['/events', [envelope()]],
      ['/context/prompt', { sessionId: 'sess_1', promptId: 'p_1' }],
      ['/tokens/refresh', {}],
    ] as const) {
      const answered = await asJson(harness.token, path, body);
      expect({ path, status: answered.status, body: answered.body }).toEqual({ path, status: 401, body: { error: 'unauthorized' } });
    }
    const blob = await worker.fetch(new Request(`https://s/blobs/${'a'.repeat(64)}`, { method: 'POST', headers: memberHeaders(harness.token, { 'content-type': 'text/plain; charset=utf-8', 'content-length': '1' }), body: new Uint8Array([1]) }), env);
    expect({ blob: await jsonBody(blob), writes: writes(from), member: (await asJson(member.token, '/spores/list', {})).body.persisted }).toEqual({ blob: { error: 'unauthorized' }, writes: [], member: true });

    const idle = await runSetup();
    const idleAnswer = await worker.fetch(new Request('https://s/spores/list', { method: 'POST', headers: memberHeaders(idle.harness.token), body: '{}' }), idle.env);
    expect(await jsonBody(idleAnswer)).toEqual({ error: 'unauthorized' });
  });
});

describe('POST /mcp refuses an argument the schema does not declare', () => {
  const STRAY = 'no_such_argument';

  it('for a member mis-spelling the tenancy key, naming it: a write is not told its Project is missing, and a read cannot silently land on the header Project', async () => {
    const { t1, call } = await setup();
    for (const [name, args] of [['myco_spores', { op: 'save', type: 'gotcha', content: 'x' }], ['myco_sessions', { op: 'list' }]] as const)
      expect((await call(t1.token, name, { ...args, project_id: FIXTURE_PROJECT })).result, name).toMatchObject({ code: 'invalid_input', error: expect.stringContaining("'project_id'") });
  });

  it('after the surface check, so a tool off the surface stays a tool that does not exist whatever its arguments', async () => {
    const { grant, callAs } = await grantSetup();
    for (const [name, op] of [['myco_plans', 'save'], ['myco_agent', 'run']] as const) {
      expect((await callAs(grant.key, name, { op, [STRAY]: 'x' })).error?.data?.code, name).toBe('unknown_tool');
    }
  });
});

describe('guarded spore lifecycle on MCP', () => {
  it('requires revisions on new runs, serves them on both reads, and refuses stale status with the current revision', async () => {
    const f = await runSetup();
    try {
      await f.dispatch(f.harness, 'run_1', SWEEP);
      const saved = (await f.call(f.member.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'guard me' })).result;
      expect({ get: (await f.call(f.harness.token, 'myco_run_spores', { op: 'get', id: saved.id })).result.spore.revision, list: (await f.call(f.harness.token, 'myco_run_spores', { op: 'list' })).result.spores[0].revision }).toEqual({ get: 0, list: 0 });
      const obsolete = { op: 'obsolete', id: saved.id, reason: 'retired' };
      for (const extra of [{}, { source_spore_ids: [] }, { source_spore_ids: [{ id: saved.id, revision: 0 }] }]) {
        expectRunRefusal((await f.call(f.harness.token, 'myco_spores', { ...obsolete, ...extra })).result, 'expect_revision is required', { tool: 'myco_spores', op: 'obsolete' });
      }
      const changed = await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 1 });
      expect(changed.result).toMatchObject({ ok: false, status: 'active', revision: 0 });

      expect((await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 0 })).result.status).toBe('obsolete');
      const stale = (await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 1 })).result;
      expect(stale).toMatchObject({ ok: false, status: 'obsolete', revision: 1 });
      expectRunRefusal((await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_status: 'obsolete', expect_revision: 1 })).result, 'runs require active', { tool: 'myco_spores', op: 'obsolete' });
      expect((await f.call(f.member.token, 'myco_spores', { ...obsolete, expect_status: 'obsolete', expect_revision: 0 })).result)
        .toEqual({ ok: false, error: 'stale', status: 'obsolete', revision: 1, reason: 'source is obsolete at revision 1; expected obsolete at revision 0', spore_id: saved.id, repair: 'Nothing was saved. Reread it, then decide again.', repairCall: { tool: 'myco_spores', op: 'get', id: saved.id } });
      expect((await f.call(f.member.token, 'myco_spores', { ...obsolete, expect_status: 'obsolete' })).result.status).toBe('obsolete');
      expect(f.sqlite.query('SELECT COUNT(*) AS n FROM resolution_events').get()).toEqual({ n: 2 });
      for (const expect_revision of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect((await f.call(f.member.token, 'myco_spores', { ...obsolete, expect_revision })).result?.ok ?? false).toBe(false);
      }
    } finally { f.sqlite.close(); }
  });

  it('requires a revision for each new-run consolidation source before writing', async () => {
    const f = await runSetup();
    try {
      await f.dispatch(f.harness, 'run_1', SWEEP);
      const saved = (await f.call(f.member.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'source' })).result;
      const args = { op: 'consolidate', source_spore_ids: [saved.id], consolidated_content: 'wisdom', observation_type: 'wisdom' };
      expectRunRefusal((await f.call(f.harness.token, 'myco_spores', args)).result, 'is missing revision', { tool: 'myco_spores', op: 'consolidate' });
      expect(f.sqlite.query('SELECT COUNT(*) AS n FROM spores').get()).toEqual({ n: 1 });
    } finally { f.sqlite.close(); }
  });
});
