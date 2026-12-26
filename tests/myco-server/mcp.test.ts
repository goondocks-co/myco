import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { utf8, sha256Hex } from '@myco-server-worker/hash.js';
import { CAPTURE_TEXT, MASKED_TEXT, SERVER_VALUE } from '../helpers/secret-corpus.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { toolReply } from '../helpers/served-answer.js';
import { expectRunRefusal } from '../helpers/run-refusal.js';
import { queueFixtureEvents, publishFixture } from './helpers/fixtures.js';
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
import { SHIPPED_SKILLS } from '@goondocks/myco-shared/skills';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { PROJECT_HEADER, HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { isServedTool, isWriteOp, PROJECT_PIVOT, UNSERVED_OPS } from '@myco-server-worker/core/tool-catalogue.js';
import { MAX_SPORE_CONTENT_BYTES } from '@myco-server-worker/core/spores.js';
import { archiveProject } from '@myco-server-worker/db/storage/s2a3.js';
import { uuidv5 } from '@myco-server-worker/hash.js';
import { PLAN_BODY_CALL, TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';
import { validateInput } from '@myco-server-worker/mcp/validate.js';
import { DEFAULT_SESSION_INSTRUCTIONS } from '@myco-server-worker/core/session-instructions.js';
import { NO_BODY_FOR_GRANT, NO_STATUS_MESSAGE, skillBodyLocation } from '@myco-server-worker/mcp/tools/skills.js';
import { INSTRUCTIONS_TEMPLATE_LEAF, settingsWriter } from '@myco-server-worker/core/settings.js';
import { callTool, FIRST_MODERN_REVISION, SERVED_PROTOCOL_VERSIONS, SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_MAX_BYTES } from '@myco-server-worker/mcp/server.js';
import { issueExternalGrant, revokeExternalGrant, rotateExternalGrant } from '@myco-server-worker/auth/grants.js';
import { MAX_BODY_BYTES } from '@myco-server-worker/ingest/body.js';
import { EXTERNAL_TOOLS, externalDefinitions, isExternalCall } from '@myco-server-worker/mcp/external.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { launchQueued, recordDispatch, returnToQueue } from '@myco-server-worker/db/runs/claim.js';
import { TASK_TOOLS } from '@myco-server-worker/core/task-catalogue.js';
import type { ServedTool } from '@myco-server-worker/core/tool-catalogue.js';
import { NO_OP, TOOL_REGISTRY, opOf } from '@myco-server-worker/mcp/registry.js';
import { runAllowlist, runDefinitions } from '@myco-server-worker/mcp/run-surface.js';
import { createServer, NO_LIVE_RUN } from '@myco-server-worker/pipeline.js';
import { handlePromptContext } from '@myco-server-worker/api/recall.js';
import { asCaller, askAsMachine } from './helpers/capture.js';
import { blobPost, envelope, memberHeaders, RETIRED_BYTE_CEILING, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { semanticRecall } from './helpers/semantic-recall.js';
import { changingAtStatement, failingStatementCall } from './helpers/store-faults.js';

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

  it('authenticates projectless discovery without creating a project', async () => {
    const { env, t1, sqlite } = await setup();
    const before = sqlite.query('SELECT COUNT(*) AS count FROM projects').get();
    const anonymous = await worker.fetch(new Request('https://s/mcp', { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4' }, body: rpc('tools/list') }), env);
    const noProject = await worker.fetch(post(t1.token, rpc('tools/list'), { [PROJECT_HEADER]: '' }), env);
    const initialized = await worker.fetch(post(t1.token, rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'global-test', version: '1' } }), { [PROJECT_HEADER]: '' }), env);
    expect({ anonymous: anonymous.status, listed: noProject.status, tools: ((await noProject.json()) as any).result.tools.map((t: any) => t.name), name: ((await initialized.json()) as any).result.serverInfo.name, projects: sqlite.query('SELECT COUNT(*) AS count FROM projects').get() })
      .toEqual({ anonymous: 401, listed: 200, tools: TOOL_DEFINITIONS.map(d => d.name), name: 'myco', projects: before });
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

  it('requires an explicit existing project for projectless calls', async () => {
    const { env, t1, call, sqlite } = await setup();
    const before = sqlite.query('SELECT COUNT(*) AS count FROM projects').get();
    await call(t1.token, 'myco_spores', { op: 'list' });
    const refused = await Promise.all([{ op: 'list' }, { op: 'list', project: 'unknown_project' }].map(async (args) => ((await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_spores', arguments: args }), { [PROJECT_HEADER]: '' }), env)).json()) as any).result.structuredContent.result.code));
    const named = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_spores', arguments: { op: 'list', project: FIXTURE_PROJECT } }), { [PROJECT_HEADER]: '' }), env);
    const malformed = await worker.fetch(post(t1.token, rpc('tools/list'), { [PROJECT_HEADER]: 'invalid project' }), env);
    expect({ refused, total: ((await named.json()) as any).result.structuredContent.result.total, projects: sqlite.query('SELECT COUNT(*) AS count FROM projects').get(), header: ((await malformed.json()) as any).error.data.code })
      .toEqual({ refused: ['invalid_input', 'invalid_input'], total: 0, projects: before, header: 'project_header' });
  });

  it('refuses a body that is not JSON-RPC as a parse error at 400, in the same envelope', async () => {
    const { env, t1 } = await setup();
    for (const body of ['not json', '{"hello":1}', '[]']) {
      const res = await worker.fetch(post(t1.token, body), env);
      const answer = await res.json() as any;
      expect({ body, status: res.status, code: answer.error?.data?.code }).toEqual({ body, status: 400, code: 'parse' });
    }
  });

  it('lists the seven tools as the definitions declare them', async () => {
    const { env, t1 } = await setup();
    const res = await worker.fetch(post(t1.token, rpc('tools/list')), env);
    expect({ status: res.status, tools: ((await res.json()) as any).result.tools }).toEqual({ status: 200, tools: TOOL_DEFINITIONS.map((d) => {
      const op = d.inputSchema.properties.op;
      const unserved = UNSERVED_OPS[d.name];
      const inputSchema = op?.enum && unserved
        ? { ...d.inputSchema, properties: { ...d.inputSchema.properties, op: { ...op, enum: op.enum.filter((value) => typeof value === 'string' && !Object.hasOwn(unserved, value)) } } }
        : d.inputSchema;
      return { name: d.name, description: d.description, inputSchema, annotations: d.annotations };
    }) });
  });

  it('answers an unknown tool as a JSON-RPC error, and bad arguments, an undeclared op, and a not-yet-served op as refused results naming their code', async () => {
    const { call, t1 } = await setup();
    const missing = await call(t1.token, 'myco_search');
    expect({ unknown: (await call(t1.token, 'myco_nope')).error.data.code, missing: { isError: missing.body.result.isError, text: JSON.parse(missing.body.result.content[0].text), code: missing.result.code }, purge: (await call(t1.token, 'myco_sessions', { op: 'purge' })).result.code, search: (await call(t1.token, 'myco_search', { query: 'anything' })).result, control: (await call(t1.token, 'myco_search', { query: 'a\u0000b' })).result, notifications: (await call(t1.token, 'myco_cortex', { op: 'notifications' })).result.code, skill: (await call(t1.token, 'myco_search', { query: 'q', type: 'skill' })).result.code })
      .toEqual({ unknown: 'unknown_tool', missing: { isError: true, text: missing.result, code: 'invalid_input' }, purge: 'invalid_input', search: expect.objectContaining({ hits: [], mode: 'fts', provider_unavailable: true }), control: expect.objectContaining({ code: 'invalid_input', error: expect.stringContaining('control characters') }), notifications: 'not_served', skill: 'invalid_input' });
    for (const [name, args] of [['myco_plans', { op: 'delete', id: 'x' }], ['myco_cortex', { op: 'digest' }]] as const)
      expect((await call(t1.token, name, args)).result, name).toMatchObject({ code: 'not_served', error: expect.stringContaining('not offered') });
  });

  it('records, reads, lists, supersedes and consolidates spores under the built-in user agent', async () => {
    const { call, sqlite, t1 } = await setup();
    const saved = (await call(t1.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'the first thing', tags: ['a', 'b'] })).result;
    const got = (await call(t1.token, 'myco_spores', { op: 'get', id: saved.id })).result;
    expect({ type: saved.observation_type, status: saved.status, shape: /^gotcha-[0-9a-f]{8}$/.test(saved.id), row: sqlite.query(`SELECT agent_id, session_id, tags FROM spores WHERE id = ?`).get(saved.id), got: { id: got.id, observation_type: got.observation_type, content: got.content, superseded_by: got.superseded_by } })
      .toEqual({ type: 'gotcha', status: 'active', shape: true, row: { agent_id: 'user', session_id: null, tags: 'a, b' }, got: { id: saved.id, observation_type: 'gotcha', content: 'the first thing', superseded_by: [] } });

    const second = (await call(t1.token, 'myco_spores', { op: 'save', type: 'decision', content: 'the second thing' })).result;
    const superseded = (await call(t1.token, 'myco_spores', { op: 'supersede', old_spore_id: saved.id, new_spore_id: second.id, expect_revision: 0, reason: 'replaced' })).result;
    expect({ superseded, by: (await call(t1.token, 'myco_spores', { op: 'get', id: saved.id })).result.superseded_by, events: (sqlite.query(`SELECT COUNT(*) c FROM resolution_events WHERE spore_id = ?`).get(saved.id) as any).c }).toEqual({ superseded: { old_spore: saved.id, new_spore: second.id, status: 'superseded' }, by: [second.id], events: 1 });

    const listed = (await call(t1.token, 'myco_spores', { op: 'list', status: 'active' })).result;
    expect({ total: listed.total, ids: listed.spores.map((s: any) => s.id), hasMore: listed.has_more, cursor: listed.cursor })
      .toEqual({ total: 1, ids: [second.id], hasMore: false, cursor: null });
    const firstPage = (await call(t1.token, 'myco_spores', { op: 'list', limit: 1 })).result;
    const nextPage = (await call(t1.token, 'myco_spores', { op: 'list', limit: 1, cursor: firstPage.cursor })).result;
    expect({ first: firstPage.spores.map((s: any) => s.id), next: nextPage.spores.map((s: any) => s.id), more: [firstPage.has_more, nextPage.has_more] })
      .toEqual({ first: [second.id], next: [saved.id], more: [true, false] });
    // A text match is a search, and offsets are retired: each is refused with the call to make instead.
    const searched = await call(t1.token, 'myco_spores', { op: 'list', search: 'second' });
    expect({ code: searched.result?.code, message: searched.result?.error })
      .toEqual({ code: 'invalid_input', message: expect.stringMatching(/^Not read: myco_spores list; search is not a list filter.*Next call: myco_search \{"query":"second","type":"spore","mode":"fts"\}\.$/) });
    expect({ filtered: (await call(t1.token, 'myco_spores', { op: 'list', search: 'second', status: 'active', observation_type: 'decision' })).result?.error, offset: (await call(t1.token, 'myco_spores', { op: 'list', offset: 1 })).result?.error, cursor: (await call(t1.token, 'myco_spores', { op: 'list', cursor: 'nope' })).result.error })
      .toEqual({ filtered: expect.stringMatching(/Next call: myco_search \{"query":"second","type":"spore","mode":"fts","status":"active","observation_type":"decision"\}\.$/), offset: expect.stringMatching(/Next call: myco_spores \{"op":"list","cursor":/), cursor: expect.stringMatching(/^Not read: cursor "nope".*Next call: myco_spores/) });
    const consolidated = (await call(t1.token, 'myco_spores', { op: 'consolidate', source_spore_ids: [second.id], consolidated_content: 'wisdom', observation_type: 'wisdom' })).result;
    expect({ sources: consolidated.sources_consolidated, status: consolidated.status, stored: (sqlite.query(`SELECT status FROM spores WHERE id = ?`).get(second.id) as any).status }).toEqual({ sources: 1, status: 'consolidated', stored: 'consolidated' });

    expect({ get: (await call(t1.token, 'myco_spores', { op: 'get', id: 'nope' })).result, obsolete: (await call(t1.token, 'myco_spores', { op: 'obsolete', id: 'nope', reason: 'r' })).result }).toEqual({ get: { ok: false, error: 'Spore not found' }, obsolete: { ok: false, error: 'spore_id not found' } });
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

  it('saves a plan by its file on the key a member hook derives, updates it on a second save, and reads it back with its content and tags', async () => {
    const { call, sqlite, t1 } = await setup();
    const first = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', source_path: 'docs/plans/x.md', content: '- [x] one\n- [ ] two', title: 'X', tags: ['t1'] })).result;
    expect({ ok: first.ok, id: first.id, logical_key: first.logical_key, status: first.status, tags: first.tags, session: first.session_id }).toEqual({ ok: true, id: await uuidv5('plan', 'proj_1', 'docs/plans/x.md'), logical_key: 'path:docs/plans/x.md', status: 'active', tags: ['t1'], session: 'sess_a' });

    const listed = (await call(t1.token, 'myco_plans', { op: 'list' })).result;
    expect(listed).toEqual({ plans: [{ id: first.id, title: 'X', status: 'active', progress: '1/2', prompt_id: null, tags: ['t1'], created_at: first.created_at,
      updated_at: first.updated_at, preview: '- [x] one - [ ] two' }], has_more: false, cursor: null, body_call: PLAN_BODY_CALL });

    const missingSession = (await call(t1.token, 'myco_plans', { op: 'save', id: first.id, status: 'in_progress' })).result;
    const updated = (await call(t1.token, 'myco_plans', { op: 'save', id: first.id, session_id: 'sess_a', status: 'in_progress' })).result;
    expect({ missingSession, updated: { ok: updated.ok, id: updated.id, status: updated.status, title: updated.title }, plans: (sqlite.query(`SELECT COUNT(*) c FROM plans`).get() as any).c })
      .toEqual({ missingSession: { ok: false, error: 'session_id is required for op: save' }, updated: { ok: true, id: first.id, status: 'in_progress', title: 'X' }, plans: 1 });

    expect((await call(t1.token, 'myco_plans', { op: 'save', id: first.id, session_id: 'sess_a', status: 'all' })).result).toEqual({ ok: false, error: 'status must be one of: active, in_progress, completed, abandoned' });
    const got = (await call(t1.token, 'myco_plans', { op: 'get', id: first.id })).result;
    const byKey = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'primary', content: 'p' })).result;
    expect({ content: got.content, progress: got.progress, status: got.status, id: byKey.id, logical_key: byKey.logical_key, missing: (await call(t1.token, 'myco_plans', { op: 'get', id: 'nope' })).result, unnamed: (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', content: 'c' })).result })
      .toEqual({ content: '- [x] one\n- [ ] two', progress: '1/2', status: 'in_progress', id: await uuidv5('plan-key', 'proj_1', 'primary'), logical_key: 'session:sess_a:key:primary', missing: { ok: false, error: 'Plan not found' }, unnamed: { ok: false, error: 'source_path or plan_key is required when creating a new plan' } });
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

  it('saves a plan the size the payload cap admits, and saves another past the retired 1 GiB ceiling (#1416)', async () => {
    const { call, sqlite, t1 } = await setup();
    const big = (await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'big', content: 'x'.repeat(200_000) })).result;
    sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE id = ?`).run(RETIRED_BYTE_CEILING, t1.tokenId);
    const past = await call(t1.token, 'myco_plans', { op: 'save', session_id: 'sess_a', plan_key: 'more', content: 'y'.repeat(1000) });
    expect({ big: big.ok, past: { status: past.status, ok: past.result.ok } }).toEqual({ big: true, past: { status: 200, ok: true } });
  });

  it('lists and reads sessions in the member-side shape, filtered in the query', async () => {
    const { call, sqlite, t1 } = await setup();
    const insert = sqlite.query(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES (1, 'proj_1', ?, 'machine_1', ?, ?, ?, 'claude-code', ?, ?, ?)`);
    insert.run('s_open', t1.tokenId, 1_000, Date.now(), 'main', 1_000, null);
    insert.run('s_done', t1.tokenId, 2_000, 2_000, 'feature', 2_000, 3_000);
    sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, prompts, user_prompts, tool_calls, updated_at)
      VALUES ('proj_1', 's_open', 'live', 1, 1, 1, 0, 1), ('proj_1', 's_done', 'live', 1, 2, 2, 1, 1)`);
    sqlite.query(`UPDATE sessions SET title = 'Fixed the parser', summary = 'What happened.', titled_at = 4000 WHERE session_id = 's_done'`).run();
    const all = (await call(t1.token, 'myco_sessions')).result;
    expect(all.sessions.map((s: any) => [s.id, s.status, s.user, s.title, s.summary])).toEqual([['s_done', 'completed', 'machine_1', 'Fixed the parser', 'What happened.'], ['s_open', 'active', 'machine_1', null, '']]);
    expect({ abandoned: (await call(t1.token, 'myco_sessions', { status: 'abandoned' })).result, branch: (await call(t1.token, 'myco_sessions', { branch: 'main' })).result.sessions.map((s: any) => s.id), completed: (await call(t1.token, 'myco_sessions', { status: 'completed' })).result.sessions.map((s: any) => s.id), since: (await call(t1.token, 'myco_sessions', { since: new Date(1_500).toISOString() })).result.sessions.map((s: any) => s.id) })
      .toEqual({ abandoned: { ok: false, error: 'status must be active or completed' }, branch: ['s_open'], completed: ['s_done'], since: ['s_done'] });
    const first = (await call(t1.token, 'myco_sessions', { limit: 1 })).result;
    const next = (await call(t1.token, 'myco_sessions', { limit: 1, cursor: first.cursor })).result;
    expect([first.sessions[0].id, next.sessions[0].id, next.cursor]).toEqual(['s_done', 's_open', null]);
    const got = (await call(t1.token, 'myco_sessions', { op: 'get', id: 's_done' })).result;
    expect({ id: got.id, ended_at: got.ended_at, prompts: got.prompt_count, counts: got.counts, missing: (await call(t1.token, 'myco_sessions', { op: 'get', id: 'nope' })).result })
      .toEqual({ id: 's_done', ended_at: 3_000, prompts: 2, counts: { prompts: 2, promptEntries: 2, userPrompts: 0, mycoCalls: 0, failedTools: 0, toolCalls: 1, responses: 0, plans: 0, attachments: 0 }, missing: { ok: false, error: 'Session not found' } });
  });

  it('opens a found conversation through session and card pointers, with paged turn and reply reads', async () => {
    const f = await setup();
    const { call, t1 } = f;
    const promptId = crypto.randomUUID();
    for (const [eventId, kind, payload] of [
      [crypto.randomUUID(), 'prompt', { promptId, text: 'cobalt question', origin: 'user' }],
      [crypto.randomUUID(), 'response', { responseId: crypto.randomUUID(), promptId, text: 'cobalt answer' }],
      [crypto.randomUUID(), 'tool.use', { toolCallId: crypto.randomUUID(), promptId, toolName: 'Bash', input: { command: 'pwd' }, success: true }],
    ] as const) {
      const res = await worker.fetch(new Request('https://s/events', { method: 'POST', headers: memberHeaders(t1.token), body: JSON.stringify(envelope({ eventId, kind, payload })) }), f.env);
      expect(res.status).toBe(200);
    }
    await publishFixture(f);
    const session = (await call(t1.token, 'myco_sessions', { op: 'get', id: 'sess_1' })).result;
    const turn = (await call(t1.token, 'myco_sessions', { op: 'get', id: 'sess_1', prompt_id: promptId })).result;
    const replies = (await call(t1.token, 'myco_sessions', { op: 'get', id: 'sess_1', prompt_id: promptId, collection: 'responses' })).result;
    expect({ promptId: session.turns.rows[0].promptId, question: turn.prompt.text, answer: turn.responses[0].text, tools: turn.tools, replies: replies.rows.map((r: any) => r.text), cursor: replies.cursor, foreign: (await call(t1.token, 'myco_sessions', { op: 'get', id: 'sess_1', prompt_id: promptId, project: 'proj_2' })).result.ok })
      .toEqual({ promptId, question: 'cobalt question', answer: 'cobalt answer', tools: expect.objectContaining({ total: 1, complete: true, byTool: [{ toolName: 'Bash', count: 1 }] }), replies: ['cobalt answer'], cursor: null, foreign: false });
  });

  it('answers the instructions template beside the Project id: Myco’s own until an owner writes one', async () => {
    const { call, db, t1 } = await setup();
    // The default op: an agent that names none is answered the standing guidance.
    const own = (await call(t1.token, 'myco_cortex')).result;
    await settingsWriter(db).setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, '# Keep the plan current.', 'mem_machine_1', 10);
    const written = (await call(t1.token, 'myco_cortex', { op: 'instructions' })).result;
    const other = (await call(t1.token, 'myco_cortex', { project: 'proj_2' })).result;
    const activity = (await call(t1.token, 'myco_cortex', { op: 'projects_activity' })).result;
    await db.prepare(`INSERT INTO sessions(project_id, session_id, created_by_token_id, first_received_at, last_received_at)
      VALUES('proj_2', 'empty', ?1, ?2, ?2)`).bind(t1.tokenId, Date.now()).run();
    expect({ own, written, other, ids: activity.projects.map((p: any) => p.id).sort(), again: (await call(t1.token, 'myco_cortex', { op: 'projects_activity' })).result.projects })
      .toEqual({ own: { content: DEFAULT_SESSION_INSTRUCTIONS, project_id: 'proj_1', configured: true }, written: { content: '# Keep the plan current.', project_id: 'proj_1', configured: true }, other: { content: '# Keep the plan current.', project_id: 'proj_2', configured: true }, ids: ['proj_1', 'proj_2'], again: activity.projects });
  });

  it('serializes every result as JSON, beside the structured result', async () => {
    const { env, t1 } = await setup();
    const cortex = await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_cortex', arguments: {} })), env)).json() as any;
    const plans = await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: {} })), env)).json() as any;
    expect({ cortex: JSON.parse(cortex.result.content[0].text), plans: { text: plans.result.content[0].text, structured: plans.result.structuredContent } }).toEqual({ cortex: cortex.result.structuredContent.result, plans: { text: JSON.stringify(NO_PLANS), structured: { result: NO_PLANS } } });
  });

  it('reads skills and runs in the member-side shapes', async () => {
    const { call, sqlite, t1 } = await setup();
    // Skills are the files the plugin ships, not rows: the answer is the same on
    // a Deployment that has never stored anything, which is the state a fresh
    // install is in when an agent makes its first call.
    const listed = (await call(t1.token, 'myco_skills')).result;
    const first = SHIPPED_SKILLS[0];
    const got = (await call(t1.token, 'myco_skills', { op: 'get', id: first.name })).result;
    // No body: the catalogue is bundled into the Worker script, whose size
    // ceiling is a free-tier tripwire. A member holds every body under its Myco
    // home, so it is told where rather than refused.
    expect({ tables: sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('skill_records','skill_candidates','skill_lineage','skill_usage')").all(), names: listed.map((s: any) => s.name), shaped: listed.every((s: any) => s.description.length > 0 && s.when_to_use.length > 0 && s.content === undefined), skill: { name: got.name, at: got.body_at, body: 'content' in got }, missing: (await call(t1.token, 'myco_skills', { op: 'get', id: 'nope' })).result, filtered: (await call(t1.token, 'myco_skills', { op: 'list', status: 'active' })).result, runs: (await call(t1.token, 'myco_agent')).result, run: (await call(t1.token, 'myco_agent', { op: 'run', id: 'nope' })).result })
      .toEqual({ tables: [], names: SHIPPED_SKILLS.map((s) => s.name), shaped: true, skill: { name: first.name, at: skillBodyLocation(first.name), body: false }, missing: { ok: false, error: 'Skill not found' }, filtered: { ok: false, error: NO_STATUS_MESSAGE }, runs: { ok: true, op: 'runs', data: { runs: [], cursor: null } }, run: { ok: false, op: 'run', error: 'run not found' } });
    sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('evolver', 'evolver', 'built-in', 1, 0)`).run();
    const seedRun = sqlite.query(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', ?, ?, 'digest', 'completed', ?)`);
    seedRun.run('r_user', 'user', 1_000);
    seedRun.run('r_evolver', 'evolver', 2_000);
    const page = (await call(t1.token, 'myco_agent', { limit: 1 })).result.data;
    const next = (await call(t1.token, 'myco_agent', { limit: 1, cursor: page.cursor })).result.data;
    expect({ page: [page.runs[0].id, next.runs[0].id, next.cursor], filtered: (await call(t1.token, 'myco_agent', { agent_id: 'user', limit: 1 })).result.data.runs.map((r: any) => r.id) })
      .toEqual({ page: ['r_evolver', 'r_user', null], filtered: ['r_user'] });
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

  it('reads another Project through the tenancy argument without creating one, and answers an unknown Project as absent', async () => {
    const { call, sqlite, t1 } = await setup();
    const before = (sqlite.query(`SELECT COUNT(*) c FROM projects`).get() as any).c;
    expect({ other: (await call(t1.token, 'myco_plans', { project: 'proj_2' })).result, unknown: await Promise.all(['myco_plans', 'myco_sessions', 'myco_agent'].map(async (name) => (await call(t1.token, name, { project: 'proj_unknown' })).result)), projects: (sqlite.query(`SELECT COUNT(*) c FROM projects`).get() as any).c })
      .toEqual({ other: NO_PLANS, unknown: [MISSING, MISSING, MISSING], projects: before });
  });

  it('serves the protocol revisions before the modern era only: a server/discover probe is answered method-not-found, so every client runs the initialize handshake', async () => {
    const { env, t1 } = await setup();
    const probe = await worker.fetch(post(t1.token, rpc('server/discover', {})), env);
    const body = await probe.json() as any;
    const init = await worker.fetch(post(t1.token, rpc('initialize', { protocolVersion: SERVED_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 't', version: '0' } })), env);
    expect({ served: SERVED_PROTOCOL_VERSIONS.length > 0, modern: SERVED_PROTOCOL_VERSIONS.filter((v) => v >= FIRST_MODERN_REVISION), probe: { status: probe.status, code: body.error?.code, id: body.id }, version: ((await init.json()) as any).result.protocolVersion })
      .toEqual({ served: true, modern: [], probe: { status: 200, code: -32601, id: 1 }, version: SERVED_PROTOCOL_VERSIONS[0] });
  });

  it('tells a client what Myco is and how tenancy works, in the handshake, under the ceiling that rides every one', async () => {
    const { env, t1 } = await setup();
    const init = await worker.fetch(post(t1.token, rpc('initialize', { protocolVersion: SERVED_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 't', version: '0' } })), env);
    const instructions = ((await init.json()) as any).result.instructions as string;
    expect({ bytes: Buffer.byteLength(SERVER_INSTRUCTIONS, 'utf8') <= SERVER_INSTRUCTIONS_MAX_BYTES, instructions, writes: instructions.includes('Writes always name a project.'), reads: instructions.includes('Without a default, every call must name a project.') })
      .toEqual({ bytes: true, instructions: SERVER_INSTRUCTIONS, writes: true, reads: true });
  });

  it('answers a storage failure inside a call as a retryable JSON-RPC error at 503', async () => {
    // Keyed on a tool whose default op reads storage. `myco_skills` answers from
    // the shipped catalogue and issues no query, so a fault injected on its
    // former table would never fire and this gate would pass while proving
    // nothing.
    const e = sqliteEnv();
    const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const fault = failingStatementCall(e.db, 'sessionBrowse.start', 1, { error: () => new Error('storage is away') });
    e.env.MYCO_DB = fault.store;
    const res = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: {} })), e.env);
    const body = await res.json() as any;
    expect({ failed: fault.failures() > 0, status: res.status, retry: res.headers.get('retry-after') !== null, code: body.error?.data?.code }).toEqual({ failed: true, status: 503, retry: true, code: 'unavailable' });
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
  it('lists its tools as the member side declares them, narrowed to the ops it answers, and answers every allowlisted read in the member-side shape', async () => {
    const { env, db, grant, callAs, memberCall } = await grantSetup();
    const listed = await (await worker.fetch(grantRequest(grant.key, rpc('tools/list')), env)).json() as any;
    expect({ names: listed.result.tools.map((t: any) => t.name).sort(), tools: listed.result.tools }).toEqual({ names: [...EXTERNAL_TOOLS].sort(), tools: externalDefinitions().map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema, annotations: d.annotations })) });
    await memberCall('myco_spores', { op: 'save', type: 'gotcha', content: 'seen by the bot', project: 'proj_1' });
    await settingsWriter(db).setLeaf(INSTRUCTIONS_TEMPLATE_LEAF, 'the standing guidance', 'mem_machine_1', 10);
    const spores = await callAs(grant.key, 'myco_spores', { op: 'list' });
    const got = (await callAs(grant.key, 'myco_spores', { op: 'get', id: spores.result.spores[0].id })).result;
    expect({ total: spores.result.total, content: spores.result.spores[0].content, got: got.content, listedAuthor: spores.result.spores.map((s: any) => 'author' in s), grantAuthor: 'author' in got, memberAuthor: 'author' in (await memberCall('myco_spores', { op: 'get', id: spores.result.spores[0].id })).result, plans: (await callAs(grant.key, 'myco_plans', { op: 'list' })).result, sessions: (await callAs(grant.key, 'myco_sessions', {})).result, skills: (await callAs(grant.key, 'myco_skills', { op: 'list' })).result.map((s: any) => s.name) })
      .toEqual({ total: 1, content: 'seen by the bot', got: 'seen by the bot', listedAuthor: [false], grantAuthor: false, memberAuthor: true, plans: NO_PLANS, sessions: { sessions: [], cursor: null }, skills: SHIPPED_SKILLS.map((s) => s.name) });
    // An access key holds no copy of any body, so for a skill it is not sent it
    // is told that rather than handed a path to a file it does not have.
    const grantGot = (await callAs(grant.key, 'myco_skills', { op: 'get', id: SHIPPED_SKILLS.find((s) => s.name !== 'myco')!.name })).result;
    expect({ body: grantGot.body, at: grantGot.body_at, instructions: (await callAs(grant.key, 'myco_cortex', { op: 'instructions' })).result.content })
      .toEqual({ body: NO_BODY_FOR_GRANT, at: undefined, instructions: 'the standing guidance' });
    expect((await callAs(grant.key, 'myco_search', { query: 'seen' })).result.hits).toMatchObject([{ type: 'spore', id: spores.result.spores[0].id }]);
  });

  it('sends an access key the Myco skill, over the skills extension and over the tool alike, and an enrolled machine neither', async () => {
    const { env, t1, grant, callAs } = await grantSetup();
    const connect = async (headers: Record<string, string>) => {
      const client = new Client({ name: 't', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL('https://s/mcp'), { requestInit: { headers: { 'cf-connecting-ip': '1.2.3.4', ...headers } }, fetch: async (url, init) => worker.fetch(new Request(url, init), env) }));
      return new SkillsClient(client);
    };
    const skills = await connect({ authorization: `Bearer ${grant.key}` });
    const [skill] = (await skills.list()).skills;
    expect({ supported: skills.supported, name: skill!.frontmatter.name }).toEqual({ supported: true, name: 'myco' });
    const uris = (skill!.resources as Array<{ uri: string }>).map(({ uri }) => uri);
    // The client refuses a file whose digest or size is not the one the skill lists.
    const files = await Promise.all(uris.map(async (uri) => (await skills.read(skill!, uri)).text));
    const main = (await callAs(grant.key, 'myco_skills', { op: 'get', id: 'myco' })).result;
    const references = await Promise.all(main.references.map(async (id: string) => (await callAs(grant.key, 'myco_skills', { op: 'get', id })).result.body));
    expect([main.body, ...references]).toEqual(files);
    expect((await connect(memberHeaders(t1.token) as Record<string, string>)).supported).toBe(false);
  });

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

  it('records use once per interval, keys the limiter on the grant id, never charges the source bucket, and issues no write but that record on any allowlisted read', async () => {
    const { db, grant, callAs, memberCall, lastUsed, tokenKeys, sourceKeys, executed } = await grantSetup();
    const spore = (await memberCall('myco_spores', { op: 'save', type: 'gotcha', content: 'seed', project: 'proj_1' })).result.id as string;
    const plan = (await memberCall('myco_plans', { op: 'save', content: '# p', session_id: 'sess-seed', plan_key: 'seed', project: 'proj_1' })).result;
    const from = executed.length;
    const keysFrom = tokenKeys.length;
    await callAs(grant.key, 'myco_plans', { op: 'list' });
    const first = lastUsed();
    expect(typeof first).toBe('number');
    const reads: Array<[string, Record<string, unknown>]> = [
      ['myco_sessions', {}], ['myco_skills', {}], ['myco_spores', {}], ['myco_cortex', {}], ['myco_search', { query: 'q' }],
      ['myco_spores', { op: 'get', id: spore }], ['myco_plans', { op: 'get', id: plan.id }], ['myco_skills', { op: 'get', id: SHIPPED_SKILLS[0].name }], ['myco_sessions', { op: 'get', id: 'sess-seed' }], ['myco_cortex', { op: 'instructions' }],
    ];
    for (const [name, args] of reads) {
      const res = await callAs(grant.key, name, args);
      expect({ name, args, answered: res.error === undefined && (res.body.result?.isError !== true || res.result?.code === 'not_served') }).toEqual({ name, args, answered: true });
    }
    expect({ used: lastUsed(), onlyGrant: executed.slice(from).filter((sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)).every((sql) => /UPDATE external_grants/.test(sql)), recorded: executed.slice(from).some((sql) => /UPDATE external_grants/.test(sql)), tokenKeys: [...new Set(tokenKeys.slice(keysFrom))], sourceKeys })
      .toEqual({ used: first, onlyGrant: true, recorded: true, tokenKeys: [grant.id], sourceKeys: [] });
  });

  it('refuses a revoked grant and a rotated grant\'s predecessor with 401, admits the successor, and charges the source bucket for a key it does not hold', async () => {
    const { env, db, grant, callAs, now, sourceKeys } = await grantSetup();
    const rotated = await rotateExternalGrant(db, { projectId: 'proj_1' }, grant.id, 'mem_machine_1', now);
    const predecessor = (await worker.fetch(grantRequest(grant.key, rpc('tools/list')), env)).status;
    const successor = (await callAs(rotated!.key, 'myco_plans', { op: 'list' })).result;
    await revokeExternalGrant(db, { projectId: 'proj_1' }, rotated!.id, 'mem_machine_1', now);
    expect({ predecessor, successor, revoked: (await worker.fetch(grantRequest(rotated!.key, rpc('tools/list')), env)).status, sourceKeys }).toEqual({ predecessor: 401, successor: NO_PLANS, revoked: 401, sourceKeys: ['1.2.3.4', '1.2.3.4'] });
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

  it('refuses an over-cap body in the answered shape, keeps reading an archived Project, and answers a storage fault or a limiter fault as a retryable 503', async () => {
    const { env, sqlite, grant, callAs } = await grantSetup();
    const capped = await worker.fetch(grantRequest(grant.key, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(MAX_BODY_BYTES) } })), env);
    expect({ status: capped.status, code: ((await capped.json()) as any).error?.data?.code }).toEqual({ status: 400, code: 'body_cap' });
    sqlite.query(`UPDATE projects SET archived_at = 1, archived_by = 'mem_machine_1' WHERE project_id = 'proj_1'`).run();
    expect((await callAs(grant.key, 'myco_plans', { op: 'list' })).result).toEqual(NO_PLANS);

    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try {
      const faulty = await grantSetup();
      const sessions = failingStatementCall(faulty.db, 'sessionBrowse.start', 1, { error: () => new Error('storage is away') });
      faulty.env.MYCO_DB = sessions.store;
      const fault = await worker.fetch(grantRequest(faulty.grant.key, rpc('tools/call', { name: 'myco_sessions', arguments: {} })), faulty.env);
      expect({ failed: sessions.failures() > 0, status: fault.status, retry: fault.headers.get('retry-after') !== null, code: ((await fault.json()) as any).error?.data?.code, logged: lines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'mcp_error').map((e) => ({ grantId: e.grantId, memberId: e.memberId })) })
        .toEqual({ failed: true, status: 503, retry: true, code: 'unavailable', logged: [{ grantId: faulty.grant.id, memberId: undefined }] });

      const limiterless = await grantSetup();
      limiterless.env.TOKEN_LIMIT = { limit: async () => { throw new Error('limiter is away'); } };
      const early = await worker.fetch(grantRequest(limiterless.grant.key, rpc('tools/list')), limiterless.env);
      expect({ status: early.status, retry: early.headers.get('retry-after') !== null, logged: lines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'request_error').map((e) => e.grantId) }).toEqual({ status: 503, retry: true, logged: [limiterless.grant.id] });
    } finally {
      console.log = original;
    }
  });

  it('names a served tool or the literal unknown in telemetry, never the caller\'s text, counts a refusal by its code and writes no line for a success', async () => {
    const { serverEnv, grant, callAs } = await grantSetup();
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

  it('resolves a member read by any spelling of the remote its Project holds', async () => {
    const { sqlite, call, t1 } = await setup();
    held(sqlite);
    expect({ header: (await call(t1.token, 'myco_sessions', {}, { [PROJECT_HEADER]: SSH_ON_443 })).result, named: await Promise.all([REMOTE, SSH_ON_443].map(async (project) => (await call(t1.token, 'myco_sessions', { project })).result)), foreign: (await call(t1.token, 'myco_sessions', { project: 'git@github.com:someone/else.git' })).result })
      .toEqual({ header: { sessions: [], cursor: null }, named: [{ sessions: [], cursor: null }, { sessions: [], cursor: null }], foreign: MISSING });
  });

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

  it('admits a run naming its own Project by remote', async () => {
    const { sqlite, harness, dispatch, call } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    held(sqlite);
    expect((await call(harness.token, 'myco_run_spores', { op: 'list', project: REMOTE })).error).toBeUndefined();
  });
});

/** Every `(tool, op)` the registry keys, as the registry resolves it. */
const everyRegistryCall = (): Array<{ tool: string; op: string; args: Record<string, unknown> }> =>
  Object.entries(TOOL_REGISTRY).flatMap(([tool, entry]) =>
    Object.keys(entry.ops).map((op) => ({ tool, op, args: op === NO_OP ? { query: 'x' } : { op, id: 'x', content: 'x', type: 'gotcha', query: 'x' } })));

describe('POST /mcp over a run credential', () => {
  it('lists exactly the run surface its task declares, with each op enum narrowed, and lists nothing for a task with no mapped tools', async () => {
    const { harness, dispatch, list } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP);
    const listed = await list(harness.token);
    const expected = runDefinitions(runAllowlist(TASK_TOOLS[SWEEP], { dryRun: false }),SWEEP);
    const spores = listed.body.result.tools.find((t: any) => t.name === 'myco_spores');
    expect({ status: listed.status, tools: listed.body.result.tools, names: listed.body.result.tools.map((t: any) => t.name).sort(), ops: [...spores.inputSchema.properties.op.enum].sort() })
      .toEqual({ status: 200, tools: expected.map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema, annotations: d.annotations })), names: ['myco_run', 'myco_run_learning', 'myco_run_sessions', 'myco_run_spores', 'myco_search', 'myco_spores'], ops: ['consolidate', 'obsolete', 'save', 'supersede'] });

    // A task that declares no tools of its own still closes: `report` is the run
    // protocol rather than a task capability.
    for (const task of ['embedding-reconcile']) {
      const h = await runSetup();
      await h.dispatch(h.harness, 'run_x', task);
      expect({ task, tools: (await h.list(h.harness.token)).body.result.tools.map((t: any) => t.name) }).toEqual({ task, tools: ['myco_run'] });
      const from = h.executed.length;
      expect({ task, code: (await h.call(h.harness.token, 'myco_spores', { op: 'list' })).error.data.code }).toEqual({ task, code: 'unknown_tool' });
      expect({ task, writes: h.writes(from) }).toEqual({ task, writes: [] });
    }
  });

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

  it("authorizes extraction save and consolidate only from this run's served sessions", async () => {
    const { harness, member, dispatch, call, sqlite, executed, serve } = await runSetup();
    await dispatch(harness, 'run_1', SWEEP, { sessionId: null });
    const args = { op: 'save', type: 'gotcha', content: 'Learned from the whole session', session_id: 'sess_1' };
    expectRunRefusal((await call(harness.token, 'myco_spores', { ...args, session_id: undefined })).result, 'session_id is missing', { tool: 'myco_run_learning', op: 'material', page: 1 });
    expectRunRefusal((await call(harness.token, 'myco_spores', args)).result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
    expect(sqlite.query('SELECT * FROM run_served_material').all()).toEqual([]);
    const from = executed.length;
    const [served] = await serve();
    expect(executed.slice(from).filter(sql => /INSERT INTO run_served_material/.test(sql))).toHaveLength(1);
    expect(sqlite.query('SELECT served_id,run_id,session_id,record_id FROM run_served_material').all())
      .toEqual([{served_id:served!.servedId,run_id:'run_1',session_id:'sess_1',record_id:'p_1'}]);
    const saved = (await call(harness.token, 'myco_spores', args)).result;
    const combined = (await call(harness.token, 'myco_spores', {
      op: 'consolidate', source_spore_ids: [{ id: saved.id, revision: 0 }], consolidated_content: 'Session wisdom', observation_type: 'wisdom', session_id: 'sess_1',
    })).result;
    const read = (await call(member.token, 'myco_spores', { op: 'get', id: saved.id })).result;
    expect({ saved: saved.id, combined: combined.new_spore_id, spores: sqlite.query('SELECT DISTINCT session_id, prompt_id FROM spores').all(), read, prompt: 'prompt_id' in read })
      .toEqual({ saved: expect.any(String), combined: expect.any(String), spores: [{ session_id: 'sess_1', prompt_id: null }], read: expect.objectContaining({ session_id: 'sess_1', source_created_at: RUN_NOW - 10_000 }), prompt: false });
    sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      VALUES ('proj_1','other-session','m1','tok_1',1,1)`);
    sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,status,started_at) VALUES ('proj_1','other-run','myco-agent','completed',1)`);
    sqlite.run(`INSERT INTO run_served_material(project_id,served_id,run_id,session_id,record_id,served_at)
      VALUES ('proj_1','other-served','other-run','other-session','other-prompt',1)`);
    for (const sessionId of ['missing-session', 'other-session']) {
      expectRunRefusal((await call(harness.token, 'myco_spores', { ...args, session_id: sessionId })).result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
      expectRunRefusal((await call(harness.token, 'myco_spores', {
        op: 'consolidate', source_spore_ids: [{ id: combined.new_spore_id, revision: 0 }], consolidated_content: 'Unserved', observation_type: 'wisdom', session_id: sessionId,
      })).result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
    }
    expect((await call(harness.token, 'myco_spores', { ...args, project: 'proj_2' })).result).toEqual(MISSING);
    sqlite.run(`INSERT INTO session_tombstones(project_id,session_id,reason,created_at,created_by) VALUES ('proj_1','sess_1','deleted',1,'mem_machine_1')`);
    expectRunRefusal((await call(harness.token, 'myco_spores', args)).result, 'session_id not served to this run', { tool: 'myco_run_learning', op: 'material', page: 1 });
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
    const { harness, dispatch, call, sqlite, serve } = await runSetup();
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

  it('attributes extraction writes to the run and its named source while preserving member authorship', async () => {
    const { harness, member, dispatch, call, sqlite } = await runSetup();
    sqlite.run(`UPDATE schema_meta SET value = ? WHERE key = 'ledger_enabled_at'`, [String(Date.now() + 60_000)]);
    await dispatch(harness, 'run_1', SWEEP);
    const saved = (await call(harness.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'seen by the run', prompt_id: 'p_1' })).result;
    const second = (await call(harness.token, 'myco_spores', { op: 'save', type: 'decision', content: 'the successor', prompt_id: 'p_1' })).result;
    expect({ row: sqlite.query(`SELECT agent_id, author, session_id, prompt_id FROM spores WHERE id = ?`).get(saved.id), status: (await call(harness.token, 'myco_spores', { op: 'supersede', old_spore_id: saved.id, new_spore_id: second.id, expect_revision: 0, reason: 'replaced' })).result.status, event: sqlite.query(`SELECT agent_id, author, session_id FROM resolution_events WHERE spore_id = ?`).get(saved.id) })
      .toEqual({ row: { agent_id: 'myco-agent', author: 'run_1', session_id: 'sess_1', prompt_id: null }, status: 'superseded', event: { agent_id: 'myco-agent', author: 'run_1', session_id: 'sess_1' } });
    expectRunRefusal((await call(harness.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'x', session_id: 'sess_other', prompt_id: 'p_1' })).result, 'session_id not found', { tool: 'myco_spores', op: 'save' });
    // A run reads a body through its own bounded inventory, not the member tool.
    expect((await call(harness.token, 'myco_run_spores', { op: 'get', id: saved.id })).result.spore.author).toBe('run_1');

    const mine = (await call(member.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'seen by a person' })).result;
    expect(sqlite.query(`SELECT agent_id, author FROM spores WHERE id = ?`).get(mine.id)).toEqual({ agent_id: 'user', author: 'mem_machine_1' });
  });

  it('keeps titling on its dispatch session without requiring extraction citation authority', async () => {
    const f = await runSetup();
    const { harness, dispatch, call, sqlite, serve } = f;
    sqlite.run('DELETE FROM session_prompts');
    sqlite.run(queueFixtureEvents("kind='prompt'"));
    await publishFixture(f);
    await dispatch(harness, 'run_1', 'title-summary');
    sqlite.run(`UPDATE agent_runs SET run_context = ? WHERE id = 'run_1'`, [JSON.stringify({ session_id: 'sess_1', mode: 'claim', timeoutSeconds: 300 })]);
    expect({ material: (await call(harness.token, 'myco_run_sessions', { op: 'material' })).result, titled: (await call(harness.token, 'myco_run_sessions', { op: 'title', title: 'Session title', summary: 'Session summary' })).result, save: (await call(harness.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'not a titling operation' })).error.data.code, served: sqlite.query('SELECT * FROM run_served_material').all() })
      .toEqual({ material: expect.objectContaining({ session_id: 'sess_1', prompt_count: 1 }), titled: expect.objectContaining({ written: true }), save: 'unknown_tool', served: [] });
  });

  it('keeps a seeding write attributed to its run when its dispatch session is absent', async () => {
    const { harness, dispatch, call, sqlite, serve } = await runSetup();
    await dispatch(harness, 'run_1', 'vault-seed', { sessionId: 'sess_missing' });
    const saved = (await call(harness.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'orphaned dispatch' })).result;
    expect(sqlite.query(`SELECT author, session_id FROM spores WHERE id = ?`).get(saved.id)).toEqual({ author: 'run_1', session_id: null });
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
  const expectRefusedByName = (tool: string, answered: { status: number; result?: any }) => {
    expect({ tool, status: answered.status, code: answered.result?.code, names: String(answered.result?.error).includes(`'${STRAY}'`) })
      .toEqual({ tool, status: 200, code: 'invalid_input', names: true });
  };

  it('for a member, on every served tool, naming the key and the declared set', async () => {
    const { t1, call } = await setup();
    for (const d of TOOL_DEFINITIONS) {
      const answered = await call(t1.token, d.name, { ...(d.name === 'myco_search' ? { query: 'anything' } : {}), [STRAY]: 'x' });
      expectRefusedByName(d.name, answered);
      expect(answered.result.error).toContain(Object.keys(d.inputSchema.properties).join(', '));
    }
  });

  it('for a key that is a name on Object.prototype, which a prototype-walking check would admit', async () => {
    const { t1, call } = await setup();
    for (const key of ['constructor', 'toString', 'hasOwnProperty']) {
      const answered = await call(t1.token, 'myco_plans', JSON.parse(`{"op":"list","${key}":"x"}`));
      expect({ key, code: answered.result?.code, names: String(answered.result?.error).includes(`'${key}'`) }).toEqual({ key, code: 'invalid_input', names: true });
    }
    // The protocol transport's own parse turns an own `__proto__` key into a prototype before the validator sees it; the validator refuses it when handed the parsed body directly.
    const definition = TOOL_DEFINITIONS.find((d) => d.name === 'myco_plans')!;
    expect(() => validateInput(definition, JSON.parse('{"op":"list","__proto__":"x"}'))).toThrow("Unknown argument '__proto__'");
  });

  it('for a member mis-spelling the tenancy key, naming it: a write is not told its Project is missing, and a read cannot silently land on the header Project', async () => {
    const { t1, call } = await setup();
    for (const [name, args] of [['myco_spores', { op: 'save', type: 'gotcha', content: 'x' }], ['myco_sessions', { op: 'list' }]] as const)
      expect((await call(t1.token, name, { ...args, project_id: FIXTURE_PROJECT })).result, name).toMatchObject({ code: 'invalid_input', error: expect.stringContaining("'project_id'") });
  });

  it('for a run and for a grant, on a tool on their surface, with the same shape', async () => {
    const run = await runSetup();
    await run.dispatch(run.harness, 'run_1', SWEEP);
    expectRefusedByName('myco_run_spores', await run.call(run.harness.token, 'myco_run_spores', { op: 'list', [STRAY]: 'x' }));
    const { grant, callAs } = await grantSetup();
    expectRefusedByName('myco_spores', await callAs(grant.key, 'myco_spores', { op: 'list', [STRAY]: 'x' }));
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
      expect((await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 0 })).result.status).toBe('obsolete');
      const stale = (await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 1 })).result;
      expectRunRefusal(stale, 'source is obsolete at revision 1; expected active at revision 1', { tool: 'myco_run_spores', op: 'get', id: saved.id });
      expect(stale).toMatchObject({ status: 'obsolete', revision: 1, reason: 'source is obsolete at revision 1; expected active at revision 1' });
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

  it('requires every run to name the revision it read, and refuses a stale one', async () => {
    const f = await runSetup();
    try {
      await f.dispatch(f.harness, 'run_1', SWEEP);
      const saved = (await f.call(f.member.token, 'myco_spores', { op: 'save', type: 'gotcha', content: 'old run' })).result;
      const obsolete = { op: 'obsolete', id: saved.id, reason: 'retired' };
      expectRunRefusal((await f.call(f.harness.token, 'myco_spores', obsolete)).result, 'expect_revision is required', { tool: 'myco_spores', op: 'obsolete' });
      const stale = (await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 1 })).result;
      expectRunRefusal(stale, 'source is active at revision 0; expected active at revision 1', { tool: 'myco_run_spores', op: 'get', id: saved.id });
      expect(stale).toMatchObject({ status: 'active', revision: 0, reason: 'source is active at revision 0; expected active at revision 1' });
      expect((await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 0 })).result.status).toBe('obsolete');
      expectRunRefusal((await f.call(f.harness.token, 'myco_spores', { ...obsolete, expect_revision: 1 })).result, 'source is obsolete at revision 1; expected active at revision 1', { tool: 'myco_run_spores', op: 'get', id: saved.id });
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
