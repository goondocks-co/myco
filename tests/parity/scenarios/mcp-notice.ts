import { expect } from 'bun:test';
import { type ParityScenario, type ParityTarget } from '../harness.ts';

const HINT = 'mcp-session-id';
const SSE = 'application/json, text/event-stream';
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'parity-notice', version: '1' } } };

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

async function mcp(target: ParityTarget, headers: Record<string, string>, body: unknown, extra: Record<string, string> = {}) {
  return fetch(`${target.url}/mcp`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
}

/**
 * A connected client learns that its tools changed: initialize names the
 * capability and a connection hint, a later call whose hint names another
 * digest is answered with the notice then the result, and clients that do
 * not take that form still get today's JSON.
 */
export const mcpNotice: ParityScenario = {
  name: 'mcp notice: initialize names a connection hint, a changed digest is answered with the tool-list notice then the result, and JSON stays JSON otherwise',
  async run(target: ParityTarget) {
    const member = target.memberHeaders();
    const started = await mcp(target, member, INIT);
    expect(started.status).toBe(200);
    const hint = started.headers.get(HINT);
    expect(hint).toEqual(expect.any(String));
    expect(((await started.json()) as { result: { capabilities: { tools: { listChanged?: boolean } } } }).result.capabilities.tools.listChanged).toBe(true);

    const call = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'myco_plans', arguments: { op: 'list', project: target.projectId } } };
    const today = await mcp(target, member, call, { accept: SSE, [HINT]: hint! });
    expect(today.headers.get('content-type')).toContain('application/json');
    const todayBody = await today.json();

    const changed = await mcp(target, member, call, { accept: SSE, [HINT]: otherDigest(hint!) });
    expect(changed.status).toBe(200);
    expect(changed.headers.get('content-type')).toContain('text/event-stream');
    expect(sseMessages(await changed.text())).toEqual([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      todayBody,
    ]);

    const jsonOnly = await mcp(target, member, call, { accept: 'application/json', [HINT]: otherDigest(hint!) });
    expect(jsonOnly.headers.get('content-type')).toContain('application/json');
    expect(await jsonOnly.json()).toEqual(todayBody);

    const missing = await mcp(target, member, call, { accept: SSE });
    expect(missing.headers.get('content-type')).toContain('application/json');
    const unreadable = await mcp(target, member, call, { accept: SSE, [HINT]: 'not-a-hint' });
    expect(unreadable.headers.get('content-type')).toContain('application/json');
    const batch = await mcp(target, member, [call, { jsonrpc: '2.0', id: 8, method: 'tools/list' }], { accept: SSE, [HINT]: otherDigest(hint!) });
    expect(batch.headers.get('content-type')).toContain('application/json');
    expect(Array.isArray(await batch.json())).toBe(true);

    const minted = await fetch(`${target.url}/api/projects/${target.projectId}/grants`, {
      method: 'POST',
      headers: { ...target.ownerHeaders(), origin: target.url, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'notice reviewer' }),
    });
    expect(minted.status).toBe(201);
    const { key } = await minted.json() as { key: string };
    const grantHeaders = target.grantHeaders(key);
    const grantInit = await mcp(target, grantHeaders, INIT);
    const grantHint = grantInit.headers.get(HINT);
    expect(grantHint).toEqual(expect.any(String));
    expect(grantHint!.slice(-16)).not.toBe(hint!.slice(-16));
    const grantCall = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'myco_plans', arguments: { op: 'list' } } };
    const grantToday = await (await mcp(target, grantHeaders, grantCall)).json();
    const grantChanged = await mcp(target, grantHeaders, grantCall, { accept: SSE, [HINT]: otherDigest(grantHint!) });
    expect(sseMessages(await grantChanged.text())).toEqual([
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      grantToday,
    ]);
  },
};
