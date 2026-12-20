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

const HINT = 'mcp-session-id';
const SSE = 'application/json, text/event-stream';
const INIT = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'notice-test', version: '1' } };

const rpc = (method: string, params?: unknown, id: number = 1) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

const post = (token: string, body: string, extra: Record<string, string> = {}) =>
  new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token, extra), body });

const grantPost = (key: string, body: string, extra: Record<string, string> = {}) =>
  new Request('https://s/mcp', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'cf-connecting-ip': '1.2.3.4', ...extra }, body });

function otherDigest(hint: string): string {
  const last = hint.at(-1) === '0' ? '1' : '0';
  return `${hint.slice(0, -1)}${last}`;
}

function sseMessages(text: string): unknown[] {
  return text.split('\n\n').filter((block) => block.trim() !== '').map((block) => {
    const data = block.split('\n').find((line) => line.startsWith('data: '));
    if (data === undefined) throw new Error(`event stream block has no data: ${block}`);
    return JSON.parse(data.slice('data: '.length));
  });
}

async function setup() {
  const e = sqliteEnv();
  const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
  const t2 = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
  return { ...e, t1, t2 };
}

async function initialize(env: unknown, token: string, extra: Record<string, string> = {}) {
  const response = await worker.fetch(post(token, rpc('initialize', INIT), extra), env);
  const hint = response.headers.get(HINT);
  const body = await response.json() as { result?: { capabilities?: { tools?: { listChanged?: boolean } } } };
  return { response, hint, body };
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
    expect(first.response.status).toBe(200);
    expect(first.body.result?.capabilities?.tools?.listChanged).toBe(true);
    expect(first.hint).toEqual(expect.any(String));
    expect(second.hint).toEqual(expect.any(String));
    expect(first.hint).not.toBe(second.hint);
    expect(first.hint!.slice(-16)).toBe(second.hint!.slice(-16));
  });

  it('answers a tool call whose hint names this server\'s tools as JSON, the same as a call with no hint', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const plain = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE }), env);
    const held = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE, [HINT]: hint! }), env);
    expect(plain.headers.get('content-type')).toContain('application/json');
    expect(held.headers.get('content-type')).toContain('application/json');
    expect(await held.json()).toEqual(await plain.json());
  });

  it('puts the tool-list notice in front of a tool call whose hint names another digest, keeping the request id and the result', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const today = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }, 7)), env);
    const expected = await today.json();
    const changed = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }, 7), { accept: SSE, [HINT]: otherDigest(hint!) }), env);
    expect(changed.status).toBe(200);
    expect(changed.headers.get('content-type')).toContain('text/event-stream');
    expect(sseMessages(await changed.text())).toEqual([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      expected,
    ]);
  });

  it('puts the notice in front of a refused tool and of a tool this caller cannot call', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const stale = { accept: SSE, [HINT]: otherDigest(hint!) };
    const refusedToday = await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: { op: 'purge' } })), env)).json();
    const unknownToday = await (await worker.fetch(post(t1.token, rpc('tools/call', { name: 'not_a_tool', arguments: {} })), env)).json();
    const refused = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: { op: 'purge' } }), stale), env);
    const unknown = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'not_a_tool', arguments: {} }), stale), env);
    expect(sseMessages(await refused.text())).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, refusedToday]);
    expect(sseMessages(await unknown.text())).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, unknownToday]);
  });

  it('keeps a late storage failure as a retryable JSON answer even when the hint names another digest', async () => {
    const e = sqliteEnv();
    const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const { hint } = await initialize(e.env, t1.token);
    const fault = failingStatementCall(e.db, 'sessionBrowse.start', 1, { error: () => new Error('storage is away') });
    e.env.MYCO_DB = fault.store;
    const res = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_sessions', arguments: {} }), { accept: SSE, [HINT]: otherDigest(hint!) }), e.env);
    expect(fault.failures()).toBeGreaterThan(0);
    const body = await res.json() as { error?: { data?: { code?: string } } };
    expect({ status: res.status, json: res.headers.get('content-type')?.includes('application/json') === true, retry: res.headers.get('retry-after') !== null, code: body.error?.data?.code })
      .toEqual({ status: 503, json: true, retry: true, code: 'unavailable' });
  });

  it('answers JSON when the client does not accept an event stream, including a missing, wildcard, or zero-quality Accept', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const stale = otherDigest(hint!);
    const call = (accept?: string) => worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), {
      [HINT]: stale, ...(accept === undefined ? {} : { accept }),
    }), env);
    for (const accept of [undefined, 'application/json', '*/*', 'text/event-stream;q=0', 'application/json, text/event-stream;q=0']) {
      const res = await call(accept);
      expect({ accept, status: res.status, type: res.headers.get('content-type')?.includes('application/json') }).toEqual({ accept, status: 200, type: true });
      expect((await res.json() as { id: number }).id).toBe(1);
    }
  });

  it('answers a batch, a missing hint and an unreadable hint as JSON even when the client accepts an event stream', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const batch = await worker.fetch(post(t1.token, `[${rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }, 1)},${rpc('tools/list', {}, 2)}]`, { accept: SSE, [HINT]: otherDigest(hint!) }), env);
    const missing = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE }), env);
    const unreadable = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE, [HINT]: 'not-a-hint' }), env);
    expect(batch.headers.get('content-type')).toContain('application/json');
    expect(Array.isArray(await batch.json())).toBe(true);
    expect(missing.headers.get('content-type')).toContain('application/json');
    expect((await missing.json() as { result: unknown }).result).toBeDefined();
    expect(unreadable.headers.get('content-type')).toContain('application/json');
    expect((await unreadable.json() as { result: unknown }).result).toBeDefined();
  });

  it('does not treat the hint as a permission, a session, or a 404, and keeps the request\'s default Project', async () => {
    const { env, t1, t2 } = await setup();
    const first = await initialize(env, t1.token);
    const other = await initialize(env, t2.token);
    const stolen = await worker.fetch(post(t2.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE, [HINT]: first.hint! }), env);
    expect(stolen.status).toBe(200);
    expect((await stolen.json() as { result: { structuredContent: { result: { plans: unknown[] } } } }).result.structuredContent.result.plans).toEqual([]);
    const unnamed = await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), {
      accept: SSE, [HINT]: otherDigest(first.hint!), [PROJECT_HEADER]: 'proj_1',
    }), env);
    expect(unnamed.status).toBe(200);
    const messages = sseMessages(await unnamed.text()) as Array<{ result?: { structuredContent?: { result?: { plans?: unknown[] } } } }>;
    expect(messages[1]?.result?.structuredContent?.result?.plans).toEqual([]);
    const unknown = await worker.fetch(post(t1.token, rpc('tools/list'), { [HINT]: other.hint! }), env);
    expect(unknown.status).toBe(200);
  });

  it('does not write the connection hint into request logs', async () => {
    const { env, t1 } = await setup();
    const { hint } = await initialize(env, t1.token);
    const lines: string[] = [];
    const original = console.log;
    console.log = (line: unknown) => { lines.push(String(line)); };
    try {
      await worker.fetch(post(t1.token, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE, [HINT]: otherDigest(hint!) }), env);
    } finally {
      console.log = original;
    }
    expect(lines.join('\n')).not.toContain(hint!);
    expect(lines.join('\n')).not.toContain(otherDigest(hint!));
  });

  it('gives a grant and a run their own initialize hint, and notices a later call whose hint names another digest', async () => {
    const member = await setup();
    const memberHint = (await initialize(member.env, member.t1.token)).hint!;
    const grantEnv = sqliteEnv();
    await issueMemberToken(grantEnv.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const grant = await issueExternalGrant(grantEnv.db, { projectId: 'proj_1' }, 'review bot', 'mem_machine_1', Date.now());
    const grantInit = await worker.fetch(grantPost(grant.key, rpc('initialize', INIT)), grantEnv.env);
    const grantHint = grantInit.headers.get(HINT);
    expect(((await grantInit.json()) as { result: { capabilities: { tools: { listChanged: boolean } } } }).result.capabilities.tools.listChanged).toBe(true);
    expect(grantHint!.slice(-16)).not.toBe(memberHint.slice(-16));
    const grantCall = await worker.fetch(grantPost(grant.key, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }), { accept: SSE, [HINT]: otherDigest(grantHint!) }), grantEnv.env);
    expect(sseMessages(await grantCall.text())[0]).toEqual({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

    const run = await runSetup();
    const runInit = await worker.fetch(post(run.harness.token, rpc('initialize', INIT)), run.env);
    const runHint = runInit.headers.get(HINT);
    expect(((await runInit.json()) as { result: { capabilities: { tools: { listChanged: boolean } } } }).result.capabilities.tools.listChanged).toBe(true);
    expect(runHint!.slice(-16)).not.toBe(memberHint.slice(-16));
    const runToday = await (await worker.fetch(post(run.harness.token, rpc('tools/call', { name: 'myco_run_spores', arguments: { op: 'list', project: 'proj_1' } })), run.env)).json();
    const runChanged = await worker.fetch(post(run.harness.token, rpc('tools/call', { name: 'myco_run_spores', arguments: { op: 'list', project: 'proj_1' } }), { accept: SSE, [HINT]: otherDigest(runHint!) }), run.env);
    expect(sseMessages(await runChanged.text())).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, runToday]);
  });
});
