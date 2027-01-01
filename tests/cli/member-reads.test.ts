import { publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
/**
 * The retained read verbs in a joined project with no 1.4 vault: `search`,
 * `vectors`, `session` and `stats` answer from the Deployment the membership
 * names, over the in-process worker, and leave no vault, Grove, daemon state or
 * database behind on the machine.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as runRead, STATUS_READ_PATH } from '@myco/cli/member-reads.js';
import { memberSource as memberReadSource, type MemberVerbDeps as MemberReadDeps } from '@myco/cli/deployment-reader.js';
import { type MemberReadVerb } from '@myco/cli/member-verbs.js';
import { rejoinHint } from '@myco/member/delivery-notice.js';
import { readRegistryEntry } from '@myco/member/registry.js';
import { memberRig, tempMycoHome, type MemberRig } from '../member/helpers/server.js';
import { recordingFetch, registerTestMember, runHook } from '../member/helpers/hooks.js';
import type { FetchLike } from '@myco/member/transport.js';

const SERVER_URL = 'https://member-test.invalid';
const PROJECT = 'proj_1';

let mycoHome: string;
let checkout: string;
const savedHome = process.env.MYCO_HOME;

/** A fresh Git checkout: no `.myco/`, no `myco.yaml`, nothing of a 1.4 install. */
function freshCheckout(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-reads-')));
  execFileSync('git', ['init', '-q', dir]);
  return dir;
}

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  checkout = freshCheckout();
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
});

/** What a 1.4 install leaves on a machine: a project vault, a Grove, daemon state, a SQLite file. */
function legacyArtifacts(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.name === '.git') continue;
      if (['.myco', 'groves', 'daemon.json', 'daemon.lock', 'service', 'myco.yaml'].includes(entry.name)) found.push(full);
      else if (/\.(db|sqlite)(-wal|-shm)?$/.test(entry.name)) found.push(full);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(checkout);
  walk(mycoHome);
  return found;
}

/** Join the checkout (and the hooks' own root, which captures the seed session) to the rig's Deployment. */
function join(rig: Pick<MemberRig, 'token' | 'tokenId' | 'expiresAt'>): void {
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL, root: checkout });
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: SERVER_URL });
}

/** One captured session on the Deployment, through the real hooks, parsed. */
async function seedSession(rig: MemberRig, sessionId: string, text: string): Promise<void> {
  const tx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-reads-tx-')), `${sessionId}.jsonl`);
  fs.writeFileSync(tx, [
    { type: 'user', cwd: '/work/repo', promptId: `p-${sessionId}`, uuid: `u-${sessionId}`, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: text } },
    { type: 'assistant', uuid: `a-${sessionId}`, timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: `re: ${text}` }], stop_reason: 'end_turn' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  await runHook('session-start', { session_id: sessionId, hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' }, { helpers: 'run', fetch: rig.fetch });
  await runHook('stop', { session_id: sessionId, hook_event_name: 'Stop', transcript_path: tx, last_assistant_message: `re: ${text}` }, { helpers: 'run', fetch: rig.fetch });
  await runHook('session-end', { session_id: sessionId, hook_event_name: 'SessionEnd', transcript_path: tx }, { helpers: 'run', fetch: rig.fetch });
  for (let pass = 0; pass < 20; pass += 1) if ((await publishFixtureDocuments(rig.env.serverEnv, Date.now())).more === false) break;
}

interface Ran { ok: boolean; stdout: string; stderr: string }

async function read(verb: MemberReadVerb, args: string[], fetchImpl: FetchLike, extra: Partial<MemberReadDeps> = {}): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const deps: MemberReadDeps = { cwd: checkout, mycoHome, fetch: fetchImpl, stdout: (l) => out.push(l), stderr: (l) => err.push(l), ...extra };
  const source = memberReadSource(args, deps);
  expect(source).toBe('registry');
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: unknown) => boolean }).write = ((chunk: unknown) => { err.push(String(chunk)); return true; }) as never;
  try {
    const ok = await runRead(verb, args, source!, deps);
    return { ok, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    (process.stderr as unknown as { write: unknown }).write = origErr;
  }
}

describe('the retained read verbs in a joined project with no 1.4 vault', () => {

  it('session prints the family the tool answers: its lead and the session it continues by name, what it started, a lead outside the Project as the marker, and the session when the family is not read', async () => {
    const rig = await memberRig();
    join(rig);
    for (const [id, text] of [['sess-lead', 'coordinate the release'], ['sess-prior', 'the first attempt'], ['sess-worker', 'check the shard'], ['sess-orphan', 'a lone task']] as const) await seedSession(rig, id, text);
    // Each start fact is set here, whatever the hooks inherited from the environment running the test.
    rig.env.sqlite.query("UPDATE sessions SET launch_parent_session_id = NULL, parent_session_id = NULL WHERE project_id = ?").run(PROJECT);
    rig.env.sqlite.query("UPDATE sessions SET launch_parent_session_id = ?, parent_session_id = ? WHERE project_id = ? AND session_id = ?").run('sess-lead', 'sess-prior', PROJECT, 'sess-worker');
    rig.env.sqlite.query("UPDATE sessions SET launch_parent_session_id = ? WHERE project_id = ? AND session_id = ?").run('sess-never-captured', PROJECT, 'sess-orphan');
    const worker = await read('session', ['sess-worker'], rig.fetch);
    expect(worker.stdout).toMatch(/Family:\n {2}Started by: +.+ \(sess-lead\)\n {2}Continues: +.+ \(sess-prior\)/);
    expect((await read('session', ['sess-lead'], rig.fetch)).stdout).toMatch(/Family:\n {2}Started: +.+ \(sess-worker\)/);
    expect((await read('session', ['sess-prior'], rig.fetch)).stdout).toMatch(/Family:\n {2}Continued by: +.+ \(sess-worker\)/);
    const orphan = await read('session', ['sess-orphan'], rig.fetch);
    expect(orphan.stdout).toMatch(/Family:\n {2}Started by: +a session you can’t see/);
    expect(orphan.stdout).not.toContain('sess-never-captured');
    // A Deployment from before a family named Projects.
    const unnamed: FetchLike = async (input, init) => {
      const answer = await rig.fetch(input, init), text = (await answer.text()).replace(/\\*"projectName\\*":null,?/g, '');
      return new Response(text, { status: answer.status, headers: { 'content-type': answer.headers.get('content-type') ?? 'application/json' } });
    };
    expect((await read('session', ['sess-worker'], unnamed)).stdout).toBe(worker.stdout);
    // A Deployment that does not answer the family still shows the session's facts.
    const noFamily: FetchLike = async (input, init) => (typeof init?.body === 'string' && init.body.includes('"collection":"family"')
      ? new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Unknown collection' } }), { headers: { 'content-type': 'application/json' } })
      : rig.fetch(input, init));
    const older = await read('session', ['sess-worker'], noFamily);
    expect(older.ok).toBe(true);
    expect(older.stdout).toContain('Session: sess-worker');
    expect(older.stdout).toContain('Prompts: 1');
    expect(older.stdout).toContain('Family:  not read (');
  });

  it('stats prints the project and its runs when the health read fails, and fails naming it', async () => {
    const rig = await memberRig();
    join(rig);
    const stalls: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== STATUS_READ_PATH) return rig.fetch(request);
      return new Promise<Response>((_resolve, reject) => { request.signal.addEventListener('abort', () => reject(request.signal.reason)); });
    };

    const ran = await read('stats', [], stalls, { requestTimeoutMs: 200 });

    expect(ran.ok).toBe(false);
    expect(ran.stdout).toContain(`Health:      unavailable: ${SERVER_URL} did not answer (timeout): no answer within 200 ms`);
    expect(ran.stdout).toContain('Sessions:      0');
    expect(ran.stdout).toContain('No runs yet');
    expect(ran.stderr).toContain(`myco stats: health unavailable: ${SERVER_URL} did not answer (timeout)`);
  });

  it('labels sections in search and vectors, shows rank and names a word fallback', async () => {
    const rig = await memberRig();
    join(rig);
    const hit = { id: 'guide', type: 'plan', title: 'Operations / Recovery', section: { heading: 'Recovery' }, preview: 'Restart the worker' };
    const page = { provider_unavailable: false };
    let result: unknown = { ...page, mode: 'semantic', hits: [hit] };
    const fetchSearch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/mcp') return rig.fetch(request);
      const wire: { id: number; method: string } = await request.clone().json();
      if (wire.method !== 'tools/call') return rig.fetch(request);
      return Response.json({ jsonrpc: '2.0', id: wire.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { result } } });
    };
    expect((await read('search', ['architecture'], fetchSearch)).stdout).toContain('Operations / Recovery [guide] Restart the worker');
    expect((await read('vectors', ['architecture'], fetchSearch)).stdout).toMatch(/Rank[\s\S]*1\s+plan\s+Operations \/ Recovery \[guide\]/);
    result = { ...page, hits: [], mode: 'fts', fallback_reason: 'empty_semantic' };
    const ran = await read('vectors', ['architecture'], fetchSearch);
    expect(ran.ok).toBe(false);
    expect(ran.stderr).toContain('used word search (empty_semantic); use myco search "architecture"');
    expect(ran.stdout).not.toContain('Sim');
    result = { ...page, mode: 'hybrid', extra: true, hits: [{ ...hit, type: 'passage' }] };
    expect((await read('search', ['architecture'], fetchSearch)).stdout).toMatch(/Mode: hybrid[\s\S]*\[passage\]/);
    result = { ...page, mode: 'semantic', hits: [{ ...hit, id: 1 }] };
    expect((await read('vectors', ['architecture'], fetchSearch)).stderr).toContain(`${SERVER_URL} answered in a form this version does not read at hits.0.id. Update this machine with myco update or the server with myco server update.`);
  });

  it('renews once after a refusal of an unchanged credential, and names the recovery when the credential is finished', async () => {
    const rig = await memberRig();
    join(rig);
    rig.env.sqlite.query('UPDATE member_credentials SET revoked_at = ? WHERE id = ?').run(Date.now(), rig.tokenId);
    const spy = recordingFetch(rig.fetch);

    const ran = await read('stats', [], spy.fetch);

    expect(ran.ok).toBe(false);
    expect(ran.stderr).toContain(`myco stats: ${SERVER_URL} did not answer myco_cortex (unauthorized): the Deployment refused this machine's credential and it cannot be renewed — ${rejoinHint(SERVER_URL)}`);
    expect(spy.requests.filter((r) => r.path === '/tokens/refresh')).toHaveLength(1);
    expect(readRegistryEntry(checkout, mycoHome)!.refreshTerminal).toBe(true);
    expect(legacyArtifacts()).toEqual([]);
  });
});
