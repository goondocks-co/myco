import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
const WORK_TOKEN = MYCO_TOKENS.member.format('A'.repeat(43));
const PERSONAL_TOKEN = MYCO_TOKENS.member.format('B'.repeat(43));
import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parse as parseToml } from 'smol-toml';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { MemberMcpConflictError, SymbiontInstaller, resolveManagedBinaryPath } from '@myco/symbionts/installer.js';
import { managedBinaryPath } from '@myco/install/managed-binary.js';
import { REGISTRY_VERSION, writeRegistryEntry, deploymentPath } from '@myco/member/registry.js';
import { checkMemberMcpResolution } from '@myco/cli/doctor-member.js';
import { CREDENTIAL_FLAG, PROJECT_HEADER } from '@myco/member/constants.js';
import { sandboxChildEnv } from '../../scripts/test-environment.ts';
import { writeApprovedProjectPin } from '../support/project-runtime-pin.js';

const CLI = path.resolve('packages/myco/src/cli.ts');
const saved = { ...process.env };
let scratch: string;
let home: string;
let memberHome: string;
let work: string;
let personal: string;
const stops: Array<() => Promise<unknown> | void> = [];

function writeInScratch(file: string, write: (target: string) => void, expectedHome = memberHome): void {
  expect(file).toBe(managedBinaryPath(expectedHome, process.platform));
  const destination = fs.existsSync(file) ? fs.realpathSync(file) : path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  const relative = path.relative(scratch, destination);
  expect(relative.length > 0 && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)).toBe(true);
  write(file);
}

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-mcp-routing-')));
  home = path.join(scratch, 'home');
  memberHome = path.join(home, '.myco');
  work = path.join(scratch, 'work project');
  personal = path.join(scratch, "personal's project");
  for (const folder of [home, work, personal]) fs.mkdirSync(folder, { recursive: true });
  Object.assign(process.env, sandboxChildEnv(scratch, { HOME: home, MYCO_HOME: memberHome, LOCALAPPDATA: path.join(home, 'localappdata') }));
  const binary = managedBinaryPath(memberHome, process.platform);
  expect(path.relative(scratch, binary)).not.toMatch(/^\.\./);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  const artifact = process.env.MYCO_TEST_ROUTING_BINARY;
  if (artifact === undefined) writeInScratch(binary, file => fs.writeFileSync(file, `#!${process.execPath}\nimport ${JSON.stringify(pathToFileURL(CLI).href)};\n`, { mode: 0o700 }));
  else {
    if (!path.isAbsolute(artifact)) throw new Error('The smoke binary must be absolute');
    writeInScratch(binary, file => {
      fs.copyFileSync(artifact, file);
      fs.chmodSync(file, 0o700);
    });
  }
});
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  fs.rmSync(scratch, { recursive: true, force: true });
});

function bind(root: string, url: string, token = WORK_TOKEN, projectId = 'proj_shared'): void {
  writeRegistryEntry({ version: REGISTRY_VERSION, root, projectId, serverUrl: url, token,
    machineId: 'machine', joinedAt: 1, updatedAt: Date.now() }, { mycoHome: memberHome });
}
function installer(agent: string, root: string | null = work): SymbiontInstaller {
  const instance = new SymbiontInstaller(loadManifests().find(manifest => manifest.name === agent)!, root ?? memberHome, resolvePackageRoot(), false, memberHome);
  return root === null ? instance.withoutProjectRoot().forDeployment('https://work.example') : instance;
}
const target = (agent: string): string => path.join(home, agent === 'codex' ? '.codex/config.toml' : '.claude.json');
const claude = (): Record<string, any> => JSON.parse(fs.readFileSync(target('claude-code'), 'utf8'));
const codex = (): Record<string, any> => parseToml(fs.readFileSync(target('codex'), 'utf8'));

it('keeps one-Deployment HTTP entries and existing trust/configuration bytes unchanged on repeat provisioning', () => {
  bind(work, 'https://work.example');
  for (const agent of ['claude-code', 'codex']) {
    const member = installer(agent);
    member.installMemberMcp();
    const file = target(agent);
    const first = fs.readFileSync(file, 'utf8');
    expect(first).toContain('https://work.example/mcp');
    const formatted = agent === 'codex' ? '# owner configuration\n' + first + '\n' : JSON.stringify({ ...JSON.parse(first), projects: { [work]: { hasTrustDialogAccepted: false, user: true } } }, null, '\t') + '\n\n';
    fs.writeFileSync(file, formatted);
    expect(member.installMemberMcp()).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(formatted);
  }
  expect(claude().projects[work].mcpServers).toBeUndefined();
});

it('preflights a foreign private entry before writing hooks or retiring a working global entry', () => {
  bind(work, 'https://work.example');
  installer('claude-code').installMemberMcp();
  const data = claude();
  data.projects = { [personal]: { mcpServers: { myco: { command: '/foreign/myco', args: ['mcp', CREDENTIAL_FLAG, 'registry'] } } } };
  const original = JSON.stringify(data);
  fs.writeFileSync(target('claude-code'), original);
  bind(personal, 'https://personal.example', PERSONAL_TOKEN);
  expect(() => installer('claude-code').install()).toThrow(MemberMcpConflictError);
  expect(fs.readFileSync(target('claude-code'), 'utf8')).toBe(original);
  expect(fs.existsSync(path.join(home, '.claude/settings.json'))).toBe(false);
});

function fakeDeployment(label: string, token: string, behavior: { health?: () => Promise<void>; failTools?: () => boolean } = {}) {
  const requests: Array<{ authorization: string | null; project: string | null; method: string }> = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(request) {
    if (new URL(request.url).pathname === '/health') { await behavior.health?.(); return Response.json({ status: 'ok' }); }
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    const message = await request.json() as any;
    requests.push({ authorization: request.headers.get('authorization'), project: request.headers.get(PROJECT_HEADER), method: message.method });
    if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 401 });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method.startsWith('tools/') && behavior.failTools?.()) return new Response('fixture unavailable', { status: 503 });
    const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: label, version: '1' } }
      : message.method === 'tools/list' ? { tools: ['myco_spores', 'myco_plans'].map(name => ({ name, inputSchema: { type: 'object' } })) }
        : { content: [{ type: 'text', text: `${label}:${message.params.name}` }] };
    return Response.json({ jsonrpc: '2.0', id: message.id, result });
  } });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

async function connect(command: string, args: string[], cwd: string, roots?: string[]): Promise<Client> {
  const client = new Client({ name: 'fake-harness', version: '1' }, roots === undefined ? {} : { capabilities: { roots: { listChanged: true } } });
  if (roots !== undefined) client.setRequestHandler('roots/list', async () => ({ roots: roots.map(uri => ({ uri })) }));
  const env = Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined));
  const transport = new StdioClientTransport({ command, args, cwd, env, stderr: 'pipe' });
  try { await client.connect(transport, { timeout: 5_000 }); }
  catch (error) { await transport.close(); throw error; }
  stops.push(() => client.close());
  return client;
}

it.skipIf(process.platform === 'win32')('runs the emitted Claude and Codex commands concurrently against only their own fake Deployment', async () => {
  const a = fakeDeployment('work', WORK_TOKEN);
  const b = fakeDeployment('personal', PERSONAL_TOKEN);
  bind(work, a.url);
  bind(personal, b.url, PERSONAL_TOKEN);
  const binary = resolveManagedBinaryPath(memberHome);
  expect(path.relative(scratch, binary)).not.toMatch(/^\.\./);
  for (const agent of ['claude-code', 'codex']) installer(agent).installMemberMcp();
  const jobs = ['claude-code', 'codex'].flatMap(agent => [work, personal].map(async root => {
    const entry = agent === 'codex' ? codex().mcp_servers.myco : claude().projects[root].mcpServers.myco;
    const client = await connect(entry.command, entry.args, agent === 'codex' ? root : home);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['myco_spores', 'myco_plans']);
    for (const tool of ['myco_spores', 'myco_plans']) expect(await client.callTool({ name: tool, arguments: { op: 'list', project: 'proj_shared' } })).toEqual({ content: [{ type: 'text', text: `${root === work ? 'work' : 'personal'}:${tool}` }] });
  }));
  await Promise.all(jobs);
  for (const [server, token] of [[a, WORK_TOKEN], [b, PERSONAL_TOKEN]] as const) {
    expect(server.requests.filter(request => request.method === 'tools/call')).toHaveLength(4);
    expect(server.requests.every(request => request.authorization === `Bearer ${token}` && request.project === 'proj_shared')).toBe(true);
  }
}, 15_000);

it.skipIf(process.platform === 'win32')('refuses absent context and a rebound destination before sending any tools to another Deployment', async () => {
  const a = fakeDeployment('work', WORK_TOKEN);
  const b = fakeDeployment('personal', PERSONAL_TOKEN);
  bind(work, a.url);
  bind(personal, b.url, PERSONAL_TOKEN);
  installer('codex').installMemberMcp();
  const entry = codex().mcp_servers.myco;
  const unbound = spawnSync(entry.command, entry.args, { cwd: home, env: process.env, encoding: 'utf8', timeout: 5_000 });
  expect(unbound.status).toBe(1);
  expect(unbound.stderr).toContain('Myco tools need a connected project folder');
  expect(unbound.stderr).not.toContain('no capture');
  await expect(connect(entry.command, entry.args, home)).rejects.toThrow();
  expect(a.requests).toHaveLength(0);
  expect(b.requests).toHaveLength(0);
  const client = await connect(entry.command, entry.args, work);
  const sent = a.requests.length;
  bind(work, b.url, PERSONAL_TOKEN);
  await expect(client.callTool({ name: 'myco_spores', arguments: { op: 'list', project: 'proj_shared' } })).rejects.toThrow(/connection changed/);
  expect(a.requests).toHaveLength(sent);
  expect(b.requests).toHaveLength(0);
}, 10_000);

it.skipIf(process.platform === 'win32')('refuses a changed home pin before sending tools with the previous home credential', async () => {
  const a = fakeDeployment('work', WORK_TOKEN);
  const b = fakeDeployment('personal', PERSONAL_TOKEN);
  bind(work, a.url);
  bind(personal, b.url, PERSONAL_TOKEN);
  installer('codex').installMemberMcp();
  const entry = codex().mcp_servers.myco;
  const pin = path.join(work, '.myco/runtime.home');
  fs.mkdirSync(path.dirname(pin));
  writeApprovedProjectPin(work, 'runtime.home', memberHome);
  writeInScratch(entry.command, file => fs.writeFileSync(file, `#!${process.execPath}\ndelete process.env.MYCO_HOME;\nawait import(${JSON.stringify(pathToFileURL(CLI).href)});\n`));
  const client = await connect(entry.command, entry.args, work);
  const sent = a.requests.length;
  const otherHome = path.join(scratch, 'other-home');
  fs.mkdirSync(otherHome);
  writeApprovedProjectPin(work, 'runtime.home', otherHome);
  await expect(client.callTool({ name: 'myco_plans', arguments: { op: 'list', project: 'proj_shared' } })).rejects.toThrow(/home changed/);
  expect(a.requests).toHaveLength(sent);
  expect(b.requests).toHaveLength(0);
}, 10_000);

function rootsEntry(agent: string): { command: string; args: string[] } {
  const rendered = installer(agent).renderMemberMcp('registry')!.myco as any;
  return Array.isArray(rendered.command) ? { command: rendered.command[0], args: rendered.command.slice(1) } : rendered;
}

it.skipIf(process.platform === 'win32')('refuses conflicting, invalid or unavailable client roots before contacting either Deployment', async () => {
  const a = fakeDeployment('work', WORK_TOKEN);
  const b = fakeDeployment('personal', PERSONAL_TOKEN);
  bind(work, a.url);
  bind(personal, b.url, PERSONAL_TOKEN);
  const entry = rootsEntry('cursor');
  for (const roots of [[], undefined, [pathToFileURL(home).href], [pathToFileURL(work).href, pathToFileURL(personal).href], [pathToFileURL(work).href, pathToFileURL(home).href], ['https://work.example'], ['file:///tmp/%zz']]) {
    await expect((async () => {
      const client = await connect(entry.command, entry.args, work, roots);
      await client.listTools();
    })()).rejects.toThrow();
  }
  expect(a.requests).toHaveLength(0);
  expect(b.requests).toHaveLength(0);
}, 10_000);

it.skipIf(process.platform === 'win32')('refuses an unreadable or orphaned membership and freezes the sole Deployment fallback', async () => {
  const a = fakeDeployment('work', WORK_TOKEN);
  const b = fakeDeployment('personal', PERSONAL_TOKEN);
  bind(work, a.url);
  const entry = rootsEntry('cline');
  const client = await connect(entry.command, entry.args, home);
  await client.listTools();
  const sent = a.requests.length;
  bind(personal, b.url, PERSONAL_TOKEN);
  await expect(client.listTools()).rejects.toThrow(/exactly one readable/);
  expect(a.requests).toHaveLength(sent);
  expect(b.requests).toHaveLength(0);
  fs.rmSync(deploymentPath(b.url, memberHome));
  fs.rmSync(deploymentPath(a.url, memberHome));
  await expect((async () => { const orphan = await connect(entry.command, entry.args, home); await orphan.listTools(); })()).rejects.toThrow();
  expect(a.requests).toHaveLength(sent);
}, 10_000);

it('preserves foreign global roots entries and repository overrides during provisioning', () => {
  bind(work, 'https://work.example');
  for (const agent of ['cursor', 'opencode', 'cline']) {
    const member = installer(agent);
    member.installMemberMcp();
    const file = member.inspectMemberMcp(undefined, true)[0].configPath!;
    const global = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entry = (global.mcpServers ?? global.mcp).myco;
    entry.env = { MYCO_HOME: path.join(scratch, 'foreign-home') };
    const foreign = JSON.stringify(global);
    fs.writeFileSync(file, foreign);
    expect(() => member.installMemberMcp()).toThrow(/belongs to another installation/);
    expect(fs.readFileSync(file, 'utf8')).toBe(foreign);
    delete entry.env;
    fs.writeFileSync(file, JSON.stringify(global));
    const override = path.join(work, agent === 'opencode' ? 'opencode.json' : '.' + agent + '/mcp.json');
    fs.mkdirSync(path.dirname(override), { recursive: true });
    const bytes = JSON.stringify({ [agent === 'opencode' ? 'mcp' : 'mcpServers']: { myco: { command: 'user-tools' } } });
    fs.writeFileSync(override, bytes);
    member.installMemberMcp();
    expect(fs.readFileSync(override, 'utf8')).toBe(bytes);
    expect(checkMemberMcpResolution(path.join(work, '.myco'), process.env, { registryRead: 'strict' }).find(check => check.symbiont === agent))
      .toMatchObject({ status: 'warn', scope: 'project', reason: 'mcp_project_override' });
  }
});
