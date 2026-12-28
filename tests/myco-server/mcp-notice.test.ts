/**
 * `POST /mcp` tells a connected client that its tool list can change, and
 * puts `notifications/tools/list_changed` in front of a later tool call whose
 * connection hint names another digest of this caller's tools.
 */
import { describe, expect, it } from 'bun:test';

import worker from '@myco-server-worker/index.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';

import { issueMemberToken } from './helpers/member-token.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { failingStatementCall } from './helpers/store-faults.js';

const HINT = 'mcp-session-id';
const SSE = 'application/json, text/event-stream';
const INIT = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'notice-test', version: '1' } };
const LIST = { name: 'myco_plans', arguments: { op: 'list' } };
type Env = ReturnType<typeof sqliteEnv>['env'];

const rpc = (method: string, params?: unknown, id: number = 1) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const post = (token: string, body: string, extra: Record<string, string> = {}) =>
  new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token, extra), body });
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

describe('POST /mcp tool-list notice', () => {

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
});
