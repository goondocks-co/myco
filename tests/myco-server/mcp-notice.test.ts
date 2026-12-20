/**
 * `POST /mcp` tells a connected client that its tool list can change, and
 * puts `notifications/tools/list_changed` in front of a later tool call whose
 * connection hint names another digest of this caller's tools.
 */
import { describe, expect, it } from 'bun:test';
import type { Database } from 'bun:sqlite';
import worker from '@myco-server-worker/index.js';
import { PROJECT_HEADER, HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { issueMemberToken } from './helpers/member-token.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { failingStatementCall } from './helpers/store-faults.js';
import { TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';
import { listedOfferForKind } from '@myco-server-worker/mcp/server.js';
import { digestOfOffer } from '@myco-server-worker/mcp/offer-hint.js';

const HINT = 'mcp-session-id';
const SSE = 'application/json, text/event-stream';
const INIT = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'notice-test', version: '1' } };
const LIST = { name: 'myco_plans', arguments: { op: 'list' } };
type Env = ReturnType<typeof sqliteEnv>['env'];

const rpc = (method: string, params?: unknown, id: number = 1) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const post = (token: string, body: string, extra: Record<string, string> = {}) =>
  new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token, extra), body });
const grantPost = (key: string, body: string, extra: Record<string, string> = {}) =>
  new Request('https://s/mcp', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'cf-connecting-ip': '1.2.3.4', ...extra }, body });
const otherDigest = (hint: string) => `${hint.slice(0, -1)}${hint.at(-1) === '0' ? '1' : '0'}`;
const jsonType = (res: Response) => res.headers.get('content-type')?.includes('application/json') === true;

function sseMessages(text: string): unknown[] {
  return text.split('\n\n').filter((block) => block.trim() !== '').map((block) => {
    const data = block.split('\n').find((line) => line.startsWith('data: '));
    if (data === undefined) throw new Error(`event stream block has no data: ${block}`);
    return JSON.parse(data.slice(6));
  });
}

async function setup() {
  const e = sqliteEnv();
  const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
  const t2 = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
  return { ...e, t1, t2 };
}

async function initialize(env: Env, token: string) {
  const response = await worker.fetch(post(token, rpc('initialize', INIT)), env);
  return { response, hint: response.headers.get(HINT)!, body: await response.json() as { result?: { capabilities?: { tools?: { listChanged?: boolean } } } } };
}

function catalogPrompts(sqlite: Database): void {
  sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, updated_at)
    SELECT DISTINCT project_id, session_id, 'live', 1, 1 FROM events WHERE kind='prompt'
    ON CONFLICT (project_id, session_id) DO UPDATE SET state = 'live', generation = 1`);
  sqlite.run(`INSERT OR IGNORE INTO session_prompts (project_id, session_id, generation, prompt_id, turn_key, ord, origin, created_at)
    SELECT project_id,session_id,1,json_extract(payload,'$.promptId'),COALESCE(json_extract(payload,'$.parentPromptId'),json_extract(payload,'$.promptId')),
      rowid,json_extract(payload,'$.origin'),created_at FROM events WHERE kind='prompt'`);
  sqlite.run(`DELETE FROM publish_queue WHERE event_id IN (SELECT event_id FROM events WHERE kind='prompt')`);
}

async function runSetup() {
  const e = sqliteEnv();
  const now = 1_700_000_000_000;
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'myco-agent', 'built-in', 1, ?)`, [now]);
  e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at)
                VALUES ('proj_1', 'sess_1', 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [now - 10_000, now, now - 10_000, now]);
  e.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'sess_1' AS session_id,'p_1' AS prompt_id,'e_1' AS event_id,'hello' AS text,'user' AS origin,'h_1' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [now - 5_000, now - 5_000, now - 5_000]);
  catalogPrompts(e.sqlite);
  await ensureMember(e.db, HARNESS_MEMBER_ID, Date.now(), 'member', 'harness runtime');
  const harness = await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, Date.now());
  expect(await recordDispatch(e.db, { projectId: 'proj_1' }, { id: 'run_1', agentId: 'myco-agent', task: 'extract-curate', provider: 'anthropic', model: null, runContext: JSON.stringify({ session_id: 'sess_1', timeoutSeconds: 300 }), dispatchedBy: harness.tokenId, startedAt: Date.now() })).toBe(true);
  e.sqlite.run(`UPDATE agent_runs SET status = ? WHERE project_id = ? AND id = ?`, ['running', 'proj_1', 'run_1']);
  return { ...e, harness };
}

describe('POST /mcp tool-list notice', () => {
  it('declares that the tool list can change and names a fresh connection hint on a successful initialize', async () => {
    const { env, t1 } = await setup();
    const first = await initialize(env, t1.token);
    const second = await initialize(env, t1.token);
    expect({ status: first.response.status, listChanged: first.body.result?.capabilities?.tools?.listChanged, distinct: first.hint !== second.hint, digest: first.hint.slice(-16) === second.hint.slice(-16) })
      .toEqual({ status: 200, listChanged: true, distinct: true, digest: true });
  });

  it('answers a tool call whose hint names this server\'s tools as JSON, the same as a call with no hint', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const plain = await worker.fetch(post(t1.token, rpc('tools/call', LIST), { accept: SSE }), env);
    const held = await worker.fetch(post(t1.token, rpc('tools/call', LIST), { accept: SSE, [HINT]: hint }), env);
    expect({ plain: jsonType(plain), held: jsonType(held), same: await held.json() }).toEqual({ plain: true, held: true, same: await plain.json() });
  });

  it('puts the tool-list notice in front of a tool call whose hint names another digest, keeping the request id and the result', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const expected = await (await worker.fetch(post(t1.token, rpc('tools/call', LIST, 7)), env)).json();
    const changed = await worker.fetch(post(t1.token, rpc('tools/call', LIST, 7), { accept: SSE, [HINT]: otherDigest(hint) }), env);
    expect({ status: changed.status, stream: changed.headers.get('content-type')?.includes('text/event-stream'), messages: sseMessages(await changed.text()) })
      .toEqual({ status: 200, stream: true, messages: [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, expected] });
  });

  it('puts the notice in front of a refused tool and of a tool this caller cannot call', async () => {
    const { env, t1 } = await setup();
    const stale = { accept: SSE, [HINT]: otherDigest((await initialize(env, t1.token)).hint) };
    const refusedToday = await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: { op: 'purge' } })), env)).json();
    const unknownToday = await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'not_a_tool', arguments: {} })), env)).json();
    expect(sseMessages(await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: { op: 'purge' } }), stale), env)).text()))
      .toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, refusedToday]);
    expect(sseMessages(await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'not_a_tool', arguments: {} }), stale), env)).text()))
      .toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, unknownToday]);
  });

  it('keeps a late storage failure as a retryable JSON answer even when the hint names another digest', async () => {
    const e = sqliteEnv();
    const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const { hint } = await initialize(e.env, t1.token);
    const fault = failingStatementCall(e.db, 'sessionBrowse.start', 1, { error: () => new Error('storage is away') });
    e.env.MYCO_DB = fault.store;
    const res = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: {} }), { accept: SSE, [HINT]: otherDigest(hint) }), e.env);
    const body = await res.json() as { error?: { data?: { code?: string } } };
    expect({ failures: fault.failures() > 0, status: res.status, json: jsonType(res), retry: res.headers.get('retry-after') !== null, code: body.error?.data?.code })
      .toEqual({ failures: true, status: 503, json: true, retry: true, code: 'unavailable' });
  });

  it('answers JSON when the client does not accept an event stream, including a missing, wildcard, quoted, or zero-quality Accept', async () => {
    const { env, t1 } = await setup();
    const stale = otherDigest((await initialize(env, t1.token)).hint);
    for (const accept of [undefined, 'application/json', '*/*', 'text/event-stream;q=0', 'text/event-stream;q = 0', 'application/json, text/event-stream;q=0', 'application/json;profile="foo,text/event-stream,bar"']) {
      const res = await worker.fetch(post(t1.token, rpc('tools/call', LIST), { [HINT]: stale, ...(accept === undefined ? {} : { accept }) }), env);
      expect({ accept, status: res.status, json: jsonType(res), id: (await res.json() as { id: number }).id }).toEqual({ accept, status: 200, json: true, id: 1 });
    }
  });

  it('keeps an SDK refusal of the request itself as JSON even when the hint names another digest', async () => {
    const { env, t1 } = await setup();
    const stale = { accept: SSE, [HINT]: otherDigest((await initialize(env, t1.token)).hint) };
    const refused = await worker.fetch(post(t1.token, rpc('tools/call', {}), stale), env);
    const body = await refused.json() as { id: number; error?: { code?: number } };
    expect({ status: refused.status, json: jsonType(refused), id: body.id, code: body.error?.code }).toEqual({ status: 200, json: true, id: 1, code: -32602 });
  });

  it('changes the member digest when only visibility changes and the raw definitions stay the same', async () => {
    const raw = JSON.stringify(TOOL_DEFINITIONS);
    const hidden = listedOfferForKind('member');
    const served = listedOfferForKind('member', [['myco_cortex', 'notifications']]);
    expect({ raw: JSON.stringify(TOOL_DEFINITIONS), changed: await digestOfOffer(hidden) !== await digestOfOffer(served) }).toEqual({ raw, changed: true });
  });

  it('answers a batch, a missing hint and an unreadable hint as JSON even when the client accepts an event stream', async () => {
    const { env, t1 } = await setup();
    const stale = otherDigest((await initialize(env, t1.token)).hint);
    const batch = await worker.fetch(post(t1.token, `[${rpc('tools/call', LIST, 1)},${rpc('tools/list', {}, 2)}]`, { accept: SSE, [HINT]: stale }), env);
    const missing = await worker.fetch(post(t1.token, rpc('tools/call', LIST), { accept: SSE }), env);
    const unreadable = await worker.fetch(post(t1.token, rpc('tools/call', LIST), { accept: SSE, [HINT]: 'not-a-hint' }), env);
    expect({ batch: jsonType(batch) && Array.isArray(await batch.json()), missing: jsonType(missing) && (await missing.json() as { result: unknown }).result !== undefined, unreadable: jsonType(unreadable) && (await unreadable.json() as { result: unknown }).result !== undefined })
      .toEqual({ batch: true, missing: true, unreadable: true });
  });

  it('does not treat the hint as a permission, a session, or a 404, and keeps the request\'s default Project', async () => {
    const { env, t1, t2 } = await setup();
    const first = await initialize(env, t1.token);
    const other = await initialize(env, t2.token);
    const stolen = await worker.fetch(post(t2.token, rpc('tools/call', LIST), { accept: SSE, [HINT]: first.hint }), env);
    const unnamed = await worker.fetch(post(t1.token, rpc('tools/call', LIST), { accept: SSE, [HINT]: otherDigest(first.hint), [PROJECT_HEADER]: 'proj_1' }), env);
    const unknown = await worker.fetch(post(t1.token, rpc('tools/list'), { [HINT]: other.hint }), env);
    expect({ stolen: stolen.status, plans: (await stolen.json() as { result: { structuredContent: { result: { plans: unknown[] } } } }).result.structuredContent.result.plans, unnamed: unnamed.status, kept: (sseMessages(await unnamed.text()) as Array<{ result?: { structuredContent?: { result?: { plans?: unknown[] } } } }>)[1]?.result?.structuredContent?.result?.plans, unknown: unknown.status })
      .toEqual({ stolen: 200, plans: [], unnamed: 200, kept: [], unknown: 200 });
  });

  it('does not write the connection hint into request logs', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try { await worker.fetch(post(t1.token, rpc('tools/call', LIST), { accept: SSE, [HINT]: otherDigest(hint) }), env); }
    finally { console.log = original; }
    expect({ held: lines.join('\n').includes(hint), other: lines.join('\n').includes(otherDigest(hint)) }).toEqual({ held: false, other: false });
  });

  it('gives a grant and a run their own initialize hint, and notices a later call whose hint names another digest', async () => {
    const member = await setup();
    const memberHint = (await initialize(member.env, member.t1.token)).hint;
    const grantEnv = sqliteEnv();
    await issueMemberToken(grantEnv.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const grant = await issueExternalGrant(grantEnv.db, { projectId: 'proj_1' }, 'review bot', 'mem_machine_1', Date.now());
    const grantInit = await worker.fetch(grantPost(grant.key, rpc('initialize', INIT)), grantEnv.env);
    const grantHint = grantInit.headers.get(HINT)!;
    expect({ listChanged: ((await grantInit.json()) as { result: { capabilities: { tools: { listChanged: boolean } } } }).result.capabilities.tools.listChanged, other: grantHint.slice(-16) !== memberHint.slice(-16) }).toEqual({ listChanged: true, other: true });
    expect(sseMessages(await (await worker.fetch(grantPost(grant.key, rpc('tools/call', LIST), { accept: SSE, [HINT]: otherDigest(grantHint) }), grantEnv.env)).text())[0])
      .toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    const run = await runSetup();
    const runInit = await worker.fetch(post(run.harness.token, rpc('initialize', INIT)), run.env);
    const runHint = runInit.headers.get(HINT)!;
    const runCall = { name: 'myco_run_spores', arguments: { op: 'list', project: 'proj_1' } };
    const runToday = await (await worker.fetch(post(run.harness.token, rpc('tools/call', runCall)), run.env)).json();
    expect({ listChanged: ((await runInit.json()) as { result: { capabilities: { tools: { listChanged: boolean } } } }).result.capabilities.tools.listChanged, other: runHint.slice(-16) !== memberHint.slice(-16), messages: sseMessages(await (await worker.fetch(post(run.harness.token, rpc('tools/call', runCall), { accept: SSE, [HINT]: otherDigest(runHint) }), run.env)).text()) })
      .toEqual({ listChanged: true, other: true, messages: [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, runToday] });
  });
});
