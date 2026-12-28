import { MEMBER_TRANSCRIPT_RETENTION_MS } from '@myco/member/constants.js';
import { CAPTURE_SAMPLE, captureLeaks } from '../helpers/secret-corpus.ts';
import fs from 'node:fs';
import { declaredScheme } from '@myco-server-worker/ingest/prompt-scheme.js';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'bun:test';
import { signInFixture, snippetModule } from '../support/plugin-snippet.js';
import { sessionStartEvent } from '@myco/member/envelope.js';
import { recoverPluginCapture } from '@myco/member/plugin-capture.js';
import { writeDeploymentMembership } from '@myco/member/registry.js';
import { routingKey } from '@myco/member/routing.js';
import { MemberSpool } from '@myco/member/spool.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { readFixtureRecords, sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { registerBlob } from '../myco-server/helpers/d1.js';

const ROUTING_KEY = '0123456789abcdef/project';
const NOW = Date.parse('2026-10-04T12:00:00Z');

function rig(agent: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-plugin-recovery-'));
  const env = { HOME: home, MYCO_HOME: path.join(home, '.myco') };
  signInFixture(env.MYCO_HOME);
  let now = NOW;
  let elapsed = 0;
  const notes: string[] = [];
  const load = () => snippetModule(env, [], notes, undefined, ROUTING_KEY, () => now, fs, () => elapsed);
  const first = load();
  const claim = path.join(env.MYCO_HOME, 'member', 'claims', ROUTING_KEY, `${agent}-resumed.lock`);
  const transcript = first.transcriptPathFor('/repo', agent, 'resumed');
  return { home, env, first, load, claim, transcript, notes, setWall: (ms: number) => { now = ms; }, advance: (ms: number) => { now += ms; elapsed += ms; } };
}

async function parse(text: string, agent: string, options: { endedAt?: number; sessionId?: string } = {}) {
  const { sqlite, serverEnv } = sqliteEnv();
  const sessionId = options.sessionId ?? 'resumed';
  const { tokenId } = await issueMemberToken(serverEnv.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
  const bytes = new TextEncoder().encode(text);
  const key = await sha256HexOf(bytes);
  const objectKey = registerBlob(sqlite, { projectId: 'proj_1', key, size: bytes.length, tokenId, receivedAt: NOW });
  await serverEnv.blobs.put(objectKey, new Blob([bytes]).stream());
  sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
    VALUES ('proj_1', ?, 'machine_1', ?, ?, ?)`, [sessionId, tokenId, NOW, NOW]);
  sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, agent, size, segment_count, first_received_at, last_received_at, token_id, prompt_identity_scheme)
    VALUES ('proj_1', 'tx_recovery', ?, 'machine_1', ?, ?, 1, ?, ?, ?, ?)`, [sessionId, agent, bytes.length, NOW, NOW, tokenId, declaredScheme(agent)]);
  sqlite.run(`INSERT INTO transcript_segments (project_id, transcript_id, base_offset, length, blob_key, event_id, created_at, received_at, token_id)
    VALUES ('proj_1', 'tx_recovery', 0, ?, ?, 'segment', ?, ?, ?)`, [bytes.length, key, NOW, NOW, tokenId]);
  if (options.endedAt !== undefined) sqlite.run("UPDATE sessions SET ended_at=? WHERE session_id=?", [options.endedAt, sessionId]);
  const target = { recordScheme: 'legacy-session-v1' as const,
    projectId: 'proj_1', transcriptId: 'tx_recovery', sessionId, machineId: 'machine_1',
    tokenId, agent, size: bytes.length, parsedOffset: 0, fidelity: null, openPromptId: null, promptIdentityStale: false, scheme: declaredScheme(agent), imported: false,
  };
  const diagnostics: unknown[] = [];
  const log = console.log;
  let report;
  try {
    console.log = (line: string) => { diagnostics.push(JSON.parse(line)); };
    report = await publishDocuments(serverEnv,NOW,{ calls: 30, deadline: Infinity, clock: () => NOW, completeFile: true });
  } finally { console.log = log; }
  const records = await readFixtureRecords(serverEnv,'proj_1',sessionId);
  const prompts = records.filter(row=>row.k==='prompt').map(row=>({text:row.text}));
  const state = sqlite.query('SELECT published_offset AS parsed_offset, failure AS parse_error FROM transcript_publication').get();
  // A retry with the committed cursor must derive nothing twice.
  await publishDocuments(serverEnv,NOW,{ calls: 30, deadline: Infinity, clock: () => NOW, completeFile: true });
  expect((await readFixtureRecords(serverEnv,'proj_1',sessionId)).filter(row=>row.k==='prompt').map(row=>({text:row.text}))).toEqual(prompts);
  const document = sqlite.query("SELECT prompts,user_prompts,replies,tool_calls,first_prompt FROM session_documents WHERE session_id=?").get(sessionId);
  const session = sqlite.query("SELECT ended_at FROM sessions WHERE session_id=?").get(sessionId);
  sqlite.close();
  return { report, prompts, state, diagnostics, records, document, session };
}

describe('plugin capture recovery', () => {
  it('names the member a record was kept under, whoever is signed in as it is recovered and whatever its file\'s date, holds one whose member could not be read or whom nobody was signed in for, and leaves one that says none to the next hook', () => {
    const route = { serverUrl: 'https://plugin.example', projectId: 'proj_1' };
    const r = rig('opencode');
    const mycoHome = r.env.MYCO_HOME;
    const signIn = (memberId: string) => writeDeploymentMembership({ serverUrl: route.serverUrl, token: `token-${memberId}`, memberId, machineId: 'machine_plugin', joinedAt: 1, updatedAt: 1 }, { mycoHome });
    const plugin = snippetModule(r.env, [], [], undefined, routingKey(route), () => NOW, fs, () => 0);
    signIn('');
    plugin.retainPendingCapture('/repo', 'opencode', 'older', { type: 'prompt', text: 'mine' });
    signIn('mem_first');
    expect(plugin.retainPendingCapture('/repo', 'opencode', 'of-first', { type: 'prompt', text: 'mine' })).toBe('committed');
    const inbox = (id: string) => path.join(mycoHome, 'member', 'claims', routingKey(route), `opencode-${id}.lock.pending`);
    for (const id of ['switched', 'replayed']) plugin.retainPendingCapture('/repo', 'opencode', id, { type: 'prompt', text: 'mine' });
    const membership = path.join(mycoHome, 'member', 'deployments', `${routingKey(route).split('/')[0]}.json`);
    fs.writeFileSync(membership, '{torn', { mode: 0o600 });
    plugin.retainPendingCapture('/repo', 'opencode', 'unread', { type: 'prompt', text: 'whose' });
    fs.rmSync(membership);
    // The plugin outlives the sign-out, and still knows where this repository's capture went.
    plugin.retainPendingCapture('/repo', 'opencode', 'signed-out', { type: 'prompt', text: 'whose' });
    signIn('mem_second');
    const next = snippetModule(r.env, [], [], undefined, routingKey(route), () => NOW, fs, () => 0);
    next.retainPendingCapture('/repo', 'opencode', 'switched', { type: 'prompt', text: 'later' });
    // The first person's record has the later date.
    for (const file of fs.readdirSync(inbox('switched')).map((name) => path.join(inbox('switched'), name))) {
      const at = fs.readFileSync(file, 'utf8').includes('mem_first') ? NOW / 1000 : 1;
      fs.utimesSync(file, at, at);
    }
    // The second person's own runtime takes the kept record into the transcript, and stops before any hook has said whose it is.
    expect(next.initializeTranscriptSession('/repo', 'opencode', 'replayed').status).toBe('committed');
    expect(fs.readdirSync(inbox('replayed'))).toEqual([]);
    const spool = new MemberSpool(route, { mycoHome });
    recoverPluginCapture(spool, () => NOW);
    for (const id of ['switched', 'replayed', 'unread', 'signed-out']) {
      spool.captureAs({ memberId: 'mem_second' }).append(id, sessionStartEvent({ agent: 'opencode', sessionId: id, stage: spool.stagerFor(id), now: () => NOW }, { startedAt: NOW, originPath: '/repo' }));
      expect([id, spool.waitsForAnother(id)]).toEqual([id, true]);
    }
    expect(fs.readFileSync(plugin.transcriptPathFor('/repo', 'opencode', 'unread'), 'utf8')).not.toContain('memberId');
    expect(spool.waitsForAnother('of-first')).toBe(true);
    expect(fs.readFileSync(plugin.transcriptPathFor('/repo', 'opencode', 'of-first'), 'utf8')).not.toContain('mem_first');
    expect(spool.waitsForAnother('older')).toBe(false);
    spool.captureAs({ memberId: 'mem_first' }).append('older', sessionStartEvent({ agent: 'opencode', sessionId: 'older', stage: spool.stagerFor('older'), now: () => NOW }, { startedAt: NOW, originPath: '/repo' }));
    expect(spool.waitsForAnother('older')).toBe(true);
  });

  for (const agent of ['opencode', 'cline']) {
    it(`${agent}: a torn tail followed by append keeps the next record through the server parser`, async () => {
      const r = rig(agent);
      r.first.appendTranscriptLine('/repo', agent, 'resumed', { type: 'session', cwd: '/repo' });
      const torn = '{"v":1,"type":"prompt","text":"cut';
      fs.appendFileSync(r.transcript, torn);
      r.first.appendTranscriptLine('/repo', agent, 'resumed', { type: 'prompt', text: 'healthy', at: new Date(NOW).toISOString() });
      const text = fs.readFileSync(r.transcript, 'utf8');
      expect(text).toContain(`${torn}\n`);
      const result = await parse(text, agent);
      expect(result.prompts).toEqual([{ text: 'healthy' }]);
      expect(result.state).toEqual({ parsed_offset: Buffer.byteLength(text), parse_error: null });
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ kind: 'transcript_lines_unreadable', lines: 1 }));
      expect(r.notes.join('')).toContain('unfinished');
    });
  }

  it('recovers a killed holder and its operation gate without reloading the refused resumed instance', async () => {
    const r = rig('opencode');
    const home = r.home;
    const script = path.join(home, 'killed-holder.ts');
    const snippet = fs.readFileSync(path.resolve(import.meta.dirname, '../../packages/myco/src/symbionts/templates/_shared/plugin-helpers.ts.snippet'), 'utf8');
    fs.mkdirSync(path.join(r.env.MYCO_HOME, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(r.env.MYCO_HOME, 'bin/myco'), `#!/bin/sh\nprintf '%s\\n' '${ROUTING_KEY}'\n`, { mode: 0o755 });
    fs.writeFileSync(script, [
      'import nodeFs from "node:fs";',
      'const { accessSync, appendFileSync, closeSync, constants: fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } = nodeFs;',
      'import { spawnSync as startSync } from "node:child_process";',
      'import { homedir } from "node:os";',
      'import { dirname, join, resolve } from "node:path";',
      `Date.now = () => ${NOW};`,
      snippet,
      'appendTranscriptLine(process.cwd(), "opencode", "resumed", { type: "session", cwd: process.cwd() });',
      'withClaimGate(claimPathFor(process.cwd(), "opencode", "resumed")!, false, () => {',
      'appendFileSync(transcriptPathFor(process.cwd(), "opencode", "resumed")!, \'{"v":1,"type":"prompt","text":"cut\');',
      'process.stdout.write("ready\\n");',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);',
      'return true; });',
    ].join('\n'));
    const child = spawn(process.execPath, [script], {
      cwd: home, env: { ...process.env, HOME: home, MYCO_HOME: r.env.MYCO_HOME, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ended = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
    try {
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('holder did not start')), 5000);
        child.stdout!.once('data', () => { clearTimeout(deadline); resolve(); });
        child.once('error', reject);
      });
      const resumed = r.load();
      expect(resumed.holdsSessionClaim('/repo', 'opencode', 'resumed')).toBe(false);
      child.kill('SIGKILL');
      await ended;
      r.advance(r.first.CLAIM_STALE_MS + r.first.CLAIM_RECHECK_MS);
      expect(resumed.holdsSessionClaim('/repo', 'opencode', 'resumed')).toBe(true);
      resumed.appendTranscriptLine('/repo', 'opencode', 'resumed', { type: 'prompt', text: 'after kill' });
      const result = await parse(fs.readFileSync(r.transcript, 'utf8'), 'opencode');
      expect(result.prompts).toEqual([{ text: 'after kill' }]);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ kind: 'transcript_lines_unreadable', lines: 1 }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await ended;
    }
  });
});

it('a replacement Cline host captures immediately after its writer is killed', async () => {
  const r = rig('cline');
  const bin = path.join(r.env.MYCO_HOME, 'bin', 'myco');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = member ]; then printf '%s\\n' '${ROUTING_KEY}'; else printf '%s\\n' '{"promptId":"first"}'; fi
`, { mode: 0o700 });
  const script = path.join(r.home, 'host.ts');
  const source = fs.readFileSync(path.resolve(import.meta.dir, '../../packages/myco/src/symbionts/templates/cline/plugin.ts'), 'utf8').replaceAll('{{mycoCredentialSource}}', 'registry');
  fs.writeFileSync(script, source.replace('import { spawnSync as startSync } from "node:child_process";', 'import { spawnSync as nativeSpawnSync } from "node:child_process";\nconst startSync = (bin, ...args) => bin === "ps" ? { status: 0, stdout: "Mon Nov 2 12:00:00 2026", stderr: "" } : nativeSpawnSync(bin, ...args);') + `
const ctx = { session: { sessionId: 'resumed' }, workspaceInfo: { rootPath: process.env.HOME } };
await MycoClinePlugin.hooks.beforeModel({ messages: [{ id: 'first', role: 'user', content: 'first' }] }, ctx);
await MycoClinePlugin.hooks.afterModel({ content: 'first reply' }, ctx);
console.log('ready');
await Bun.stdin.text();
`);
  const child = spawn(process.execPath, ['--no-env-file', script], { env: { ...process.env, ...r.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('host did not capture')), 5000);
      child.stdout.once('data', () => { clearTimeout(timer); resolve(); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`host exited ${code}`)); });
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
    const subject = snippetModule(r.env, [], [], () => ({ status: 0, stdout: '{"promptId":"second"}', stderr: '' }), ROUTING_KEY, Date.now, fs, () => 0, 'cline');
    const ctx = { session: { sessionId: 'resumed' }, workspaceInfo: { rootPath: r.home } };
    await subject.MycoClinePlugin.hooks.beforeModel({ messages: [{ id: 'second', role: 'user', content: 'second' }] }, ctx);
    await subject.MycoClinePlugin.hooks.afterModel({ content: 'second reply' }, ctx);
    const rows = fs.readFileSync(r.transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.filter(row => row.type === 'prompt' || row.type === 'response').map(row => row.text)).toEqual([
      'first', 'first reply', 'second', 'second reply',
    ]);
  } finally { child.kill('SIGKILL'); }
}, 10000);

it('retains plugin turns durably while a writer identity cannot be verified and replays them once', async () => {
  const r = rig('cline');
  fs.mkdirSync(path.dirname(r.claim), { recursive: true });
  fs.writeFileSync(r.claim, `legacy-instance ${NOW}`, { mode: 0o600 });
  const load = () => snippetModule(r.env, [], [], () => ({ status: 0, stdout: '{}', stderr: '' }), ROUTING_KEY, () => NOW, fs, () => 0, 'cline');
  const subject = load();
  const ctx = { session: { sessionId: 'resumed' }, workspaceInfo: { rootPath: '/repo' } };
  await subject.MycoClinePlugin.hooks.beforeModel({ messages: [{ id: 'held', role: 'user', content: 'held prompt' }] }, ctx);
  await subject.MycoClinePlugin.hooks.afterModel({ content: 'held reply\n' + CAPTURE_SAMPLE }, ctx);
  await subject.MycoClinePlugin.hooks.afterRun({}, ctx);
  expect(fs.existsSync(r.transcript)).toBe(false);
  expect(fs.readdirSync(`${r.claim}.pending`).length).toBeGreaterThan(0);
  fs.writeFileSync(r.claim, 'legacy-instance 1', { mode: 0o600 });
  const dead = spawnSync(process.execPath, ['--no-env-file', '-e', '0'], { env: process.env }).pid;
  const pending = path.join(`${r.claim}.pending`, `${dead}-exited.jsonl`);
  const sources = fs.readdirSync(`${r.claim}.pending`).sort().map(name => path.join(`${r.claim}.pending`, name));
  expect(captureLeaks(sources.map(file => fs.readFileSync(file, 'utf8')).join(''))).toEqual([]);
  fs.writeFileSync(pending, sources.map(file => fs.readFileSync(file, 'utf8')).join(''));
  for (const file of sources) fs.unlinkSync(file);
  let appended = false;
  const replacement = snippetModule(r.env, [], [], () => ({ status: 0, stdout: '{}', stderr: '' }), ROUTING_KEY, () => NOW, {
    ...fs,
    readFileSync: ((file: fs.PathOrFileDescriptor, options: unknown) => {
      const content = fs.readFileSync(file, options as BufferEncoding);
      if (String(file) === pending && !appended) {
        appended = true;
        fs.appendFileSync(pending, JSON.stringify({ type: 'prompt', sessionId: 'resumed', text: 'late prompt', captureId: 'late-source-record' }) + '\n');
      }
      return content;
    }) as typeof fs.readFileSync,
  }, () => 0, 'cline');
  for (let i = 0; i < 2; i++) await replacement.MycoClinePlugin.hooks.afterTool({ name: 'read' }, ctx);
  const rows = fs.readFileSync(r.transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(captureLeaks(JSON.stringify(rows))).toEqual([]);
  expect(rows.slice(1, 4).map(row => [row.type, row.submissionId])).toEqual([
    ['prompt', 'message:held'], ['response', 'message:held'], ['turn_ended', 'message:held'],
  ]);
  expect(rows.filter(row => row.type === 'prompt' || row.type === 'response').map(row => row.text)).toEqual(['held prompt', expect.stringContaining('held reply'), 'late prompt']);
  expect((await parse(fs.readFileSync(r.transcript, 'utf8'), 'cline')).prompts).toEqual([{ text: 'held prompt' }, { text: 'late prompt' }]);
});

it('damaged pending lines are reported while valid retained and new capture continue', async () => {
  const r = rig('cline');
  const pending = path.join(`${r.claim}.pending`, `${process.pid}-damaged.jsonl`);
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  const expired = `${pending}.damaged`;
  const recent = `${pending}.new.jsonl.damaged`;
  for (const file of [expired, recent]) fs.writeFileSync(file, 'broken');
  const old = new Date(NOW - MEMBER_TRANSCRIPT_RETENTION_MS - 1000);
  fs.utimesSync(expired, old, old);
  fs.utimesSync(recent, new Date(NOW), new Date(NOW));
  fs.writeFileSync(pending, '{broken}\n' + JSON.stringify({ type: 'prompt', sessionId: 'resumed', text: 'retained', promptId: 'retained-id', captureId: 'retained-source' }) + '\n');
  const notes: string[] = [];
  const subject = snippetModule(r.env, [], notes, () => ({ status: 0, stderr: '', stdout: '{"promptId":"new-id"}' }), ROUTING_KEY, () => NOW, fs, () => 0, 'cline');
  subject.MycoClinePlugin.setup({}, { session: { sessionId: 'resumed' }, workspaceInfo: { rootPath: '/repo' } });
  const snapshot = { conversationId: 'conv_pending' };
  await subject.MycoClinePlugin.hooks.beforeModel({ snapshot, request: { messages: [{ id: 'new', role: 'user', content: [{ type: 'text', text: 'new' }] }] } });
  await subject.MycoClinePlugin.hooks.afterModel({ snapshot, assistantMessage: { content: [{ type: 'text', text: 'reply' }] } });
  const rows = fs.readFileSync(r.transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows.filter(row => row.type === 'prompt' || row.type === 'response').map(row => row.text)).toEqual(['retained', 'new', 'reply']);
  expect(notes.join('\n')).toContain('damaged pending capture');
  expect(fs.existsSync(expired)).toBe(false);
  expect(fs.existsSync(recent)).toBe(true);
  expect(fs.readFileSync(pending, 'utf8')).toContain('{broken}');
});

it('replay shares live submission identities and preserves retained prompt stamps', async () => {
  const r = rig('cline');
  const subject = snippetModule(r.env, [], [], () => ({ status: 0, stderr: '', stdout: '{"promptId":"live-id"}' }), ROUTING_KEY, () => NOW, fs, () => 0, 'cline');
  const ctx = { session: { sessionId: 'resumed' }, workspaceInfo: { rootPath: '/repo' } };
  await subject.MycoClinePlugin.hooks.beforeModel({ messages: [{ id: 'S', role: 'user', content: 'same' }] }, ctx);
  const pending = path.join(`${r.claim}.pending`, `${process.pid}-other.jsonl`);
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  fs.writeFileSync(pending, [
    { type: 'prompt', sessionId: 'resumed', text: 'same', submissionId: 'message:S', captureId: 'submission-message:S' },
    { type: 'response', sessionId: 'resumed', text: 'retained reply', submissionId: 'message:S', captureId: 'retained-reply' },
    { type: 'prompt', sessionId: 'resumed', text: 'held', promptId: 'minted-before-refusal', submissionId: 'message:H', captureId: 'submission-message:H' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await subject.MycoClinePlugin.hooks.afterTool({ name: 'read' }, ctx);
  await subject.MycoClinePlugin.hooks.afterTool({ name: 'read' }, ctx);
  const rows = fs.readFileSync(r.transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(rows.filter(row => row.type === 'prompt').map(row => row.promptId)).toEqual(['live-id', 'minted-before-refusal']);
  expect(rows.find(row => row.text === 'retained reply').promptId).toBe('live-id');
});

it('Cline teammates keep tasks and prompt ownership outside the lead session', async () => {
  const r = rig('cline');
  let prompts = 0;
  const stops: string[] = [];
  const subject = snippetModule(r.env, [], [], (_bin, args, options) => {
    if (args[1] === 'stop') stops.push(JSON.parse(Reflect.get(options, 'input')).conversationId);
    return { status: 0, stdout: args[1] === 'user-prompt-submit' ? JSON.stringify({ promptId: `p-${++prompts}` }) : '{}', stderr: '' };
  }, ROUTING_KEY, () => NOW, fs, () => 0, 'cline');
  try {
    subject.MycoClinePlugin.setup({}, { session: { sessionId: 'resumed' }, workspaceInfo: { rootPath: '/repo' } });
    const lead = { agentId: 'lead', conversationId: 'conv_lead', iteration: 1, messages: [] };
    const teammate = { agentId: 'teammate', conversationId: 'conv_teammate', iteration: 1, messages: [] };
    for (const [snapshot, text] of [[lead, 'human prompt'], [teammate, 'delegated team task']] as const) {
      await subject.MycoClinePlugin.hooks.onEvent({ type: 'run-started', snapshot });
      await subject.MycoClinePlugin.hooks.beforeModel({ snapshot, request: { messages: [{ id: text, role: 'user', content: [{ type: 'text', text }] }] } });
    }
    for (const snapshot of [teammate, lead]) {
      await subject.MycoClinePlugin.hooks.afterModel({ snapshot, assistantMessage: { id: snapshot.agentId, content: [{ type: 'text', text: `${snapshot.agentId} reply` }] } });
      await subject.MycoClinePlugin.hooks.afterTool({ snapshot, toolCall: { toolCallId: `${snapshot.agentId}-tool`, toolName: 'read' }, input: {}, result: { output: 'ok' } });
      await subject.MycoClinePlugin.hooks.afterRun({ snapshot });
    }
    const rows = fs.readFileSync(r.transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.filter(row => row.type === 'prompt').map(row => row.text)).toEqual(['human prompt']);
    expect(rows.filter(row => row.type === 'response' || row.type === 'tool').map(row => row.promptId)).toEqual(['p-1', 'p-1']);
    const child = fs.readdirSync(path.dirname(r.transcript)).find(file => file !== 'resumed.jsonl');
    expect(child).toBeDefined();
    const childRows = fs.readFileSync(path.join(path.dirname(r.transcript), child!), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(childRows.filter(row => row.type === 'prompt').map(row => row.text)).toEqual(['delegated team task']);
    const childPrompt = childRows.find(row => row.type === 'prompt');
    expect(childPrompt.origin).toBe('agent_dispatch');
    expect(childRows.filter(row => row.type === 'response' || row.type === 'tool').map(row => row.promptId)).toEqual([childPrompt.promptId, childPrompt.promptId]);
    expect(prompts).toBe(1);
    for (const transcript of [rows, childRows]) {
      expect(transcript.slice(1).map(row => row.type)).toEqual(['prompt', 'response', 'tool', 'turn_ended']);
      expect(transcript.at(-1).submissionId).toBe(transcript[1].submissionId);
    }
    expect(stops).toEqual(['resumed-agent-teammate', 'resumed']);
  } finally { fs.rmSync(r.home, { recursive: true, force: true }); }
});
