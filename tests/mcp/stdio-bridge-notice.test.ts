/**
 * `myco mcp` keeps the Deployment connection hint across a rebuild, so after
 * the server's tools change the agent still receives the notice and the result.
 */
import { afterEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL } from '@myco/member/credential.js';
import { REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';

const CLI = path.resolve('packages/myco/src/cli.ts');
const TOKEN = MYCO_TOKENS.member.format('A'.repeat(43));
const HINT = 'mcp-session-id';
const roots: string[] = [];
const stops: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function fakeDeployment() {
  let digest = 'aaaaaaaaaaaaaaaa';
  let issued = '';
  let failNextList = false;
  let listedAfterNotice = false;
  const seen: Array<{ method: string; hint: string | null }> = [];
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(request) {
      if (new URL(request.url).pathname === '/health') return Response.json({ status: 'ok' });
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
      const message = await request.json() as { jsonrpc: '2.0'; id?: number | string; method: string; params?: { protocolVersion?: string; arguments?: { op?: string } } };
      const hint = request.headers.get(HINT);
      seen.push({ method: message.method, hint });
      if (request.headers.get('authorization') !== `Bearer ${TOKEN}`) return new Response(null, { status: 401 });
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === 'initialize') {
        issued = `1.${crypto.randomUUID()}.${digest}`;
        return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '1' } } }, { headers: { [HINT]: issued } });
      }
      if (message.method === 'tools/list' && failNextList) { failNextList = false; return new Response('unavailable', { status: 503 }); }
      if (message.method === 'tools/list') listedAfterNotice = true;
      const result = message.method === 'tools/list' ? { tools: [{ name: 'myco_plans', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'listed' }], structuredContent: { result: { plans: [] } } };
      const body = { jsonrpc: '2.0', id: message.id, result };
      // A call whose answer, headers included, arrives only after the rebuild, so only request ownership keeps it.
      if (message.params?.arguments?.op === 'slow') { while (!listedAfterNotice) await Bun.sleep(20); await Bun.sleep(300); return Response.json(body); }
      const stale = hint !== null && hint.endsWith(`.${digest}`) === false && /^1\.[0-9a-f-]{36}\.[0-9a-f]{16}$/.test(hint);
      if (message.method === 'tools/call' && stale && (request.headers.get('accept') ?? '').includes('text/event-stream')) {
        const encoder = new TextEncoder();
        return new Response(new ReadableStream({
          async start(controller) {
            controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`));
            const deadline = Date.now() + 5_000;
            while (!listedAfterNotice && Date.now() < deadline) await Bun.sleep(20);
            controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(body)}\n\n`));
            controller.close();
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json(body);
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen, change() { digest = 'bbbbbbbbbbbbbbbb'; }, failRefresh() { failNextList = true; listedAfterNotice = false; }, issued: () => issued };
}

async function connect(args: string[], env: Record<string, string>, cwd: string, rootsList?: string[]) {
  const client = new Client({ name: 'notice-agent', version: '1' }, rootsList === undefined ? {} : { capabilities: { roots: { listChanged: true } } });
  if (rootsList !== undefined) client.setRequestHandler('roots/list', async () => ({ roots: rootsList.map((uri) => ({ uri })) }));
  const notices: string[] = [];
  client.setNotificationHandler('notifications/tools/list_changed', async () => { notices.push('changed'); });
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd, env, stderr: 'pipe' });
  await client.connect(transport, { timeout: 10_000 });
  stops.push(() => client.close());
  return { client, notices };
}

async function rebuildAndCall(kind: 'plain' | 'roots') {
  const fake = fakeDeployment();
  const home = scratch('myco-bridge-home-');
  const cwd = scratch('myco-bridge-cwd-');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') env[key] = value;
  env.MYCO_HOME = home;
  env.MYCO_NO_AUTO_SPAWN = '1';
  let args: string[];
  if (kind === 'plain') {
    env[ENV_SERVER_URL] = fake.url; env[ENV_MEMBER_TOKEN] = TOKEN; env[ENV_PROJECT] = 'proj_1';
    args = [CLI, 'mcp', '--credential', 'env'];
  } else {
    writeRegistryEntry({ version: REGISTRY_VERSION, root: cwd, projectId: 'proj_1', serverUrl: fake.url, token: TOKEN, machineId: 'machine', joinedAt: 1, updatedAt: Date.now() }, { mycoHome: home });
    args = [CLI, 'mcp', '--credential', 'registry', '--client-roots'];
  }
  const { client, notices } = await connect(args, env, cwd, kind === 'roots' ? [`file://${cwd}`] : undefined);
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['myco_plans']);
  const held = fake.issued();
  fake.change();
  fake.failRefresh();
  const order: string[] = [];
  // Like Claude Code, the agent lists its tools again on the notice; the first list fails, so the bridge rebuilds while the call's answer is still held.
  client.setNotificationHandler('notifications/tools/list_changed', async () => { notices.push('changed'); order.push('notice'); void client.callTool({ name: 'myco_plans', arguments: { op: 'slow' } }).then(() => order.push('slow')); void client.listTools().then(({ tools }) => order.push(`listed ${tools.length}`)); });
  const answered = await client.callTool({ name: 'myco_plans', arguments: { op: 'list' } });
  order.push('result');
  const deadline = Date.now() + 2_000;
  while (!order.includes('slow') && Date.now() < deadline) await Bun.sleep(20);
  expect({ plans: (answered.structuredContent as { result: { plans: unknown[] } }).result.plans, notices, order, calls: fake.seen.filter((row) => row.method === 'tools/call').length, hints: [...new Set(fake.seen.filter((row) => row.method !== 'initialize').slice(1).map((row) => row.hint))], inits: fake.seen.filter((row) => row.method === 'initialize').map((row) => row.hint) })
    .toEqual({ plans: [], notices: ['changed'], order: ['notice', 'listed 1', 'result', 'slow'], calls: 2, hints: [held], inits: [null] });
}

it.skipIf(process.platform === 'win32')('keeps the connection hint across a plain rebuild and delivers the notice with the result', async () => {
  await rebuildAndCall('plain');
}, 20_000);

it.skipIf(process.platform === 'win32')('keeps the connection hint across a roots rebuild and delivers the notice with the result', async () => {
  await rebuildAndCall('roots');
}, 20_000);
