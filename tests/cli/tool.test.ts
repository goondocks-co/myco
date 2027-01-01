import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/tool.js';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL } from '@myco/member/credential.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';

let root: string;
let restore: () => void;
let written: string[];
let write: ReturnType<typeof spyOn>;
let server: ReturnType<typeof Bun.serve>;
let calls: unknown[];
let cwd: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-tool-cli-'));
  restore = bindSandboxChildHome(root);
  cwd = process.cwd(); process.chdir(root);
  written = []; calls = [];
  write = spyOn(process.stdout, 'write').mockImplementation((chunk, ...args: unknown[]) => {
    written.push(String(chunk));
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  });
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    expect(request.headers.get('authorization')).toBe('Bearer ' + MYCO_TOKENS.member.format('m'.repeat(43)));
    const body = await request.json() as { id?: number; method: string; params?: unknown };
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (body.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } };
    else if (body.method === 'tools/list') result = { tools: [{ name: 'fixture_tool', inputSchema: { type: 'object' } }] };
    else {
      calls.push(body.params);
      const params = body.params as { name: string; arguments: unknown };
      result = params.name === 'retryable'
        ? { isError: true, content: [{ type: 'text', text: 'Body is pending; try again shortly.' }], structuredContent: { result: { ok: false, code: 'run_body_unavailable', error: 'Body is pending; try again shortly.', retryable: true } } }
        : { content: [{ type: 'text', text: 'Display text' }], structuredContent: { result: params.arguments } };
    }
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  } });
  process.env[ENV_SERVER_URL] = 'http://127.0.0.1:' + server.port;
  process.env[ENV_MEMBER_TOKEN] = MYCO_TOKENS.member.format('m'.repeat(43));
  process.env[ENV_PROJECT] = 'proj_fixture';
});
afterEach(async () => {
  await server.stop(true); write.mockRestore(); process.chdir(cwd);
  for (const key of [ENV_SERVER_URL, ENV_MEMBER_TOKEN, ENV_PROJECT]) delete process.env[key];
  restore(); process.exitCode = 0; fs.rmSync(root, { recursive: true, force: true });
});
const invoke = async (args: string[]) => {
  await run([...args, '--credential', 'env'], path.join(root, '.myco'));
  return JSON.parse(written.join(''));
};
it('flushes a large structured result before returning', async () => {
  const value = { text: 'x'.repeat(100_000) };
  expect((await invoke(['call', 'fixture_tool', '--input', JSON.stringify(value)])).result).toEqual(value);
});
it('refuses to call tools without a credential on a member home', async () => {
  fs.mkdirSync(path.join(process.env.MYCO_HOME!, 'member'), { recursive: true });
  fs.writeFileSync(path.join(process.env.MYCO_HOME!, 'member', 'cutover.json'), '{}');
  await run(['list', '--json'], path.join(root, '.myco'));
  expect(JSON.parse(written.join('')).error.code).toBe('member_home');
  expect(calls).toHaveLength(0);
  expect(process.exitCode).toBe(1);
});

it('preserves a refusal code and retryability from the server', async () => {
  expect(await invoke(['call', 'retryable'])).toMatchObject({ ok: false, tool: 'retryable', error: { code: 'run_body_unavailable', message: 'Body is pending; try again shortly.', retryable: true } });
  expect(process.exitCode).toBe(1);
});

it('says whether another tool’s file can be used, without asking a server', async () => {
  const file = path.join(root, 'desk.json');
  const said = async (content: unknown) => {
    fs.writeFileSync(file, JSON.stringify(content)); written.length = 0; process.exitCode = 0;
    await run(['check', file], path.join(root, '.myco'));
    return { exit: process.exitCode, text: written.join('') };
  };
  const desk = { format: 1, id: 'desk', name: 'Desk', recognise: { servers: ['desk'] } };
  expect(await said(desk)).toMatchObject({ exit: 0 });
  const wrong = await said({ ...desk, recognise: { servers: ['hypha'] } });
  expect([wrong.exit, wrong.text.includes('recognise.servers')]).toEqual([1, true]);
  expect(calls).toHaveLength(0);
});
