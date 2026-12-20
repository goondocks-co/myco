import { readFixtureRecords, publishFixtureDocuments } from '../myco-server/helpers/fixtures.js';
/**
 * The retained hooks of every tier-1 harness, driven with stdin fixtures
 * through the in-process worker.
 *
 * For an agent the Deployment parses, the hooks register the session, inject,
 * ship the transcript delta and the plan files the turn wrote, and end the
 * session — and write no turn row: the prompts, replies and tool calls land
 * when the Deployment's parse reads the bytes the hooks shipped. The member
 * kinds on the wire are session.start, transcript.segment, plan and
 * session.end; Cursor adds tool.use and tool.failure, which its transcript
 * cannot carry. No retired daemon route is ever dialled.
 */
import { promptIdFor } from '@myco-server-worker/ingest/parsers/index.js';
import { releaseProvenance, reconcileReleaseProvenance } from '@myco-server-worker/core/release-provenance.js';
import { asOwner, OWNER_ENV } from '../myco-server/helpers/owner.js';
import { connectRepository, githubFixture, withReads } from '../myco-server/helpers/github-app.js';
import { REPO, fakeGithub } from '../myco-server/helpers/github-fake.js';
import worker from '@myco-server-worker/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { HOOK_CONFIG } from '@myco/hooks/hook-config.generated.js';
import { evaluateUserPromptRules, resolveSubagentThread } from '@myco/hooks/capture-rules.js';
import { canonicalRecordId } from '@goondocks/myco-shared/record-identity';
import { deriveId, mintId, planKeyForPromptTag, promptEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { MEMBER_SESSION_STATE_RETENTION_MS, TRANSCRIPT_HEAD_HASH_BYTES } from '@myco/member/constants.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { readSessionState, sessionStatePath, updateSessionState } from '@myco/member/session-state.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { resolveWorktreeRoot } from '@myco/project-root.js';
import { TRANSCRIPT_IDLE_MS } from '@myco-server-worker/ingest/parse.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { registerTestMember, recordingFetch, runHook } from './helpers/hooks.js';
import { FEATURES_HEADER, MAX_ID_CHARS, MEMBER_FEATURES, TURN_END_HEADER } from '@goondocks/myco-shared/member-protocol';
import { cacheDeploymentFeatures } from '@myco/member/context-cache.js';
import { BAGGAGE_ENV } from '@myco/member/session-lineage.js';
import { run as runMemberCli } from '@myco/cli/member.js';
import { runHelperVerb } from '@myco/cli/member-helper.js';
import { TAIL_IDLE_MS } from '@myco/member/backlog.js';
import { readRefusedHook, REFUSED_HOOK_RETENTION_MS } from '@myco/member/refused-hooks.js';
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

it('places a worker by its last observed turn after its worktree is removed', async () => {
  const repo = process.cwd();
  const worktree = path.join(mycoHome, 'worker');
  const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-qb', 'worker', worktree], { stdio: 'ignore' });
  const raw = { cwd: worktree, transcript_path: transcript([{ type: 'user', message: { role: 'user', content: 'make a change' } }]) };
  await run('session-start', { ...raw, hook_event_name: 'SessionStart' });
  fs.writeFileSync(path.join(worktree, 'work.txt'), 'tracked work');
  await run('stop', { ...raw, hook_event_name: 'Stop' });
  const turns = () => fetchSpy.requests.filter(request => request.path === '/events').map(request => JSON.parse(request.body!)).filter(event => event.kind === 'turn');
  expect(turns().at(-1)?.payload).toMatchObject({ phase: 'end', dirty: true });
  git('add', 'work.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'worker change');
  const head = git('rev-parse', 'HEAD');
  await run('stop', { ...raw, hook_event_name: 'Stop' });
  execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', worktree], { stdio: 'ignore' });
  await run('stop', { ...raw, hook_event_name: 'Stop' });

  const project = 'proj_1';
  const tag = 'refs/tags/a/v1.2.0';
  const github = githubFixture();
  const env = withReads(rig.env.serverEnv, github, fakeGithub({ ...REPO, commits: [head], contains: { ...REPO.contains, [tag]: [head] } }));
  await connectRepository(env, project);
  await releaseProvenance(rig.env.db).save(project, {
    revision: null, enabled: true, productionRefs: [tag], integrationRefs: ['main'], packageMap: [], includeUnknown: true, maxLookups: 50,
  }, 'mem_1', 1);
  await reconcileReleaseProvenance(env, Date.now());
  const response = await worker.fetch(await asOwner(rig.env.db, `/api/projects/${project}/sessions/${session}/commits`), { ...rig.env.env, ...OWNER_ENV });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    observations: [{ point: 'session_start' }, { point: 'turn_end', headSha: head, branch: 'worker', changes: 'none' }],
    release: { state: 'released', basisRef: tag, covers: { point: 'turn_end', current: true } },
  });
});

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

    expect(memberKinds()).toEqual(['session.start', 'transcript.segment', 'session.end', 'session.end']);
    expect(rig.env.sqlite.query("SELECT COUNT(*) AS n FROM knowledge_git_provenance WHERE session_id = ? AND capture_point = 'session_end'").get(session)).toEqual({ n: 1 });
    assertNoRetired();
    expect(new Set(dialled())).toEqual(new Set(['/events', '/context/prompt', '/context/session', ...dialled().filter((p) => p.startsWith('/blobs/'))]));
    expect(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).sessionIds()).toEqual([]);
  });

  it('a session-start drop rule and a user-prompt drop rule emit nothing and dial nothing', async () => {
    const tx = transcript([{ type: 'user', entrypoint: 'sdk-py', message: { role: 'user', content: 'x' } }]);
    const ss = await run('session-start', { transcript_path: tx });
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

  it('a person’s local shell context asks for no model context and captures no hook prompt', async () => {
    const tx = transcript([{ type: 'user', message: { role: 'user', content: '<bash-input>pwd</bash-input>' } }]);
    const answer = await run('user-prompt-submit', { transcript_path: tx, prompt: '<bash-input>pwd</bash-input>' }, undefined, 'claude-code');
    expect(answer.stdout).toContain('Session::');
    expect(dialled()).toEqual([]);
    expect(rig.rows('events')).toBe(0);
  });

  it('pre-tool-use writes the empty response and dials nothing', async () => {
    const r = await run('pre-tool-use', { tool_name: 'Read', tool_input: { file_path: '/x' } });
    expect(r.stdout).toBe('');
    expect(dialled()).toEqual([]);
    expect(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).sessionIds()).toEqual([]);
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

  it('a hook under an unknown symbiont takes its default budget, records nothing, and never dials', async () => {
    const tx = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }]);
    const pre = await runHook('pre-tool-use', { session_id: session, hook_event_name: 'PreToolUse', transcript_path: tx, tool_name: 'Read', tool_input: { file_path: '/x' } }, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'not-a-symbiont' });
    expect(pre.stdout).toBe('');
    expect(dialled()).toEqual([]);
    expect(rig.rows('events')).toBe(0);
  });

  it('a prompt carrying sub-agent thread fields projects them — but codex, the only symbiont that declares the paths, drops those prompts first', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    const parentPromptId = mintId();
    const ctx: EnvelopeContext = { agent: 'codex', sessionId: 'sess-parent-thread', stage: spool.stagerFor('sess-parent-thread'), version: '2.0.0-test' };
    await rig.postEvent(promptEvent(ctx, { promptId: parentPromptId, text: 'parent asks' }).envelope);
    const childCtx: EnvelopeContext = { ...ctx, sessionId: 'sess-child-thread', stage: spool.stagerFor('sess-child-thread') };
    await rig.postEvent(promptEvent(childCtx, { promptId: mintId(), text: 'child works', parentPromptId, threadId: deriveId('thread', 'thr_child'), threadLabel: 'Explorer' }).envelope);
    const row = rig.env.sqlite.query(`SELECT json_extract(payload,'$.parentPromptId') AS parent_prompt_id,json_extract(payload,'$.threadId') AS thread_id,json_extract(payload,'$.threadLabel') AS thread_label FROM events WHERE kind='prompt' AND json_extract(payload,'$.text')=?`).get('child works') as { parent_prompt_id: string; thread_id: string; thread_label: string };
    expect(row).toEqual({ parent_prompt_id: parentPromptId, thread_id: deriveId('thread', 'thr_child'), thread_label: 'Explorer' });

    const declaring = Object.entries(HOOK_CONFIG).filter(([, entry]) => entry.subagentParentPath !== undefined).map(([name]) => name);
    expect(declaring).not.toEqual([]);
    for (const agent of declaring) {
      const meta = { source: { subagent: { thread_spawn: { parent_thread_id: 'sess-parent-thread', agent_nickname: 'Explorer' } } } };
      expect({ agent, thread: resolveSubagentThread(agent, meta)?.parentSessionId }).toEqual({ agent, thread: 'sess-parent-thread' });
      expect({ agent, action: evaluateUserPromptRules(agent, { prompt: 'child works', transcriptMeta: meta }).action }).toEqual({ agent, action: 'drop' });
    }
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

  it('captures pasted plans from their native submission once and excludes injected context', async () => {
    const tx = transcript([{ type: 'user', uuid: 'initial', promptId: 'initial-key', message: { role: 'user', content: 'x' } }]);
    await run('session-start', { transcript_path: tx, cwd: '/work/repo' });
    const text = 'Approved:\n<ultraplan>\n# Pasted\n\n- [ ] do it\n</ultraplan>';
    const input = { transcript_path: tx, prompt: text, prompt_id: 'k-pasted' };
    await run('user-prompt-submit', input);
    await run('user-prompt-submit', input);
    const asked = JSON.parse(fetchSpy.requests.find((r) => r.path === '/context/prompt')!.body!) as { promptId: string };
    fs.appendFileSync(tx, JSON.stringify({ type: 'user', uuid: 'pasted-record', promptId: 'k-pasted', message: { role: 'user', content: text } }) + '\n');
    fs.appendFileSync(tx, JSON.stringify({ type: 'user', uuid: 'injected-record', promptId: 'injected', isMeta: true, message: { role: 'user', content: '<system-reminder>quoting <ultraplan># Quoted</ultraplan></system-reminder>' } }) + '\n');
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    await parseAll();
    expect(rig.env.sqlite.query('SELECT plan_key, title, content, status, origin_path, prompt_id FROM plans').get()).toEqual({
      plan_key: planKeyForPromptTag(session, 'ultraplan', asked.promptId), title: 'Pasted', content: '# Pasted\n\n- [ ] do it', status: 'active', origin_path: 'transcript:ultraplan', prompt_id: asked.promptId,
    });
    await run('stop', { transcript_path: tx, last_assistant_message: '' });
    await parseAll();
    expect(rig.rows('plans')).toBe(1);
    expect(memberKinds().filter(kind => kind === 'plan')).toEqual([]);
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

  it('restores the session block once per compaction from the start the harness fires after compacting', async () => {
    rig.env.sqlite.query(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'cortex', 1, ?, 'test')`).run(Date.now());
    rig.env.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('instructions.template', ?, ?, 'test')`).run(JSON.stringify('Keep the plan current.'), Date.now());
    const tx = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }]);
    // A first start on this machine has nothing cached but its Project line: the helper it kicks fetches the block for
    // the next.
    const prime = await runHook('session-start', { session_id: 'sess-prime', transcript_path: tx, cwd: '/work/repo', source: 'startup' }, { helpers: 'run', fetch: fetchSpy.fetch });
    expect(prime.stdout).toContain('Project:: `proj_1`');
    expect(prime.stdout).not.toContain('Keep the plan current.');
    expect((await run('session-start', { transcript_path: tx, cwd: '/work/repo', source: 'startup' })).stdout).toContain('Keep the plan current.');
    expect((await run('session-start', { transcript_path: tx, cwd: '/work/repo', source: 'compact' })).stdout).toContain('Keep the plan current.');
    expect((await run('session-start', { transcript_path: tx, cwd: '/work/repo', source: 'compact' })).stdout).toContain('Keep the plan current.');
    expect(readSessionState(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).dir, session).delivered).toEqual(['cortex', 'cortex-compact:1', 'cortex-compact:2']);
    expect((await run('session-start', { transcript_path: tx, cwd: '/work/repo', source: 'resume' })).stdout).toBe('');
    expect(new Set(memberKinds())).toEqual(new Set(['session.start', 'transcript.segment']));
  });
});

describe('member hooks through the worker: the turn-end mark', () => {
  /** Every transcript segment posted, with its session and whether it carried the turn-end mark. */
  const segmentPosts = () => fetchSpy.requests
    .filter((r) => r.path === '/events' && r.body !== undefined)
    .map((r) => ({ envelope: JSON.parse(r.body!) as { kind: string; sessionId: string }, marked: r.headers[TURN_END_HEADER] === '1' }))
    .filter((p) => p.envelope.kind === 'transcript.segment')
    .map((p) => `${p.envelope.sessionId} ${p.marked ? 'marked' : 'unmarked'}`);
  const offline: typeof rig.fetch = async () => { throw new TypeError('fetch failed'); };
  const line = (text: string) => ({ type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } });

  /** When the Deployment holds each segment as created: the time a turn end rides on. */
  const segmentStamps = (sessionId: string) => fetchSpy.requests
    .filter((r) => r.path === '/events' && r.body !== undefined)
    .map((r) => JSON.parse(r.body!) as { kind: string; sessionId: string; createdAt: number })
    .filter((e) => e.kind === 'transcript.segment' && e.sessionId === sessionId)
    .map((e) => e.createdAt);
  const turnEnds = (sessionId: string) => (rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND kind = 'turn'`).get(sessionId) as { n: number }).n;

  it('tells a Deployment of a turn end when it happened: a mark rides the segment that reaches it, stamped with the turn\'s end, until the Deployment advertises turn events', async () => {
    // Offline from the start: nothing is known of the Deployment's features, so the Stop leaves a mark.
    const txA = transcript([line('a')], 'sess-a');
    await runHook('session-start', { session_id: 'sess-a', hook_event_name: 'SessionStart', transcript_path: txA, cwd: '/work/repo' }, { helpers: 'run', fetch: offline });
    // The turn ended an hour ago, by the hook's clock.
    const stoppedAt = Date.now() - 3_600_000;
    await runHook('stop', { session_id: 'sess-a', hook_event_name: 'Stop', transcript_path: txA, last_assistant_message: 'x' }, { helpers: 'run', fetch: offline, now: () => stoppedAt });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    expect(spool.pendingTurnEnds('sess-a').map((p) => p.mark.atSize)).toEqual([fs.statSync(txA).size]);

    // Back online. Session b's start runs the helper, which ships session a's segment: it reaches the mark and carries
    // the turn's own end, not the time it shipped.
    const txB = transcript([line('b')], 'sess-b');
    await runHook('session-start', { session_id: 'sess-b', hook_event_name: 'SessionStart', transcript_path: txB, cwd: '/work/repo' }, { helpers: 'run', fetch: fetchSpy.fetch });
    expect(segmentPosts().filter((p) => p.startsWith('sess-a'))).toEqual(['sess-a marked']);
    expect(segmentStamps('sess-a')).toEqual([stoppedAt]);
    expect(spool.pendingTurnEnds('sess-a')).toEqual([]);

    // The Deployment's answers advertised `turn`: session b's Stop is a turn event, and its segment carries no mark.
    await runHook('stop', { session_id: 'sess-b', hook_event_name: 'Stop', transcript_path: txB, last_assistant_message: 'x' }, { helpers: 'run', fetch: fetchSpy.fetch });
    expect(turnEnds('sess-b')).toBe(1);
    expect(segmentPosts().filter((p) => p.startsWith('sess-b'))).toEqual(['sess-b unmarked']);
    expect(spool.pendingTurnEnds('sess-b')).toEqual([]);
  });
});

describe('member hooks through the worker: turn ends told by the transcript alone', () => {
  it('ends a segment at every mark, each stamped with its own turn, ignores a mark naming another transcript, and holds the turn under way, a mark written mid-ship included, until its end', async () => {
    // A Deployment from before `turn`: no answer of its names a feature, so every turn end is a mark.
    const stripped: typeof rig.fetch = async (input, init) => {
      const res = await fetchSpy.fetch(input, init);
      const headers = new Headers(res.headers);
      headers.delete(FEATURES_HEADER);
      return new Response(await res.text(), { status: res.status, headers });
    };
    let midShip: (() => void) | null = null;
    const fetch: typeof rig.fetch = async (input, init) => {
      const req = new Request(input, init);
      if (midShip !== null && new URL(req.url).pathname.startsWith('/blobs/')) { const act = midShip; midShip = null; act(); }
      return stripped(req);
    };
    const id = 'sess-marks';
    const line = (text: string) => `${JSON.stringify({ type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } })}\n`;
    const tx = transcript([], id);
    fs.writeFileSync(tx, line('one'));
    const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>, now?: () => number, helpers: 'run' | 'record' = 'record') =>
      runHook(name, { session_id: id, transcript_path: tx, cwd: '/work/repo', ...raw }, { helpers, fetch, now });
    await hook('session-start', {}, undefined, 'run');
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    // Two turns end before any helper runs: two marks a few bytes apart, inside what one segment would carry.
    const t1 = Date.now() - 60_000;
    await hook('stop', { last_assistant_message: 'x' }, () => t1);
    const x1 = fs.statSync(tx).size;
    fs.appendFileSync(tx, line('two'));
    const t2 = Date.now() - 30_000;
    await hook('stop', { last_assistant_message: 'y' }, () => t2);
    const x2 = fs.statSync(tx).size;
    // A mark naming a transcript this session no longer points at says nothing of this one's bytes.
    spool.appendTurnEnd(id, { slot: 'primary', transcriptId: 'tx-elsewhere', atSize: 3 }, undefined, Date.now());
    // The third turn is under way; its Stop lands while the helper is shipping.
    fs.appendFileSync(tx, line('three'));
    const t3 = Date.now() - 10_000;
    let x3 = 0;
    midShip = () => {
      fs.appendFileSync(tx, line('three, done'));
      x3 = fs.statSync(tx).size;
      const transcriptId = readSessionState(spool.dir, id).transcript!.transcriptId;
      spool.appendTurnEnd(id, { slot: 'primary', transcriptId, atSize: x3 }, undefined, t3);
    };
    await hook('user-prompt-submit', { prompt: 'p' }, undefined, 'run');
    const segments = () => fetchSpy.requests
      .filter((r) => r.path === '/events' && r.body !== undefined)
      .map((r) => ({ e: JSON.parse(r.body!) as { kind: string; sessionId: string; createdAt: number; payload: { baseOffset: number; length: number } }, marked: r.headers[TURN_END_HEADER] === '1' }))
      .filter(({ e }) => e.kind === 'transcript.segment' && e.sessionId === id)
      .map(({ e, marked }) => ({ end: e.payload.baseOffset + e.payload.length, marked, at: marked ? e.createdAt : undefined }));
    // One segment per turn, each ending at its mark with its turn's end; nothing of the turn under way.
    expect(segments()).toEqual([{ end: x1, marked: true, at: t1 }, { end: x2, marked: true, at: t2 }]);
    // The mark written mid-ship waits for the pass after; the others are spent.
    expect(spool.pendingTurnEnds(id).map((p) => p.mark.atSize)).toEqual([x3]);

    await hook('user-prompt-submit', { prompt: 'q' }, undefined, 'run');
    expect(segments().slice(2)).toEqual([{ end: x3, marked: true, at: t3 }]);
    expect(spool.pendingTurnEnds(id)).toEqual([]);

    // The session ends: what its transcript holds past the last turn ships, a turn's end no longer.
    fs.appendFileSync(tx, line('after'));
    await hook('session-end', {}, undefined, 'run');
    expect(segments().slice(3)).toEqual([{ end: fs.statSync(tx).size, marked: false, at: undefined }]);
  });
});

describe('member hooks through the worker: a session its harness left without its end', () => {
  it('holds what the transcript holds past the last turn\'s end until the session has gone 15 minutes without a hook, then ships it', async () => {
    const fetch: typeof rig.fetch = async (input, init) => {
      const res = await fetchSpy.fetch(input, init);
      const headers = new Headers(res.headers);
      headers.delete(FEATURES_HEADER);
      return new Response(await res.text(), { status: res.status, headers });
    };
    const id = 'sess-killed';
    const line = (text: string) => `${JSON.stringify({ type: 'user', uuid: `u-${text}`, message: { role: 'user', content: text } })}\n`;
    const tx = transcript([], id);
    fs.writeFileSync(tx, line('one'));
    const t0 = Date.now();
    const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) =>
      runHook(name, { session_id: id, transcript_path: tx, cwd: '/work/repo', ...raw }, { helpers: 'record', fetch, now: () => t0 });
    await hook('session-start', {});
    await hook('stop', { last_assistant_message: 'x' });
    const ended = fs.statSync(tx).size;
    // The next turn was under way when the harness was killed: no Stop, no SessionEnd.
    fs.appendFileSync(tx, line('two, never finished'));
    const pass = (at: number) => runHelperVerb(['--project', 'proj_1', '--server', 'https://member-test.invalid', '--home', mycoHome], { fetch, now: () => at, lingerMs: 0, keepStderr: true });
    const ends = () => fetchSpy.requests
      .filter((r) => r.path === '/events' && r.body !== undefined)
      .map((r) => JSON.parse(r.body!) as { kind: string; sessionId: string; payload: { baseOffset: number; length: number } })
      .filter((e) => e.kind === 'transcript.segment' && e.sessionId === id)
      .map((e) => e.payload.baseOffset + e.payload.length);

    await pass(t0 + TAIL_IDLE_MS - 1_000);
    expect(ends()).toEqual([ended]);
    await pass(t0 + TAIL_IDLE_MS + 1_000);
    expect(ends()).toEqual([ended, fs.statSync(tx).size]);
  });
});

describe('member hooks through the worker: a session resumed after its end', () => {
  it('is live again: the end it recorded is cleared by its next hook', async () => {
    const tx = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }], 'sess-resumed');
    const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown> = {}) =>
      runHook(name, { session_id: 'sess-resumed', transcript_path: tx, cwd: '/work/repo', ...raw }, { helpers: 'record', fetch: fetchSpy.fetch });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    await hook('session-start');
    await hook('session-end');
    expect(readSessionState(spool.dir, 'sess-resumed').endedAt).toBeNumber();
    await hook('session-start', { source: 'resume' });
    expect(readSessionState(spool.dir, 'sess-resumed').endedAt).toBeUndefined();
  });
});

describe('member hooks through the worker: the session that launched this one', () => {
  const start = (sessionId: string, baggage: string | undefined, raw: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) =>
    runHook('session-start', { session_id: sessionId, hook_event_name: 'SessionStart', transcript_path: transcript([{ type: 'user', message: { role: 'user', content: 'x' } }], sessionId), cwd: '/work/repo', ...raw },
      { helpers: 'run', fetch: fetchSpy.fetch, env: { ...process.env, [BAGGAGE_ENV]: baggage, ...env } });
  const launchParent = (sessionId: string) => (rig.env.sqlite.query('SELECT launch_parent_session_id AS v FROM sessions WHERE session_id = ?').get(sessionId) as { v: string | null } | null)?.v;
  beforeEach(() => cacheDeploymentFeatures('https://member-test.invalid', [...MEMBER_FEATURES], mycoHome));

  it.each([
    ['unset', undefined, null],
    ['empty', '', null],
    ['absent member', 'other=value', null],
    ['upper-case key', 'GEN_AI.CONVERSATION.ID=sess-parent', null],
    ['member alone', 'gen_ai.conversation.id=sess-parent', 'sess-parent'],
    ['member first', 'gen_ai.conversation.id=sess-parent,other=value', 'sess-parent'],
    ['member last', 'other=value,gen_ai.conversation.id=sess-parent', 'sess-parent'],
    ['whitespace', ' \tother = value , \tgen_ai.conversation.id \t= sess-parent \t', 'sess-parent'],
    ['properties', 'gen_ai.conversation.id=sess-parent;flag; prop = value,other=x;another', 'sess-parent'],
    ['percent decoding', 'gen_ai.conversation.id=sess%2Dparent', 'sess-parent'],
    ['same duplicates', 'gen_ai.conversation.id=sess-parent,gen_ai.conversation.id=sess%2Dparent', 'sess-parent'],
    ['conflicting duplicates', 'gen_ai.conversation.id=sess-parent,gen_ai.conversation.id=sess-other', null],
    ['missing equals', 'gen_ai.conversation.id=sess-parent,broken', null],
    ['empty list member', 'gen_ai.conversation.id=sess-parent,,other=x', null],
    ['trailing comma', 'gen_ai.conversation.id=sess-parent,', null],
    ['invalid key', 'bad key=value,gen_ai.conversation.id=sess-parent', null],
    ['invalid property', 'gen_ai.conversation.id=sess-parent;bad key', null],
    ['empty property', 'gen_ai.conversation.id=sess-parent;', null],
    ['quoted value', 'other="value",gen_ai.conversation.id=sess-parent', null],
    ['raw newline', 'gen_ai.conversation.id=sess-parent\n', null],
    ['raw unicode', 'other=café,gen_ai.conversation.id=sess-parent', null],
    ['undecodable value', 'gen_ai.conversation.id=sess%ZZparent', null],
    ['undecodable target UTF-8', 'gen_ai.conversation.id=sess%FF', null],
    ['undecodable unrelated value', 'other=%FF,gen_ai.conversation.id=sess-parent', 'sess-parent'],
    ['empty id', 'gen_ai.conversation.id=', null],
    ['encoded whitespace', 'gen_ai.conversation.id=two%20words', null],
    ['encoded control', 'gen_ai.conversation.id=line%0Abreak', null],
    ['overlong id', 'gen_ai.conversation.id=' + 'x'.repeat(MAX_ID_CHARS + 1), null],
    ['maximum id', 'gen_ai.conversation.id=' + 'x'.repeat(MAX_ID_CHARS), 'x'.repeat(MAX_ID_CHARS)],
    ['self id', 'gen_ai.conversation.id=sess-child', null],
    ['equals in value', 'gen_ai.conversation.id=sess=parent', 'sess=parent'],
    ['plus in value', 'gen_ai.conversation.id=sess+parent', 'sess+parent'],
  ])('reads launch baggage: %s', async (_name, baggage, expected) => {
    const out = await start('sess-child', baggage ?? undefined);
    expect(out.stderr).not.toMatch(/error|refused/i);
    expect(launchParent('sess-child')).toBe(expected);
  });

  it.each(['value', 'properties'])('rejects hostile baggage in bounded parse time: %s', (shape) => {
    const PARSE_BUDGET_MS = 1_000;
    const CHILD_TIMEOUT_MS = 5_000;
    const modulePath = Bun.resolveSync('@myco/member/session-lineage.js', import.meta.dir);
    const script = `
      import { launchParentSession } from ${JSON.stringify(modulePath)};
      const carriers = [1, 2, 4].map(scale =>
        ${shape === 'value' ? "'k=' + 'a'.repeat(100_000 * scale)" : "'k=v' + ';p'.repeat(50_000 * scale)"} + '\\\\');
      const started = performance.now();
      const parents = carriers.map(baggage => launchParentSession('sess-child', { BAGGAGE: baggage }) ?? null);
      console.log(JSON.stringify({ parents, elapsedMs: performance.now() - started }));
    `;
    const child = spawnSync(process.execPath, ['--no-env-file', '--eval', script], {
      cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    const result = JSON.parse(child.stdout) as { parents: Array<string | null>; elapsedMs: number };
    expect(result.parents).toEqual([null, null, null]);
    expect(result.elapsedMs).toBeLessThan(PARSE_BUDGET_MS);
  });

  it('ignores MYCO_PARENT_SESSION set alone', async () => {
    await start('sess-child', undefined, {}, { MYCO_PARENT_SESSION: 'sess-parent' });
    expect(launchParent('sess-child')).toBeNull();
  });

  it('keeps the first start\'s value through a resumed start', async () => {
    await start('sess-resumed-child', 'gen_ai.conversation.id=sess-first');
    await start('sess-resumed-child', 'gen_ai.conversation.id=sess-second', { source: 'resume' });
    expect(launchParent('sess-resumed-child')).toBe('sess-first');
    await start('sess-unset-then-set', undefined);
    await start('sess-unset-then-set', 'gen_ai.conversation.id=sess-late', { source: 'resume' });
    expect(launchParent('sess-unset-then-set')).toBeNull();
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

  it('captures a plan file a subagent wrote, from the subagent transcript beside the session', async () => {
    const root = resolveWorktreeRoot(process.cwd()) ?? resolveMemberProjectRoot(process.cwd());
    const file = path.join(root, '.claude/plans', `sub-${session}-${process.pid}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-subplan-'));
    const tx = path.join(dir, `${session}.jsonl`);
    fs.writeFileSync(tx, JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'p1', message: { role: 'user', content: 'delegate the plan' } }) + '\n');
    const sibling = path.join(dir, session, 'subagents', 'agent-plan.jsonl');
    fs.mkdirSync(path.dirname(sibling), { recursive: true });
    fs.writeFileSync(sibling, JSON.stringify({ type: 'assistant', uuid: 'sa1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: file, content: '# Delegated' } }] } }) + '\n');
    fs.writeFileSync(file, '# Delegated\n\n- [ ] by a subagent\n');
    await run('session-start', { transcript_path: tx, cwd: root });
    await run('stop', { transcript_path: tx, last_assistant_message: '', cwd: root });
    expect(rig.env.sqlite.query('SELECT title, content FROM plans').get()).toEqual({ title: 'Delegated', content: '# Delegated\n\n- [ ] by a subagent\n' });
    const state = readSessionState(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).dir, session);
    expect(state.siblings[sibling].parsedSize).toBe(fs.statSync(sibling).size);
    // A second Stop reads neither transcript again and ships no second plan.
    const before = captured();
    await run('stop', { transcript_path: tx, last_assistant_message: '', cwd: root });
    expect(captured()).toBe(before);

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
  it('registers, injects and ships the rollout as the delta; the parse writes the prompt, the reply and the call the rollout holds', async () => {
    const tx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-codex-')), `rollout-2026-09-01T10-00-00-${session}.jsonl`);
    // A rollout opens each turn with its `turn_context`, which a transcript pinned to Codex's turn key names prompts by.
    const [header, ...rest] = fs.readFileSync(path.join(FIXTURES, 'codex-parse-basic.jsonl'), 'utf8').split('\n');
    fs.writeFileSync(tx, [header, JSON.stringify({ type: 'turn_context', timestamp: '2026-09-01T10:00:00Z', payload: { turn_id: 'turn-1' } }), ...rest].join('\n'));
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
  expect(await texts('reply')).toEqual(['Checked', 'Failed']);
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
  const told = async (elapsed = 0) => { await parseAll(elapsed); return [await texts('prompt'), await texts('reply')]; };
  const forget = () => fs.rmSync(sessionStatePath(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).dir, session));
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
    expect(await told()).toEqual([['First', 'Read it', 'Second'], ['Done', 'Looking\n\nAnswer']]);
    expect(await told(TRANSCRIPT_IDLE_MS)).toEqual([['First', 'Read it', 'Second'], ['Done', 'Looking\n\nAnswer', 'Reading\n\nThe heading']]);
  });

  it.each(['stop', 'session-end'] as const)('sends nothing a late %s did not see', async (ending) => {
    rewrite(tx, ...P);
    await hook(ending, {}, { helpers: 'record' });
    // The same size as the version that ended, then more: neither is the one the hook read.
    rewrite(tx, user('old'), reply('two'));
    await tool();
    expect(held()).toEqual([Buffer.byteLength(`${JSON.stringify(P[0])}\n`)]);
    rewrite(tx, user('old'), reply('two long'), user('resume'), reply('work'));
    await tool();
    rewrite(tx, user('old'), reply('two long'), user('resume'), reply('working'));
    await hook('stop');
    expect(held()).toEqual([fs.statSync(tx).size]);
    expect(await told()).toEqual([['old', 'resume'], ['two long', 'working']]);
  });

  it('never takes a size for proof of what the Deployment holds', async () => {
    rewrite(tx, ...P);
    await hook('stop');
    // The session's state is lost and the file is another one, twice.
    for (const file of [[user('between'), reply('half')], [user('new'), reply('two'), user('end'), reply('fin')]]) {
      forget();
      rewrite(tx, ...file);
      await hook('stop');
    }
    expect(await told()).toEqual([['between', 'end', 'new', 'old'], ['fin', 'half', 'one', 'two']]);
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

  it('carries on with one transcript when a session grew after its state was lost', async () => {
    rewrite(tx, ...P);
    await hook('stop');
    forget();
    rewrite(tx, ...P, ...Q);
    await hook('stop');
    expect(held()).toEqual([fs.statSync(tx).size]);
    expect(await told()).toEqual([['new', 'old'], ['one', 'two']]);
  });

  it.each([
    ['carries on with one transcript when a session only grew', [...P, ...Q, ...R], [['end', 'new', 'old'], ['fin', 'one', 'two']]],
    ['sends nothing when the file is the one held', [...P, ...Q], [['new', 'old'], ['one', 'two']]],
    ['keeps an edited first line', [user('alt'), P[1]!, ...Q, ...R], [['alt', 'end', 'new', 'new', 'old'], ['fin', 'one', 'one', 'two', 'two']]],
    ['keeps an edited line between the first and the last segment', [P[0]!, reply('alt'), ...Q, ...R], [['end', 'new', 'new', 'old', 'old'], ['alt', 'fin', 'one', 'two', 'two']]],
    ['keeps an edited line of the last segment', [...P, Q[0]!, reply('alt'), ...R], [['end', 'new', 'new', 'old', 'old'], ['alt', 'fin', 'one', 'one', 'two']]],
  ] as const)('after its state was lost, %s', async (_what, next, expected) => {
    rewrite(tx, ...P);
    await hook('stop');
    rewrite(tx, ...P, ...Q);
    await hook('stop');
    forget();
    rewrite(tx, ...next);
    await hook('stop');
    expect(held()).toContain(fs.statSync(tx).size);
    expect(await told()).toEqual(expected.map((texts) => [...texts]));
  });

  it('sends the end of a turn when the end of an older one is recorded after it', async () => {
    rewrite(tx, ...P, ...Q);
    await hook('stop', {}, { helpers: 'record' });
    rewrite(tx, ...P);
    await hook('stop', {}, { helpers: 'record' });
    rewrite(tx, ...P, ...Q);
    await tool();
    expect(held()).toEqual([fs.statSync(tx).size]);
  });

  it('keeps a first line that changed while the server was asked what it holds', async () => {
    rewrite(tx, ...P);
    await hook('stop');
    rewrite(tx, ...P, ...Q);
    await hook('stop');
    forget();
    let replaced = false;
    await hook('stop', {}, { fetch: async (input, init) => {
      const answer = await fetchSpy.fetch(input, init);
      if (!replaced && typeof init?.body === 'string' && init.body.includes('transcript.segment')) {
        replaced = true;
        rewrite(tx, user('alt'), P[1]!, ...Q);
      }
      return answer;
    } });
    await hook('stop');
    expect(held()).toHaveLength(2);
    expect((await told())[0]).toContain('alt');
  });

  it('takes no end of an earlier transcript for the end of the one that follows', async () => {
    rewrite(tx, ...P);
    await hook('stop');
    rewrite(tx, ...Q);
    await hook('stop');
    rewrite(tx, ...P);
    await tool();
    rewrite(tx, user('old'), reply('one long'));
    await hook('stop');
    expect(held()).toHaveLength(3);
    expect((await told())[1]).toEqual(['one', 'one long', 'two']);
  });

  it('notices a shorter file at any hook, and keeps the turns of one write in order', async () => {
    rewrite(tx, user('a much longer opening question'), reply('one'));
    await hook('stop');
    rewrite(tx, ...P, user('next'), reply('two'), user('end'));
    await tool();
    expect(held()).toHaveLength(2);
    rewrite(tx, ...P, user('next'), reply('two'), user('end'), reply('fin'));
    fs.utimesSync(tx, Date.now() / 1000 - 3, Date.now() / 1000 - 3);
    await hook('stop');
    await parseAll();
    const order = (await readFixtureRecords(rig.env.serverEnv, 'proj_1')).filter((row) => row.k === 'prompt')
      .sort((a, b) => Number(a.created_at) - Number(b.created_at)).map((row) => row.text);
    expect(order.slice(-3)).toEqual(['old', 'next', 'end']);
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
    expect(memberKinds()).toEqual(['session.start', 'transcript.segment', 'tool.use', 'tool.failure', 'session.end', 'session.end']);
    assertNoRetired();
  });
  it('a session whose first hook is a tool use ships its transcript in that delivery pass, which names its agent', async () => {
    const tx = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-cursor-')), 'agent-transcripts', session, `${session}.jsonl`);
    fs.mkdirSync(path.dirname(tx), { recursive: true });
    fs.copyFileSync(path.join(FIXTURES, 'cursor-agent-2026.09-redacted.jsonl'), tx);
    await runHook('post-tool-use', { conversation_id: {}, session_id: session, transcript_path: tx, cwd: '/repo', hook_event_name: 'postToolUse', tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' }, tool_output: 'contents' },
      { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'cursor' });
    expect(memberKinds()).toEqual(['tool.use', 'transcript.segment']);
    expect(rig.env.sqlite.query('SELECT agent FROM sessions WHERE session_id = ?').get(session)).toEqual({ agent: 'cursor' });
  });
});

describe('member hooks through the worker: hook-source agents', () => {
  it('post-tool-use with no tool name is dropped: a non-tool step records nothing and dials nothing', async () => {
    const tx = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }]);
    const r = await run('post-tool-use', { hook_event_name: 'PostToolUse', transcript_path: tx, tool_input: { file_path: '/x' }, tool_output: 'body' });
    expect(r.stderr).toContain('post-tool-use dropped (no tool_name)');
    expect(dialled()).toEqual([]);
    expect(rig.rows("events WHERE kind IN ('tool.use','tool.failure')")).toBe(0);
    expect(new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome }).sessionIds()).toEqual([]);
  });

  it('windsurf --phases: the response phase emits only the response, the transcript phase only the transcript work', async () => {
    const tx = transcript([{ type: 'user', message: { role: 'user', content: 'x' } }]);
    const raw = { trajectory_id: session, tool_info: { transcript_path: tx, response: 'resp' } };
    await runHook('stop', raw, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'windsurf', argv: ['--phases', 'response'] });
    expect(rig.rows("events WHERE kind='response'")).toBe(1);
    expect(rig.rows('transcript_segments')).toBe(0);
    await runHook('stop', raw, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'windsurf', argv: ['--phases', 'transcript'] });
    expect(rig.rows("events WHERE kind='response'")).toBe(1);
    expect(rig.rows('transcript_segments')).toBe(1);
  });

  it('records a failed Antigravity completion as a failure', async () => {
    // Input: https://antigravity.google/docs/hooks#posttooluse
    await runHook('post-tool-use', { conversationId: session, cwd: process.cwd(), stepIdx: 5,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } }, error: 'exit status 1' },
      { helpers: 'run', fetch: fetchSpy.fetch, symbiont: 'antigravity' });
    const rows = rig.env.sqlite.query('SELECT kind, payload FROM events').all() as Array<{ kind: string; payload: string }>;
    const failure = rows.find(row => row.kind === 'tool.failure');
    expect(failure).toBeDefined();
    expect(JSON.parse(failure!.payload)).toMatchObject({ toolName: 'run_command', success: false, errorMessage: 'exit status 1' });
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

  it('counts a hook that declares no credential source the same way', async () => {
    const out = await runHook('session-start', { session_id: 'sess-no-credential', hook_event_name: 'SessionStart', cwd: process.cwd() }, { helpers: 'run', fetch: fetchSpy.fetch, credential: null });
    expect(out.stderr).toContain('hook command must declare --credential registry|env');
    expect(await status()).toEqual(['refused hook: 1 hook invocation(s) on this machine declared no credential source (`--credential registry|env`), so captured nothing']);
    expect(refusedHookChecks(mycoHome, Date.now())).toHaveLength(1);
  });

  it('refuses capture and reports the unreadable credential folder in status and doctor', async () => {
    const folder = path.join(mycoHome, 'runner');
    fs.writeFileSync(folder, 'not a directory');
    const result = await runHook('session-start', { session_id: 'sess-folder', cwd: process.cwd() }, { fetch: fetchSpy.fetch });
    expect(result.starts).toEqual([]);
    fs.unlinkSync(folder);
    expect(await status()).toEqual([expect.stringContaining('could not read a credential folder, so captured nothing')]);
    expect(refusedHookChecks(mycoHome, Date.now())).toMatchObject([{ status: 'warn', detail: expect.stringContaining('Restore read access') }]);
  });

  it('stops being reported once a month passes with no new refusal', async () => {
    await runHook('session-start', { session_id: 'sess-old', hook_event_name: 'SessionStart', cwd: process.cwd() }, { helpers: 'run', fetch: fetchSpy.fetch, symbiont: null });
    expect(readRefusedHook('no-harness', mycoHome, Date.now())?.count).toBe(1);
    expect(readRefusedHook('no-harness', mycoHome, Date.now() + REFUSED_HOOK_RETENTION_MS + 1)).toBeNull();
    expect(await status()).toEqual([]);
  });
});

it('captures every plan in a multi-file patch at the live hook without a transcript', async () => {
  const root = resolveMemberProjectRoot(process.cwd());
  const files = ['one', 'two'].map(name => path.join(root, '.opencode/plans', `live-${process.pid}-${name}.md`));
  fs.mkdirSync(path.dirname(files[0]!), { recursive: true });
  for (const [index, file] of files.entries()) fs.writeFileSync(file, `# Live ${index}\n`);
  const patchText = '*** Begin Patch\n' + files.map(file => `*** Add File: ${file}\n+# plan`).join('\n') + '\n*** End Patch';
  await run('post-tool-use', { tool_name: 'apply_patch', tool_input: { patchText }, cwd: root }, undefined, 'opencode');
  const plans = rig.env.sqlite.query('SELECT origin_path FROM plans ORDER BY origin_path').all() as Array<{ origin_path: string }>;
  expect(plans.map(plan => plan.origin_path)).toEqual(files.map(file => path.relative(root, file).split(path.sep).join('/')).sort());

});
