import { sessionStartEvent } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
import { afterAll, beforeAll, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parse as parseToml } from 'smol-toml';
import { NO_RUNTIME_CLAIMS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { serve } from '@myco-server-worker/entry/bun.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { placeUnderOwnClaim } from '@myco-server-worker/db/identity/project-memberships.js';
import { extractStructuredResult } from '@myco/mcp/client-call.js';
import { resolveDeploymentUpstream } from '@myco/mcp/deployment-upstream.js';
import { pathToFileURL } from 'node:url';
import { mcpProjectFolder } from '@myco/cli/flags.js';
import { readRegistryEntry } from '@myco/member/registry.js';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';
import { sandboxChildEnv } from '../../scripts/test-environment.ts';

const PROJECT = 'proj_routing_same';
const SESSION = 'sess_routing_same';
const BINARY = process.env.MYCO_RBAC_SMOKE_BINARY
  ?? path.resolve(`packages/myco-${process.platform}-${process.arch}/bin/${process.platform === 'win32' ? 'myco.exe' : 'myco'}`);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-rbac-routing-'));
const userHome = path.join(scratch, 'home');
let mycoHome = path.join(scratch, 'myco-home');
const codeHome = path.join(scratch, 'codex');
const claudeHome = path.join(scratch, 'claude');
const tmp = path.join(scratch, 'tmp');
const managedBinary = path.join(mycoHome, 'bin', process.platform === 'win32' ? 'myco.exe' : 'myco');
const stops: Array<() => Promise<void> | void> = [];

interface Deployment { url: string; database: string; blobDir: string; token: string }
const deployments: Deployment[] = [];
const roots = [path.join(scratch, 'repo-a'), path.join(scratch, 'repo-b')];

function querySession(database: string, session = SESSION): number {
  const db = new Database(database, { readonly: true });
  try { return (db.query('SELECT count(*) AS n FROM sessions WHERE session_id = ?').get(session) as { n: number }).n; }
  finally { db.close(); }
}

async function createDeployment(index: number): Promise<Deployment> {
  const dir = path.join(scratch, `deployment-${index}`);
  fs.mkdirSync(dir, { recursive: true });
  const database = path.join(dir, 'myco.sqlite');
  const sqlite = schemaSqlite();
  sqlite.query('INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, 0)').run(PROJECT, `route-${index}`);
  sqlite.query('INSERT INTO members (id, label, created_at, revoked_at) VALUES (?, ?, 0, NULL)').run(`mem_route_${index}`, `route-${index}`);
  const { token } = await issueMemberToken(sqliteRelationalStore(sqlite),
    { memberId: `mem_route_${index}`, machineId: 'machine_routing_same' }, Date.now(), null, NO_RUNTIME_CLAIMS, { rotates: false });
  fs.writeFileSync(database, sqlite.serialize());
  sqlite.close();

  const blobDir = path.join(dir, 'blobs');
  const native = await serve({ databasePath: database, blobDir, port: 0,
    bind: 'loopback', transport: 'loopback', sourceFrom: 'socket', wakeLoop: false });
  stops.push(native.stop);
  return { url: `http://127.0.0.1:${native.port}`, database, blobDir, token };
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = sandboxChildEnv(scratch, { HOME: userHome, MYCO_HOME: mycoHome, CODEX_HOME: codeHome,
    CLAUDE_CONFIG_DIR: claudeHome, XDG_CONFIG_HOME: path.join(scratch, 'xdg'), LOCALAPPDATA: path.join(scratch, 'localappdata'),
    TMPDIR: tmp, TMP: tmp, TEMP: tmp, MYCO_NO_AUTO_SPAWN: '1', NO_COLOR: '1' });
  for (const key of ['MYCO_SERVER_URL', 'MYCO_MEMBER_TOKEN', 'MYCO_PROJECT', 'MYCO_JOIN_CODE',
    'MYCO_CLAIMS_HOME', 'MYCO_TEST_REAL_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete env[key];
  env.NO_PROXY = '127.0.0.1,localhost';
  return env;
}

function cli(root: string, args: string[], input?: string, executable = BINARY): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, args, { cwd: root, env: childEnv(), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    proc.stdout!.on('data', (data) => { out += String(data); });
    proc.stderr!.on('data', (data) => { err += String(data); });
    proc.on('error', reject);
    if (input !== undefined) proc.stdin!.end(input);
    const timeout = setTimeout(() => proc.kill('SIGKILL'), 30_000);
    proc.on('close', (code) => { clearTimeout(timeout); resolve({ code, out, err }); });
  });
}

beforeAll(async () => {
  if (!fs.existsSync(BINARY)) {
    if (process.env.CI) throw new Error('RBAC routing smoke requires the built binary in CI');
    return;
  }
  for (const dir of [userHome, mycoHome, codeHome, claudeHome, tmp, ...roots]) fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(managedBinary), { recursive: true });
  fs.copyFileSync(BINARY, managedBinary);
  fs.chmodSync(managedBinary, 0o755);
  fs.writeFileSync(path.join(mycoHome, 'machine_id'), 'machine_routing_same');
  for (const root of roots) execFileSync('git', ['init', '-q', root], { env: childEnv() });
  deployments.push(await createDeployment(0), await createDeployment(1));
  for (const deployment of deployments) expect((await fetch(`${deployment.url}/health`)).status).toBe(200);
});

afterAll(async () => {
  for (const stop of stops.reverse()) await stop();
  fs.rmSync(scratch, { recursive: true, force: true });
});

it.skipIf(!fs.existsSync(BINARY) && !process.env.CI)('routes one machine and identical Project/session IDs to the repositories\' explicit Deployments', async () => {
  for (const [index, root] of roots.entries()) {
    const deployment = deployments[index];
    const joined = await cli(root, ['member', 'join', deployment.url, '--project', PROJECT, '--token-stdin', '--no-worker'], `${deployment.token}\n`);
    expect(joined.code, joined.err).toBe(0);
    expect(readRegistryEntry(root, mycoHome)?.serverUrl).toBe(deployment.url);
  }

  for (const [index, root] of roots.entries()) {
    const transcript = path.join(root, `${SESSION}.jsonl`);
    fs.writeFileSync(transcript, `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: [{ type: 'text', text: `routing capture marker ${index}` }] } })}\n`);
    const started = await cli(root, ['hook', 'session-start', '--symbiont', 'claude-code', '--credential', 'registry'],
      JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: root, hook_event_name: 'SessionStart', source: 'startup' }));
    expect(started.err).not.toContain('no capture');
    const ended = await cli(root, ['hook', 'stop', '--symbiont', 'claude-code', '--credential', 'registry', '--ship', 'inline'],
      JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: root, hook_event_name: 'Stop', last_assistant_message: 'done' }));
    expect(ended.code).toBe(0);
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && deployments.some((deployment) => querySession(deployment.database) !== 1))
    await Bun.sleep(100);
  expect(deployments.map((deployment) => querySession(deployment.database))).toEqual([1, 1]);

  const originalEnv = process.env;
  try {
    process.env = childEnv();
    for (const manifest of loadManifests().filter(manifest => ['codex', 'claude-code', 'cursor', 'opencode', 'cline'].includes(manifest.name)))
      new SymbiontInstaller(manifest, roots[0], resolvePackageRoot(), false, mycoHome).installMemberMcp();
  } finally { process.env = originalEnv; }
  type StdioEntry = { command: string; args: string[]; cwd?: string; env_vars?: string[] };
  const codex = parseToml(fs.readFileSync(path.join(userHome, '.codex/config.toml'), 'utf8')) as { mcp_servers: { myco: StdioEntry } };
  const entry = codex.mcp_servers.myco;
  expect(entry).toEqual({ command: managedBinary, args: ['mcp', '--credential', 'registry'], env_vars: ['MYCO_HOME'] });
  const claude = JSON.parse(fs.readFileSync(path.join(userHome, '.claude.json'), 'utf8')) as { projects: Record<string, { mcpServers: { myco: StdioEntry } }> };
  const rootedEntries: Array<[string, StdioEntry]> = [
    ['cursor', '.cursor/mcp.json'], ['opencode', '.config/opencode/opencode.json'], ['cline', '.cline/data/settings/cline_mcp_settings.json'],
  ].map(([agent, relative]) => {
    const data = JSON.parse(fs.readFileSync(path.join(userHome, relative), 'utf8'));
    const block = (data.mcpServers ?? data.mcp).myco;
    const emitted = Array.isArray(block.command) ? { command: block.command[0], args: block.command.slice(1) } : block;
    expect(emitted).toMatchObject({ command: managedBinary, args: ['mcp', '--credential', 'registry', '--client-roots'] });
    return [agent, emitted];
  });
  const clients: Array<{ client: Client; index: number }> = [];
  try {
    for (const [index, root] of roots.entries()) {
      const local = claude.projects[root].mcpServers.myco;
      expect(local.command).toBe(managedBinary);
      expect(local.args).toEqual(['mcp', '--credential', 'registry', '--root', root]);
      const folder = mcpProjectFolder(local.args, userHome);
      expect(resolveDeploymentUpstream('registry', { cwd: folder, mycoHome, env: childEnv() })?.mcpUrl.href).toBe(`${deployments[index].url}/mcp`);
      const env = Object.fromEntries(Object.entries(childEnv()).filter((pair): pair is [string, string] => pair[1] !== undefined));
      for (const [agent, emitted, cwd] of [['codex', entry, root], ['claude', local, userHome], ...rootedEntries.map(([agent, emitted]) => [agent, emitted, userHome] as const)] as const) {
        const client = new Client({ name: `${agent}-routing-smoke`, version: '1' }, { capabilities: { roots: { listChanged: true } } });
        client.setRequestHandler('roots/list', async () => ({ roots: [{ uri: pathToFileURL(root).href }] }));
        clients.push({ client, index });
        await client.connect(new StdioClientTransport({ command: emitted.command, args: emitted.args, cwd, env, stderr: 'pipe' }), { timeout: 10_000 });
        if (agent === 'codex') {
          const saved = await client.callTool({ name: 'myco_spores', arguments: {
            op: 'save', project: PROJECT, type: 'gotcha', agent_line: `routing marker ${index} for the same project`, content: `routing marker ${index} for the same project`,
          } });
          expect(saved.isError).not.toBe(true);
          const plan = await client.callTool({ name: 'myco_plans', arguments: {
            op: 'save', project: PROJECT, session_id: SESSION, plan_key: 'routing', title: `routing plan marker ${index}`, content: `routing plan marker ${index}`,
          } });
          expect(plan.isError).not.toBe(true);
        }
      }
    }
    for (const { index, client } of clients) {
      const listed = await client.callTool({ name: 'myco_spores', arguments: { op: 'list', project: PROJECT } });
      expect(listed.isError).not.toBe(true);
      const text = JSON.stringify(extractStructuredResult(listed));
      expect(text).toContain(`routing marker ${index}`);
      expect(text).not.toContain(`routing marker ${1 - index}`);
      const plans = await client.callTool({ name: 'myco_plans', arguments: { op: 'list', project: PROJECT } });
      expect(plans.isError).not.toBe(true);
      const page = extractStructuredResult(plans) as { plans?: { id: string }[]; has_more?: boolean };
      expect({ listed: Array.isArray(page.plans) && page.plans.length > 0, hasMore: typeof page.has_more }).toEqual({ listed: true, hasMore: 'boolean' });
      const loaded = await client.callTool({ name: 'myco_plans', arguments: { op: 'get', project: PROJECT, id: page.plans![0]!.id } });
      expect(loaded.isError).not.toBe(true);
      const planText = JSON.stringify(extractStructuredResult(loaded));
      expect(planText).toContain(`routing plan marker ${index}`);
      expect(planText).not.toContain(`routing plan marker ${1 - index}`);
    }
  } finally { await Promise.all(clients.map(({ client }) => client.close())); }
  for (const [index, root] of roots.entries()) {
    const search = await cli(root, ['search', `routing marker ${index}`, '--credential', 'registry']);
    expect(search.code).toBe(0);
    expect(search.out).toContain(`routing marker ${index}`);
    expect(search.out).not.toContain(`routing marker ${1 - index}`);
  }

  const storedText = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? storedText(file) : fs.readFileSync(file, 'utf8');
  }).join('\n');
  for (const [index, deployment] of deployments.entries()) {
    const text = storedText(deployment.blobDir);
    expect(text).toContain(`routing capture marker ${index}`);
    expect(text).not.toContain(`routing capture marker ${1 - index}`);
  }
});

/** A home no helper of an earlier test runs in: one that ends wakes every project with work to send. */
function ownHome(name: string): void {
  mycoHome = path.join(scratch, name);
  fs.mkdirSync(mycoHome);
  fs.writeFileSync(path.join(mycoHome, 'machine_id'), 'machine_routing_same');
}
function change<T>(deployment: Deployment, apply: (db: Database) => T): T {
  const db = new Database(deployment.database);
  try { db.run('PRAGMA foreign_keys = OFF'); return apply(db); } finally { db.close(); }
}
const held = (spool: MemberSpool, session: string) =>
  spool.captureAs({}).append(session, sessionStartEvent({ agent: 'claude-code', sessionId: session, stage: spool.stagerFor(session) }, { startedAt: Date.now() }));
/** A folder the compiled member connects to the Project, holding one event. */
async function connect(deployment: Deployment, projectId: string, folder = projectId) {
  const root = path.join(scratch, folder);
  execFileSync('git', ['init', '-q', root], { env: childEnv() });
  const join = async (token: string) => {
    const joined = await cli(root, ['member', 'join', deployment.url, '--project', projectId, '--token-stdin', '--no-worker'], token);
    expect(joined.code, joined.err).toBe(0);
  };
  await join(deployment.token);
  const spool = new MemberSpool(readRegistryEntry(root, mycoHome)!, { mycoHome });
  held(spool, SESSION);
  return { root, spool, join };
}

it.skipIf(!fs.existsSync(BINARY) && !process.env.CI)('keeps its connection and what it holds when an update ends its sign-in, and sends it after the next one', async () => {
  ownHome('home-ended');
  const deployment = await createDeployment(3), waiting = 'sess_waiting';
  const { root, spool, join } = await connect(deployment, PROJECT, 'repo-ended');
  expect((await cli(root, ['member', 'drain'])).code).toBe(0);
  held(spool, waiting);
  const bytes = spool.readRecords(waiting), person = { memberId: 'mem_route_3', machineId: 'machine_routing_same' };
  // The person worked here before anybody was in a Project, and the update places them by it.
  const db = new Database(deployment.database);
  try {
    db.run("UPDATE members SET role='member'");
    db.run('UPDATE member_credentials SET purpose=NULL');
    db.run("UPDATE project_membership_upgrade SET phase='pending',completed_at=NULL");
    expect(await placeUnderOwnClaim(sqliteRelationalStore(db), Date.now())).toMatchObject({ phase: 'complete', people: 1, ended_credentials: 1 });
    await cli(root, ['member', 'drain']);
    expect([readRegistryEntry(root, mycoHome)?.projectId, spool.readRecords(waiting), querySession(deployment.database, waiting)]).toEqual([PROJECT, bytes, 0]);
    await join((await issueMemberToken(sqliteRelationalStore(db), person, Date.now(), null, NO_RUNTIME_CLAIMS, { rotates: false })).token);
  } finally { db.close(); }
  const drained = await cli(root, ['member', 'drain']);
  expect(drained.code, drained.err).toBe(0);
  expect([spool.depth(waiting), querySession(deployment.database, waiting)]).toEqual([0, 1]);
});

it.skipIf(!fs.existsSync(BINARY) && !process.env.CI)('holds a missing Project while the other folder delivers through the compiled member', async () => {
  ownHome('home-missing');
  const deployment = await createDeployment(2);
  change(deployment, db => db.run("INSERT INTO projects (project_id, name, created_at) VALUES ('proj_missing', 'missing', 0)"));
  const gone = await connect(deployment, 'proj_missing');
  const live = await connect(deployment, PROJECT);
  change(deployment, db => db.run("DELETE FROM projects WHERE project_id = 'proj_missing'"));
  const said: string[] = [];
  for (const { root } of [gone, live]) {
    const drained = await cli(root, ['member', 'drain']);
    expect(drained.code, drained.err).toBe(0);
    said.push(drained.out);
  }
  expect(readRegistryEntry(gone.root, mycoHome), said.join('')).toBeNull();
  expect(gone.spool.depth(SESSION)).toBe(1);
  expect(querySession(deployment.database)).toBe(1);
  expect(live.spool.depth(SESSION)).toBe(0);
});
