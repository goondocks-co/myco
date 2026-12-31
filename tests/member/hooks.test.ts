import { readFixtureRecords, publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { canonicalRecordId } from '@goondocks/myco-shared/record-identity';
import { deriveId } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { MEMBER_SESSION_STATE_RETENTION_MS, TRANSCRIPT_HEAD_HASH_BYTES } from '@myco/member/constants.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { readSessionState, sessionStatePath, updateSessionState } from '@myco/member/session-state.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { resolveWorktreeRoot } from '@myco/project-root.js';
import { TRANSCRIPT_IDLE_MS } from '@myco-server-worker/ingest/parse.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { registerTestMember, recordingFetch, runHook } from './helpers/hooks.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { refusedHookChecks } from '@myco/cli/member-doctor.js';

let mycoHome: string;
let rig: MemberRig;
let fetchSpy: ReturnType<typeof recordingFetch>;
const savedHome = process.env.MYCO_HOME;
const checkout = process.cwd();

beforeEach(async () => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  const root = path.join(mycoHome, 'repo');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture', '--allow-empty']);
  process.chdir(root);
  rig = await memberRig();
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
  fetchSpy = recordingFetch(rig.fetch);
});
afterEach(() => {
  process.chdir(checkout);
  process.env.MYCO_HOME = savedHome;
});

/** 1.4 wire paths no hook may dial; a path under one of these is the same violation. */
const RETIRED = ['/sessions/register', '/sessions/unregister', '/events/stop', '/events/sync-transcript-prompts', '/context/subagent', '/context/resume', '/canopy/inject', '/api/sessions'];
/** 1.4's session-start composition, matched exactly: `/context/prompt` and `/context/session` beside it are the live recall routes. */
const RETIRED_EXACT = ['/context'];
const dialled = () => fetchSpy.requests.map((r) => r.path);
const assertNoRetired = () => {
  for (const p of dialled()) {
    for (const r of RETIRED) expect(p.startsWith(r)).toBe(false);
    for (const r of RETIRED_EXACT) expect(p).not.toBe(r);
  }
};
const session = 'sess-hooks-1';
const FIXTURES = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'fixtures');
const transcript = (lines: unknown[], id = session): string => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-tx-')), `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
};
const run = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>, argv?: string[], symbiont?: string) =>
  runHook(name, { session_id: session, hook_event_name: raw.hook_event_name ?? undefined, ...raw }, { helpers: 'run', fetch: fetchSpy.fetch, argv, symbiont });

/** The Deployment's parse over every transcript the hooks shipped, run to completion as the tick would. */
async function parseAll(elapsed = 0): Promise<void> {
  for (let pass = 0; pass < 20; pass += 1) {
    if ((await publishFixtureDocuments(rig.env.serverEnv, Date.now() + elapsed)).changed === 0) return;
  }
}
/** Kinds on the member's side of the wire, in arrival order; a turn's start and end are asserted on their own. */
const memberKinds = () => (rig.env.sqlite.query(`SELECT kind FROM events WHERE producer_adapter <> 'transcript-parse' AND kind <> 'turn' ORDER BY received_at, rowid`).all() as Array<{ kind: string }>).map((r) => r.kind);
/** Captured rows the Deployment holds: every member event but a turn's start or end, which each hook adds. */
const captured = () => (rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE kind <> 'turn'`).get() as { n: number }).n;
const texts = async (kind:'prompt'|'reply') => (await readFixtureRecords(rig.env.serverEnv,'proj_1')).filter(row=>row.k===kind).map(row=>String(row.text)).sort();

describe('member hooks through the worker: claude-code, transcript-first', () => {
  it('registers, injects, ships the delta and ends the session; the parse writes the turns; no retired route is dialled', async () => {
    const tx = transcript([
      { type: 'user', cwd: '/work/repo', promptId: 'p1', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/work/repo/a.ts' } }] } },
      { type: 'user', uuid: 'r1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'contents' }] } },
      { type: 'assistant', uuid: 'a2', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', content: [{ type: 'text', text: 'The answer.' }], stop_reason: 'end_turn' } },
    ]);
    await run('session-start', { hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/work/repo' });
    expect(rig.rows('sessions')).toBe(1);

    const ups = await run('user-prompt-submit', { hook_event_name: 'UserPromptSubmit', transcript_path: tx, prompt: 'hello' });
    expect(ups.stdout).toContain(`Session:: \`${session}\``);
    // Injection only: no prompt row, nothing spooled, no receipt for a row the parse owns.
    expect(rig.rows("events WHERE kind='prompt'")).toBe(0);
    expect(readSessionState(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).dir, session).promptId).toBeUndefined();
    await run('subagent-start', { hook_event_name: 'SubagentStart', transcript_path: tx, agent_id: 'a1', agent_type: 'Explore' });

    await run('stop', { hook_event_name: 'Stop', transcript_path: tx, last_assistant_message: 'The answer.' });
    expect(rig.rows('transcript_segments')).toBe(1);
    expect(rig.rows("events WHERE kind='response'")).toBe(0);
    await parseAll();
    expect((await texts('prompt'))).toEqual(['hello']);
    expect((await texts('reply'))).toEqual(['The answer.']);
    expect((await readFixtureRecords(rig.env.serverEnv,'proj_1')).filter(row=>row.k==='tool')).toHaveLength(1);

    await run('session-end', { hook_event_name: 'SessionEnd', transcript_path: tx });
    const sessionRow = rig.env.sqlite.query('SELECT origin_path, ended_at FROM sessions WHERE session_id = ?').get(session) as { origin_path: string; ended_at: number | null };
    expect(sessionRow.origin_path).toBe('/work/repo');
    expect(sessionRow.ended_at).toBeGreaterThan(0);

    expect(memberKinds()).toEqual(['session.start', 'transcript.segment', 'session.end']);
    expect(rig.env.sqlite.query("SELECT COUNT(*) AS n FROM knowledge_git_provenance WHERE session_id = ? AND capture_point = 'session_end'").get(session)).toEqual({ n: 1 });
    assertNoRetired();
    expect(new Set(dialled())).toEqual(new Set(['/events', '/context/prompt', '/context/session', ...dialled().filter((p) => p.startsWith('/blobs/'))]));
    expect(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).sessionIds()).toEqual([]);
  });

  it('a session-start drop rule and a user-prompt drop rule emit nothing and dial nothing', async () => {
    const tx = transcript([{ type: 'session_meta', payload: { id: session, source: { subagent: { thread_spawn: { parent_thread_id: 'lead' } } } } }]);
    const ss = await run('session-start', { transcript_path: tx }, undefined, 'codex');
    expect(ss.stderr).toContain('session-start: dropped');
    expect(dialled()).toEqual([]);
    expect(rig.rows('events')).toBe(0);
    const tx2 = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }]);
    const ups = await run('user-prompt-submit', { transcript_path: tx2, prompt: '<local-command-stdout>ls</local-command-stdout>' });
    expect(ups.stderr).toContain('user-prompt-submit: dropped');
    expect(ups.stdout).toContain('Session::');
    expect(dialled()).toEqual([]);
    expect(rig.rows('events')).toBe(0);
  });

  it('Stop ships the delta and derives nothing itself: the parse writes the typed prompt, the queued command, the plan tag and the reply; a grown transcript ships its tail at the held offset', async () => {
    const tx = transcript([
      { type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'typed prompt' }] } },
      { type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Here is a plan <ultraplan>\n# Plan A\n\nstep one\n</ultraplan> done' }], stop_reason: 'end_turn' } },
      { type: 'attachment', uuid: 'q1', timestamp: '2026-01-01T00:00:02Z', attachment: { type: 'queued_command', prompt: 'queued steer' } },
      { type: 'assistant', uuid: 'a2', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', content: [{ type: 'text', text: 'final words' }], stop_reason: 'end_turn' } },
    ]);
    await run('session-start', { transcript_path: tx, cwd: '/work/repo' });
    await run('user-prompt-submit', { transcript_path: tx, prompt: 'typed prompt' });
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    expect(memberKinds()).toEqual(['session.start', 'transcript.segment']);
    await parseAll();
    expect((await texts('prompt'))).toEqual(['queued steer', 'typed prompt']);
    expect(rig.env.sqlite.query('SELECT title, content FROM plans').get()).toEqual({ title: 'Plan A', content: '# Plan A\n\nstep one' });
    expect((await texts('reply'))).toEqual(['Here is a plan <ultraplan>\n# Plan A\n\nstep one\n</ultraplan> done', 'final words']);
    const segment = rig.env.sqlite.query('SELECT base_offset, length FROM transcript_segments').get() as { base_offset: number; length: number };
    expect(segment).toEqual({ base_offset: 0, length: fs.statSync(tx).size });
    // A second Stop on an unchanged transcript emits nothing new and ships nothing.
    const before = captured();
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    expect(captured()).toBe(before);
    // A transcript that grows ships only the tail, at the server's held offset.
    fs.appendFileSync(tx, JSON.stringify({ type: 'user', uuid: 'u9', promptId: 'p9', message: { role: 'user', content: 'later' } }) + '\n');
    await run('stop', { transcript_path: tx, last_assistant_message: 'ok' });
    const segments = rig.env.sqlite.query('SELECT base_offset, length FROM transcript_segments ORDER BY base_offset').all() as Array<{ base_offset: number; length: number }>;
    expect(segments).toHaveLength(2);
    expect(segments[1].base_offset).toBe(segments[0].length);
    expect(segments[0].length + segments[1].length).toBe(fs.statSync(tx).size);
    await parseAll();
    expect((await texts('prompt'))).toEqual(['later', 'queued steer', 'typed prompt']);
    assertNoRetired();
  });

  it('captures a plan file from the write the transcript records, re-sends an edit made outside the turn at the next Stop, and keeps a status set on the Deployment', async () => {
    const root = resolveWorktreeRoot(process.cwd()) ?? resolveMemberProjectRoot(process.cwd());
    const file = path.join(root, '.claude/plans', `feature-${session}-${process.pid}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = [
      { type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'write the plan' } },
      // An Edit record carries only a diff, so the file is read from disk at Stop.
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: file, old_string: '', new_string: '# Feature' } }] } },
      { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
    ];
    const tx = transcript(lines);
    await run('session-start', { transcript_path: tx, cwd: root });
    fs.writeFileSync(file, '# Feature\n\n- [ ] step\n');
    await run('stop', { transcript_path: tx, last_assistant_message: 'done', cwd: root });
    const key = deriveId('plan', 'proj_1', `.claude/plans/${path.basename(file)}`);
    const row = () => rig.env.sqlite.query('SELECT plan_key, title, content, status, origin_path, prompt_id FROM plans').get() as Record<string, unknown>;
    // The parse derives the turn's prompt id; the member names none on the file.
    expect(row()).toEqual({ plan_key: key, title: 'Feature', content: '# Feature\n\n- [ ] step\n', status: 'active', origin_path: `.claude/plans/${path.basename(file)}`, prompt_id: null });
    expect(memberKinds()).toEqual(['session.start', 'transcript.segment', 'plan']);
    // The same content again is not re-sent; a status set on the Deployment survives the next write.
    await run('stop', { transcript_path: tx, last_assistant_message: 'done', cwd: root });
    expect(rig.rows('plans')).toBe(1);
    expect(memberKinds().filter((k) => k === 'plan')).toHaveLength(1);
    rig.env.sqlite.run(`UPDATE plans SET status = 'completed' WHERE plan_key = ?`, [key]);
    // An edit outside the hooks lands at Stop through the backstop; a write outside the plan dirs never becomes a plan.
    fs.writeFileSync(file, '# Feature\n\n- [x] step\n- [ ] more\n');
    const elsewhere = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-notes-')), 'notes.md');
    fs.writeFileSync(elsewhere, '# Not a plan');
    fs.appendFileSync(tx, JSON.stringify({ type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: elsewhere, content: '# Not a plan' } }] } }) + '\n');
    await run('stop', { transcript_path: tx, last_assistant_message: 'done', cwd: root });
    expect(row()).toMatchObject({ content: '# Feature\n\n- [x] step\n- [ ] more\n', status: 'completed' });
    expect(rig.rows('plans')).toBe(1);
  });

  it('ships the subagent transcripts beside the session under their own identity and role, and the parse reads them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-sub-'));
    const tx = path.join(dir, `${session}.jsonl`);
    fs.writeFileSync(tx, JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'delegate' } }) + '\n');
    const sibling = path.join(dir, session, 'subagents', 'agent-abc.jsonl');
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    const fixture = fs.readFileSync(path.join(FIXTURES, 'claude-parse-subagent.jsonl'), 'utf8');
    fs.writeFileSync(sibling, fixture.replaceAll('"sessionId": "s1"', `"sessionId": ${JSON.stringify(session)}`));
    await run('session-start', { transcript_path: tx, cwd: '/work/repo' });
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    const transcripts = rig.env.sqlite.query('SELECT role, origin_path, size FROM transcripts ORDER BY role').all() as Array<{ role: string; origin_path: string; size: number }>;
    expect(transcripts.map((t) => t.role)).toEqual(['primary', 'subagent']);
    expect(transcripts[1].size).toBe(fs.statSync(sibling).size);
    const state = readSessionState(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).dir, session);
    expect(Object.keys(state.siblings)).toEqual([sibling]);
    expect(state.siblings[sibling].nextOffset).toBe(fs.statSync(sibling).size);
    await parseAll();
    expect((await texts('prompt'))).toContain('search the codebase for the retention leaf');
    // Nothing new to ship on a second Stop.
    const before = captured();
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    expect(captured()).toBe(before);
  });

  it('mints the identity over the head of the file and ships a transcript replaced in place as a transcript of its own', async () => {
    const padding = 'x'.repeat(TRANSCRIPT_HEAD_HASH_BYTES);
    const tx = transcript([{ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: `first ${padding}` } }]);
    await run('session-start', { transcript_path: tx, cwd: '/work/repo' });
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    const held = rig.env.sqlite.query('SELECT transcript_id, head_hash, size FROM transcripts').all() as Array<{ transcript_id: string; head_hash: string | null; size: number }>;
    expect(held).toHaveLength(1);
    expect(held[0].head_hash).toMatch(/^[0-9a-f]{64}$/);
    // Truncated and rewritten under the same path and inode: the head differs.
    fs.writeFileSync(tx, JSON.stringify({ type: 'user', uuid: 'u2', promptId: 'p2', message: { role: 'user', content: `second ${padding}` } }) + '\n');
    const out = await run('stop', { transcript_path: tx, last_assistant_message: '' });
    expect(out.stderr).toContain('was replaced under its path');
    const after = rig.env.sqlite.query('SELECT transcript_id, head_hash, size FROM transcripts ORDER BY first_received_at, transcript_id').all() as Array<{ transcript_id: string; head_hash: string; size: number }>;
    expect(after).toHaveLength(2);
    expect(after.map((t) => t.transcript_id)).toContain(held[0].transcript_id);
    const fresh = after.find((t) => t.transcript_id !== held[0].transcript_id)!;
    expect(fresh.head_hash).not.toBe(held[0].head_hash);
    expect(fresh.size).toBe(fs.statSync(tx).size);
    expect(readSessionState(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).dir, session).transcript?.transcriptId).toBe(fresh.transcript_id);
    expect(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).readRefused().entries).toEqual([]);
  });
});

describe('member hooks through the worker: retention and plan files', () => {
  it('prunes the state of a session delivered long ago only after a drain that ran and delivered everything; a drain another process holds the lease for delivers nothing', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    const old = 'sess-delivered-long-ago';
    const past = Date.now() - MEMBER_SESSION_STATE_RETENTION_MS - 86_400_000;
    updateSessionState(spool.dir, old, (state) => { state.delivered.push('cortex'); }, past);
    expect(fs.existsSync(sessionStatePath(spool.dir, old))).toBe(true);
    const tx = transcript([{ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'x' } }]);
    // Another process holds this session's drain lease: the helper's drain is skipped, and skipped is not delivered.
    const lease = LifecycleLock.acquire(path.join(spool.dir, `.${session}.drain.lock`), { command: 'test' });
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) throw new Error('the test session drain lease was not acquired');
    try {
      await run('session-start', { transcript_path: tx, cwd: '/work/repo' });
      expect(fs.existsSync(sessionStatePath(spool.dir, old))).toBe(true);
      await run('stop', { transcript_path: tx, last_assistant_message: '' });
      expect(fs.existsSync(sessionStatePath(spool.dir, old))).toBe(true);
    } finally {
      lease.lock.release();
    }
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    expect(fs.existsSync(sessionStatePath(spool.dir, old))).toBe(false);
  });

  it('says so when a plan file the turn wrote cannot be read at Stop, and reads a record torn across two reads whole', async () => {
    const root = resolveWorktreeRoot(process.cwd()) ?? resolveMemberProjectRoot(process.cwd());
    const gone = path.join(root, '.claude/plans', `gone-${session}-${process.pid}.md`);
    const line = JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: gone, content: '# Gone' } }] } }) + '\n';
    const tx = transcript([{ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'write then delete' } }]);
    await run('session-start', { transcript_path: tx, cwd: root });
    // The record is half written when Stop fires: the member holds the read at the last complete line.
    fs.appendFileSync(tx, line.slice(0, 40));
    await run('stop', { transcript_path: tx, last_assistant_message: '', cwd: root });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    expect(readSessionState(spool.dir, session).transcript?.parsedSize).toBe(fs.statSync(tx).size - 40);
    fs.appendFileSync(tx, line.slice(40));
    const out = await run('stop', { transcript_path: tx, last_assistant_message: '', cwd: root });
    expect(out.stderr).toContain(`plan file .claude/plans/${path.basename(gone)} is absent — read pending`);
    expect(rig.rows('plans')).toBe(0);
    expect(readSessionState(spool.dir, session).transcript?.parsedSize).toBe(fs.statSync(tx).size);
  });
});

describe('member hooks through the worker: codex', () => {
  it('records a run without a terminal like any session: its start, prompt, tool call and reply', async () => {
    const tx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-codex-')), `rollout-2026-09-01T10-00-00-${session}.jsonl`);
    const at = '2026-09-01T10:00:00.000Z';
    const item = (payload: Record<string, unknown>) => ({ timestamp: at, type: 'response_item', payload });
    fs.writeFileSync(tx, [
      { timestamp: at, type: 'session_meta', payload: { id: session, cwd: '/repo', originator: 'codex_exec', source: 'exec' } },
      { timestamp: at, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>' }] }),
      item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'review the change' }] }),
      item({ type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: '{"cmd":"git diff"}' }),
      item({ type: 'function_call_output', call_id: 'call-1', output: 'a diff' }),
      item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It holds.' }] }),
      { timestamp: at, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const hook = (name: Parameters<typeof run>[0], raw: Record<string, unknown> = {}) => run(name, { transcript_path: tx, cwd: '/repo', ...raw }, undefined, 'codex');

    await hook('session-start');
    const prompted = await hook('user-prompt-submit', { prompt: 'review the change' });
    await hook('stop', { last_assistant_message: 'It holds.' });
    await hook('session-end');
    await parseAll();

    expect(prompted.stdout).toContain(`Session:: \`${session}\``);
    expect(memberKinds()).toContain('session.start');
    const held = await readFixtureRecords(rig.env.serverEnv, 'proj_1');
    expect(held.filter((row) => row.k === 'prompt' && row.origin === 'user').map((row) => row.text)).toEqual(['review the change']);
    expect(await texts('reply')).toEqual(['It holds.']);
    expect(held.filter((row) => row.k === 'tool')).toHaveLength(1);
  });

  it('registers, injects and ships the rollout as the delta; the parse writes the prompt, the reply and the call the rollout holds', async () => {
    const tx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-codex-')), `rollout-2026-09-01T10-00-00-${session}.jsonl`);
    // A rollout opens each turn with its `turn_context`, which a transcript pinned to Codex's turn key names prompts by.
    const [header, ...rest] = fs.readFileSync(path.join(FIXTURES, 'codex-parse-basic.jsonl'), 'utf8').split('\n');
    fs.writeFileSync(tx, [header, JSON.stringify({ type: 'turn_context', timestamp: '2026-09-01T10:00:00Z', payload: { turn_id: 'turn-1' } }), ...rest].join('\n'));
    fs.appendFileSync(tx, '\n{"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}\n');
    await run('session-start', { hook_event_name: 'SessionStart', transcript_path: tx, cwd: '/repo' }, undefined, 'codex');
    const ups = await run('user-prompt-submit', { hook_event_name: 'UserPromptSubmit', transcript_path: tx, prompt: 'summarise the ingest path', cwd: '/repo' }, undefined, 'codex');
    expect(ups.stdout).toContain(`Session:: \`${session}\``);
    // The rollout holds every call, so the tool hook ships none of its own.
    await run('post-tool-use', { hook_event_name: 'PostToolUse', transcript_path: tx, tool_name: 'shell', tool_input: { command: 'ls' }, tool_response: 'a.ts', cwd: '/repo' }, undefined, 'codex');
    await run('stop', { hook_event_name: 'Stop', transcript_path: tx, last_assistant_message: 'done', cwd: '/repo' }, undefined, 'codex');
    expect(memberKinds()).toEqual(['session.start', 'transcript.segment']);
    await parseAll();
    expect((await texts('prompt'))).toEqual(['summarise the ingest path']);
    expect(await texts('reply')).toHaveLength(1);
    expect((await readFixtureRecords(rig.env.serverEnv,'proj_1')).filter(row=>row.k==='tool')).toHaveLength(1);
    expect((rig.env.sqlite.query('SELECT agent FROM sessions').get() as { agent: string }).agent).toBe('codex');
    assertNoRetired();
  });
});

it('captures one Grok Build session across load and shutdown, with each result on its transcript prompt', async () => {
  const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) => run(name, raw, undefined, 'grok-build');
  expect((await hook('session-start', { source: 'new' })).stdout).not.toContain('additionalContext');
  const dir = path.join(mycoHome, 'agent-transcripts', session);
  const tx = path.join(dir, session + '.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  const lines = fs.readFileSync(path.join(FIXTURES, 'grok-build-parse-basic.jsonl'), 'utf8');
  fs.writeFileSync(tx, lines);
  const first = await hook('post-tool-use', { transcript_path: tx, tool_name: 'read_file', tool_use_id: 'call-a\nfc_1', tool_response: 'contents' });
  expect(first.stdout).toContain('additionalContext');
  for (const [parent, id, text] of [[session, 'child', 'Read it'], ['child', 'grandchild', 'Read more']] as const) {
    const delegation = { transcript_path: tx, subagentId: id, subagentType: 'reader' };
    await hook('subagent-start', delegation);
    const nested = { session_id: id, subagentType: 'reader' };
    await hook('session-start', nested);
    const full = path.join(dir, 'subagents', id, id + '.jsonl');
    const flat = path.join(path.dirname(dir), parent, 'subagents', id + '.jsonl');
    const copy = lines.split('{"type":"turn_ended"}')[0]!.replace('Check the fixture', text).replace('fc_1', id);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.mkdirSync(path.dirname(flat), { recursive: true });
    fs.writeFileSync(full, copy);
    fs.writeFileSync(flat, copy.replace('"id":"call-a\\n' + id + '",', '') + '{"type":"turn_ended"}\n');
    await hook('post-tool-use', { ...nested, transcriptPath: full, toolName: 'read_file', toolUseId: 'call-a\n' + id, toolResult: id });
    await hook('session-end', { ...nested, transcript_path: full });
    await hook('subagent-stop', { ...nested, transcript_path: full, subagentId: id });
  }
  await hook('post-tool-use', { transcript_path: tx, tool_name: 'read_file', tool_use_id: 'missing', tool_response: 'late' });
  await hook('post-tool-use-failure', { transcript_path: tx, tool_name: 'shell', tool_use_id: 'call-a\nfc_2', error: 'exit 1' });
  await hook('stop', { transcript_path: tx });
  await hook('session-end', { transcript_path: tx });
  await hook('stop', { transcript_path: tx, reason: 'shutdown' });
  await hook('session-start', { transcript_path: tx, source: 'load' });
  await parseAll();
  expect(rig.env.sqlite.query('SELECT agent,session_id FROM sessions').all()).toEqual([{ agent: 'grok-build', session_id: session }]);
  expect(memberKinds().filter(k => k === 'session.start')).toHaveLength(1);
  expect(rig.rows("events WHERE kind='turn'")).toBe(1);
  expect(await texts('prompt')).toEqual(['Check the fixture', 'Read it', 'Read more', 'Try again']);
  expect(await texts('reply')).toEqual(['Checked']);
  await parseAll(TRANSCRIPT_IDLE_MS);
  expect(await texts('reply')).toEqual(['Checked', 'Checked', 'Checked', 'Failed']);
  const rows = await readFixtureRecords(rig.env.serverEnv, 'proj_1');
  const prompt = (text: string) => rows.find(row => row.k === 'prompt' && row.text === text)!;
  const delegated = rig.env.sqlite.query("SELECT payload FROM events WHERE kind='subagent.start'").get() as { payload: string };
  expect(prompt('Read it')).toMatchObject({ origin: 'agent_dispatch', thread_id: JSON.parse(delegated.payload).subagentId });
  const tool = (key: string) => rows.find(row => row.k === 'tool' && row.id === canonicalRecordId(deriveId, { kind: 'tool-call', sessionId: session, source: { key, block: 0 } }));
  expect(tool('call-a\nfc_1')).toMatchObject({ prompt_id: prompt('Check the fixture').id, output_preview: 'contents' });
  expect(tool('call-a\nfc_2')).toMatchObject({ prompt_id: prompt('Try again').id, error_message: 'exit 1' });
  expect(tool('call-a\nchild')).toMatchObject({ prompt_id: prompt('Read it').id, output_preview: 'child' });
  expect(tool('call-a\ngrandchild')).toMatchObject({ prompt_id: prompt('Read more').id, output_preview: 'grandchild' });
  expect(tool('missing')).toMatchObject({ prompt_id: prompt('Try again').id, output_preview: 'late' });
});

describe('member hooks through the worker: an agent that replaces its transcript at each step', () => {
  let tx = '';
  beforeEach(() => { tx = path.join(mycoHome, 'agent-transcripts', session, `${session}.jsonl`); });
  const user = (text: string) => ({ role: 'user', message: { content: [{ type: 'text', text: `<user_query>\n${text}\n</user_query>` }] } });
  const reply = (text: string, ...ids: string[]) => ({
    role: 'assistant', message: { content: [{ type: 'text', text }, ...ids.map((id) => ({ type: 'tool_use', id, name: 'read_file', input: {} }))] },
  });
  const rewrite = (file: string, ...records: object[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.next`, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    fs.renameSync(`${file}.next`, file);
  };
  const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown> = {}, opts: Partial<Parameters<typeof runHook>[2]> = {}) =>
    runHook(name, { session_id: session, transcript_path: tx, ...raw }, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'grok-build', ...opts });
  const tool = (raw: Record<string, unknown> = {}) => hook('post-tool-use', { tool_name: 'read_file', tool_use_id: crypto.randomUUID(), tool_response: 'contents', ...raw });
  const held = (role = 'primary') => (rig.env.sqlite.query('SELECT size FROM transcripts WHERE role=? ORDER BY first_received_at, size').all(role) as Array<{ size: number }>).map((row) => row.size);
  const told = async (elapsed = TRANSCRIPT_IDLE_MS) => { await parseAll(elapsed); return [await texts('prompt'), await texts('reply')]; };
  const P = [user('old'), reply('one')];

  it('keeps one transcript per file, and sends a last line once its own turn or subagent ended', async () => {
    const child = path.join(path.dirname(tx), 'subagents', 'child', 'child.jsonl');
    const inChild = { transcript_path: child, session_id: 'child', subagentType: 'reader' };
    rewrite(tx, user('First'), reply('Looking', 'call-1'));
    await tool();
    rewrite(tx, user('First'));
    await tool();
    rewrite(tx, user('First'), reply('Looking', 'call-1', 'call-2'));
    rewrite(child, user('Read it'), reply('Reading', 'call-3'));
    await tool(inChild);
    await hook('stop');
    rewrite(child, user('Read it'), reply('Reading', 'call-3', 'call-4'), reply('The heading'));
    await hook('subagent-stop', { ...inChild, subagentId: 'child' });
    rewrite(tx, user('First'), reply('Looking', 'call-1', 'call-2'), reply('Answer'), user('Second'), reply('Done'));
    await hook('stop');
    expect([held(), held('subagent')]).toEqual([[fs.statSync(tx).size], [fs.statSync(child).size]]);
    expect(await told(0)).toEqual([['First', 'Read it', 'Second'], ['Looking\n\nAnswer']]);
    expect(await told(TRANSCRIPT_IDLE_MS)).toEqual([['First', 'Read it', 'Second'], ['Done', 'Looking\n\nAnswer', 'Reading\n\nThe heading']]);
  });

  const Q = [user('new'), reply('two')];
  const R = [user('end'), reply('fin')];
  it.each([
    ['carries on past bytes that stayed', [...P, ...Q, ...R], 1, [['end', 'new', 'old'], ['fin', 'one', 'two']]],
    ['keeps bytes of the same size that took their place', [...P, user('alt'), reply('yes')], 2, [['alt', 'new', 'old', 'old'], ['one', 'one', 'two', 'yes']]],
    ['keeps longer bytes that took their place', [...P, user('kept'), reply('yes'), ...R], 2, [['end', 'kept', 'new', 'old', 'old'], ['fin', 'one', 'one', 'two', 'yes']]],
  ] as const)('after a lost answer, %s', async (_what, next, transcripts, expected) => {
    rewrite(tx, ...P);
    await hook('stop');
    rewrite(tx, ...P, ...Q);
    await hook('stop', {}, { fetch: async (input, init) => {
      const answer = await fetchSpy.fetch(input, init);
      if (typeof init?.body === 'string' && init.body.includes('transcript.segment')) throw new TypeError('fetch failed');
      return answer;
    } });
    rewrite(tx, ...next);
    await hook('stop');
    expect(held()).toHaveLength(transcripts);
    expect(held()).toContain(fs.statSync(tx).size);
    expect(await told()).toEqual(expected.map((texts) => [...texts]));
  });
});

describe('member hooks through the worker: cursor', () => {
  it('ships the tool calls its transcript cannot carry, and the delta the parse reads for prompts and replies', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-cursor-'));
    const tx = path.join(dir, 'agent-transcripts', session, `${session}.jsonl`);
    fs.mkdirSync(path.dirname(tx), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, 'cursor-agent-2026.09-redacted.jsonl'), tx);
    const cursor = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) =>
      runHook(name, { conversation_id: session, transcript_path: tx, cwd: process.cwd(), ...raw }, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'cursor' });
    await cursor('session-start', { hook_event_name: 'sessionStart' });
    await cursor('post-tool-use', { hook_event_name: 'postToolUse', tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, tool_response: ['contents'] });
    await cursor('post-tool-use-failure', { hook_event_name: 'postToolUseFailure', tool_name: 'Shell', tool_input: { command: 'false' }, error: 'exit 1' });
    expect(rig.rows("events WHERE kind IN ('tool.use','tool.failure')")).toBe(2);
    expect(rig.env.sqlite.query("SELECT json_extract(payload,'$.resultReason') AS result_reason FROM events WHERE kind='tool.failure'").get()).toEqual({ result_reason: 'reported' });
    await cursor('stop', { hook_event_name: 'stop', last_assistant_message: 'Nothing was modified.' });
    expect(rig.rows("events WHERE kind='response'")).toBe(0);
    await parseAll();
    expect((await texts('prompt'))).toEqual(['List the files in this directory and say how many there are. Do not modify anything.']);
    expect((await texts('reply'))).toHaveLength(1);
    expect((await texts('reply')).some((text) => text.endsWith('Nothing was modified.'))).toBe(true);
    // Each call names the prompt the parse derives from the same transcript line, so it lands on that turn.
    const records = await readFixtureRecords(rig.env.serverEnv, 'proj_1');
    const promptId = records.find(row => row.k === 'prompt')!.id;
    expect(records.filter(row => row.k === 'tool')).toMatchObject([
      { prompt_id: promptId, output_preview: '["contents"]' }, { prompt_id: promptId, error_message: 'exit 1' },
    ]);
    await cursor('session-end', { hook_event_name: 'sessionEnd' });
    expect(memberKinds()).toEqual(['session.start', 'transcript.segment', 'tool.use', 'tool.failure', 'session.end']);
    assertNoRetired();
  });
});

describe('member hooks through the worker: hook-source agents', () => {
  it('windsurf --phases: the response phase emits only the response, the transcript phase only the transcript work', async () => {
    const tx = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }]);
    const prompt = (text: string) => runHook('user-prompt-submit', { trajectory_id: session, tool_info: { user_prompt: text } },
      { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'windsurf' });
    await prompt('first');
    const raw = { trajectory_id: session, tool_info: { transcript_path: tx, response: 'resp' } };
    const at = Date.now();
    let clock = at;
    await runHook('stop', raw, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'windsurf', argv: ['--phases', 'response'], now: () => clock++ });
    expect(rig.rows("events WHERE kind='response'")).toBe(1);
    expect(rig.rows('transcript_segments')).toBe(0);
    const events = () => fetchSpy.requests.filter(r => r.path === '/events').map(r => JSON.parse(r.body!));
    const ends = () => events().filter(e => e.kind === 'turn' && e.payload.phase === 'end');
    expect(ends().map(e => e.createdAt)).toEqual([at]);
    expect(events().find(e => e.kind === 'response').createdAt).toBe(at);
    await prompt('second');
    await runHook('stop', raw, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'windsurf', argv: ['--phases', 'transcript'] });
    expect(ends()).toHaveLength(1);
    expect(rig.env.sqlite.query('SELECT working_since FROM sessions WHERE session_id=?').get(session)).toEqual({ working_since: expect.any(Number) });
    expect(rig.rows("events WHERE kind='response'")).toBe(1);
    expect(rig.rows('transcript_segments')).toBe(1);
  });

  for (const agent of ['copilot', 'antigravity']) {
    it(`${agent}: hooks and repeated transcript publication produce one prompt, tool and reply`, async () => {
      const tx = transcript(fs.readFileSync(path.join(FIXTURES, `${agent}-parse-basic.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
      const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) =>
        runHook(name, { session_id: session, conversationId: session, transcript_path: tx, transcriptPath: tx, cwd: '/repo', ...raw },
          { helpers: 'run', fetch: fetchSpy.fetch, symbiont: agent });
      await hook('session-start', { hook_event_name: 'SessionStart' });
      await hook('user-prompt-submit', { hook_event_name: 'UserPromptSubmit', prompt: 'Inspect the orchard.' });
      await hook('post-tool-use', { hook_event_name: 'PostToolUse', tool_name: 'view', tool_input: { path: 'orchard.txt' }, tool_response: 'Pear trees',
        stepIdx: 3, toolCall: { name: 'read_file', args: { Path: 'orchard.txt' } } });
      await hook('stop', { hook_event_name: 'Stop', last_assistant_message: 'The orchard has pears.' });
      await parseAll();
      await hook('stop', { hook_event_name: 'Stop', last_assistant_message: 'The orchard has pears.' });
      await parseAll();
      expect(await texts('prompt')).toEqual(['Inspect the orchard.']);
      expect(await texts('reply')).toEqual(['The orchard has pears.']);
      const rows = await readFixtureRecords(rig.env.serverEnv, 'proj_1');
      const promptId = rows.find(row => row.k === 'prompt')!.id;
      expect(rows.filter(row => row.k === 'tool').map(row => row.prompt_id)).toEqual([promptId]);
      if (agent === 'copilot') {
        await hook('subagent-start', { agent_id: 'orchard-agent', agent_type: 'Explorer' });
        const start = rig.env.sqlite.query("SELECT payload FROM events WHERE kind='subagent.start'").get() as { payload: string };
        expect(JSON.parse(start.payload)).toMatchObject({ parentPromptId: promptId, agentType: 'Explorer' });
      }
    });
  }
});

describe('refused hook invocations', () => {
  const status = async (includeAdvice = false): Promise<string[]> => {
    const lines: string[] = [];
    await runMemberCli(['status'], { mycoHome, fetch: rig.fetch, stdout: (l) => lines.push(l), stderr: () => {} });
    return lines.filter((l, i) => l.startsWith('refused hook:') || (includeAdvice && lines[i - 1]?.startsWith('refused hook:')));
  };

  it('captures nothing, says why, and is counted where status and doctor show it', async () => {
    expect({ status: await status(), doctor: refusedHookChecks(mycoHome, Date.now()) }).toEqual({ status: [], doctor: [] });
    const cases: Array<[string, string | null]> = [['no --symbiont', null], ['a harness no manifest knows', 'no-such-harness']];
    for (const [what, symbiont] of cases) {
      const out = await runHook('session-start', { session_id: `sess-unnamed-${String(symbiont)}`, hook_event_name: 'SessionStart', cwd: process.cwd() }, { helpers: 'run', fetch: fetchSpy.fetch, symbiont });
      expect({ what, refused: out.stderr.includes('hook command must declare --symbiont <harness>'), spooled: new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).stateSessionIds() })
        .toEqual({ what, refused: true, spooled: [] });
    }
    expect(dialled()).toEqual([]);
    expect(await status()).toEqual(['refused hook: 2 hook invocation(s) on this machine named no harness Myco knows (`--symbiont <harness>`), so captured nothing']);
    expect(refusedHookChecks(mycoHome, Date.now()).map((c) => [c.name, c.status, c.detail.includes('2 hook invocation(s) on this machine named no harness')])).toEqual([['Capture', 'warn', true]]);
  });

  it('allows the agent to stop but refuses malformed input before spooling or starting delivery', async () => {
    for (const [body, reason] of [[{ conversationId: { id: 'not-text' } }, 'session id must be text'], [[], 'hook input must be a JSON object']] as const) {
      const out = await runHook('stop', body, { symbiont: 'antigravity', fetch: fetchSpy.fetch });
      expect(JSON.parse(out.stdout)).toEqual({ decision: 'allow' });
      expect(out.stderr).toContain(reason);
      expect(out.starts).toEqual([]);
    }
    expect(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).stateSessionIds()).toEqual([]);
    const advice = 'Check the agent’s hook diagnostics for malformed input.';
    expect(await status(true)).toEqual(['refused hook: 2 hook invocation(s) on this machine received malformed hook input, so captured nothing', expect.stringContaining(advice)]);
    expect(refusedHookChecks(mycoHome, Date.now())).toMatchObject([{ status: 'warn', detail: expect.stringContaining(advice) }]);
  });
});
