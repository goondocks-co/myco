import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { PROMPT_FILE_OPENING_CHARS } from '@myco/member/prompt-file-policy.js';
import { CAPTURE_SAMPLE, captureLeaks } from '../helpers/secret-corpus.ts';
import { promptKeyHash } from '@goondocks/myco-shared/prompt-identity';
import { sha256Text } from '@myco/member/text.js';
import { PARSERS } from '@myco-server-worker/ingest/parsers/registry.js';
/**
 * The prompt hook names each submission by its agent's declared identity, behind the Deployment's `prompt-identity`
 * feature, and reports where a rendered answer reached the agent.
 * - Claude Code: the hook's `prompt_id` derives the id the transcript's parse derives; a submission without one names
 *   no prompt and is asked about session-scoped (`absent_key`), never under a minted id.
 * - A Deployment that does not name the feature is asked as before: a minted id and no identity marker.
 * - Each answer renders once, keyed on the ask it answered, so a harness that reuses a prompt id still gets each answer.
 * - The hook that renders an answer emits `context.delivered` naming the rows the answer named, in the same append.
 * - Codex: the first prompt of a turn claims the turn opener's id under the session's lock, behind `prompt-scheme`; a
 *   later prompt of the same turn steers it and is session-scoped, and hook tool calls name the opener until then.
 *   A claim held while the repository was joining moves with the session's state when it joins.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import * as childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURES_HEADER, PROTOCOL_HEADER } from '@goondocks/myco-shared/member-protocol';
import { canonicalPromptId, CONTEXT_DELIVERED_KIND } from '@goondocks/myco-shared/prompt-identity';
import { deriveId, mintId } from '@myco/member/envelope.js';
import { appendPending, flushPending } from '@myco/member/pending.js';
import { reconcileSessionState, type SourceSessionState } from '@myco/member/session-reconcile.js';
import { emptySessionState, readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { promptIdFor } from '@myco-server-worker/ingest/parsers/index.js';
import type { FetchLike } from '@myco/member/transport.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { recordingFetch, registerTestMember, runHook } from './helpers/hooks.js';

let mycoHome: string;
let rig: MemberRig;
const savedHome = process.env.MYCO_HOME;
beforeEach(async () => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  rig = await memberRig();
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
});
afterEach(() => { process.env.MYCO_HOME = savedHome; });

type Ask = { promptId?: string; promptScheme?: string; scopeReason?: string; identity?: number; at?: number; text: string };

/**
 * The rig, with the prompt route answered by a Deployment that names `features` and writes the rows it names: every
 * other route reaches the rig's own worker, which delivers the hooks' events.
 */
function serving(features: string, rows: (n: number) => { receiptId?: string; answerId?: string; sessionRecord?: string } = (n) => ({ receiptId: `00000000-0000-4000-8000-00000000000${n}`, answerId: `00000000-0000-4000-8000-0000000000a${n}` })) {
  const asked: Ask[] = [];
  const fetch: FetchLike = async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname !== '/context/prompt') return rig.fetch(req);
    const body = JSON.parse(await req.clone().text()) as Ask;
    asked.push(body);
    return Response.json({ persisted: true, context: `Recalled for: ${body.text}`, skipped: [], ...rows(asked.length) },
      { headers: { [PROTOCOL_HEADER]: '1', [FEATURES_HEADER]: features } });
  };
  return { fetch, asked };
}

const transcript = (id: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-identity-hook-'));
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
  return file;
};
const delivered = (sessionId: string) => (rig.env.sqlite.query(`SELECT payload FROM events WHERE session_id = ? AND kind = ? ORDER BY received_at, rowid`)
  .all(sessionId, CONTEXT_DELIVERED_KIND) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

describe('a Claude Code prompt under prompt-identity', () => {
  const features = 'turn,project-name,prompt-identity';

  it('asks with the id the transcript derives, and reports the answer delivered to the asking prompt under its own id', async () => {
    const sessionId = 'sess-identity';
    const tx = transcript(sessionId);
    const served = serving(features);
    // A session start learns the Deployment's features before the first prompt.
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: served.fetch });
    const k1 = '11111111-1111-4111-8111-111111111111';
    const k2 = '22222222-2222-4222-8222-222222222222';
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'first prompt text', prompt_id: k1 }, { helpers: 'run', fetch: served.fetch });
    const second = await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'second prompt text', prompt_id: k2 }, { helpers: 'run', fetch: served.fetch });
    expect(second.stdout).toContain('Recalled for: second prompt text');
    expect(served.asked.map(({ promptId, identity, scopeReason, at }) => ({ promptId, identity, scopeReason, dated: typeof at === 'number' }))).toEqual([
      { promptId: await promptIdFor(sessionId, 'user_prompt', k1), identity: 1, scopeReason: undefined, dated: true },
      { promptId: await promptIdFor(sessionId, 'user_prompt', k2), identity: 1, scopeReason: undefined, dated: true },
    ]);
    expect(delivered(sessionId)).toEqual([{
      receiptId: '00000000-0000-4000-8000-000000000001', answerId: '00000000-0000-4000-8000-0000000000a1',
      renderedIn: await promptIdFor(sessionId, 'user_prompt', k1), renderedScheme: 'claude-v1',
    }, {
      receiptId: '00000000-0000-4000-8000-000000000002', answerId: '00000000-0000-4000-8000-0000000000a2',
      renderedIn: await promptIdFor(sessionId, 'user_prompt', k2), renderedScheme: 'claude-v1',
    }]);
  });

  it('names its prompt under claude-v1, the scheme its hook derives by, where the Deployment pins schemes and Claude Code declares claude-v2', async () => {
    const sessionId = 'sess-hook-scheme';
    const tx = transcript(sessionId);
    const served = serving('turn,project-name,prompt-identity,prompt-scheme');
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: served.fetch });
    const k1 = '44444444-4444-4444-8444-444444444444';
    const k2 = '55555555-5555-4555-8555-555555555555';
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'first prompt text', prompt_id: k1 }, { helpers: 'run', fetch: served.fetch });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'second prompt text', prompt_id: k2 }, { helpers: 'run', fetch: served.fetch });
    expect(served.asked.map(({ promptId, promptScheme }) => ({ promptId, promptScheme }))).toEqual([
      { promptId: await promptIdFor(sessionId, 'user_prompt', k1), promptScheme: 'claude-v1' },
      { promptId: await promptIdFor(sessionId, 'user_prompt', k2), promptScheme: 'claude-v1' },
    ]);
    expect(delivered(sessionId).map((d) => [d.renderedIn, d.renderedScheme])).toEqual([[await promptIdFor(sessionId, 'user_prompt', k1), 'claude-v1'], [await promptIdFor(sessionId, 'user_prompt', k2), 'claude-v1']]);
  });

  it('names no prompt for a submission without a key, and reports a delivery to it with the reason', async () => {
    const sessionId = 'sess-absent';
    const tx = transcript(sessionId);
    const served = serving(features);
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: served.fetch });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'first prompt text' }, { helpers: 'run', fetch: served.fetch });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'second prompt text' }, { helpers: 'run', fetch: served.fetch });
    expect(served.asked.map(({ promptId, identity, scopeReason }) => ({ promptId, identity, scopeReason }))).toEqual([
      { promptId: undefined, identity: 1, scopeReason: 'absent_key' },
      { promptId: undefined, identity: 1, scopeReason: 'absent_key' },
    ]);
    expect(delivered(sessionId)).toEqual([{
      receiptId: '00000000-0000-4000-8000-000000000001', answerId: '00000000-0000-4000-8000-0000000000a1', renderedScopeReason: 'absent_key',
    }, { receiptId: '00000000-0000-4000-8000-000000000002', answerId: '00000000-0000-4000-8000-0000000000a2', renderedScopeReason: 'absent_key' }]);
  });

  it('renders each answer once by the ask it answered, even when the harness reuses a prompt id', async () => {
    const sessionId = 'sess-reused';
    const tx = transcript(sessionId);
    const served = serving(features);
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: served.fetch });
    const reused = '33333333-3333-4333-8333-333333333333';
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'first', prompt_id: reused }, { helpers: 'run', fetch: served.fetch });
    const second = await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'second', prompt_id: reused }, { helpers: 'run', fetch: served.fetch });
    const third = await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'third', prompt_id: reused }, { helpers: 'run', fetch: served.fetch });
    expect(second.stdout).toContain('Recalled for: second');
    expect(third.stdout).toContain('Recalled for: third');
    expect(delivered(sessionId).map((d) => d.answerId)).toEqual(['00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a3']);
  });

  it('reports the session record an answer carried, by its key, beside the answer', async () => {
    const sessionId = 'sess-nudge';
    const tx = transcript(sessionId);
    const served = serving(features, (n) => ({ answerId: `00000000-0000-4000-8000-0000000000a${n}`, sessionRecord: 'plan-nudge' }));
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: served.fetch });
    const k2 = '22222222-2222-4222-8222-222222222222';
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'let us plan it', prompt_id: '11111111-1111-4111-8111-111111111111' }, { helpers: 'run', fetch: served.fetch });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'go on', prompt_id: k2 }, { helpers: 'run', fetch: served.fetch });
    expect(delivered(sessionId)).toEqual([{
      answerId: '00000000-0000-4000-8000-0000000000a1', sessionRecord: 'plan-nudge', renderedIn: await promptIdFor(sessionId, 'user_prompt', '11111111-1111-4111-8111-111111111111'), renderedScheme: 'claude-v1',
    }, { answerId: '00000000-0000-4000-8000-0000000000a2', sessionRecord: 'plan-nudge', renderedIn: await promptIdFor(sessionId, 'user_prompt', k2), renderedScheme: 'claude-v1' }]);
  });

  it('reports nothing for an answer that names no row', async () => {
    const sessionId = 'sess-unnamed';
    const tx = transcript(sessionId);
    const served = serving(features, () => ({}));
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: served.fetch });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'first', prompt_id: '44444444-4444-4444-8444-444444444444' }, { helpers: 'run', fetch: served.fetch });
    const second = await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'second', prompt_id: '55555555-5555-4555-8555-555555555555' }, { helpers: 'run', fetch: served.fetch });
    expect(second.stdout).toContain('Recalled for: second');
    expect(delivered(sessionId)).toEqual([]);
  });
});

describe('a Claude Code prompt to a Deployment without prompt-identity', () => {
  it('is asked under a minted id with no identity marker, and reports no delivery', async () => {
    const sessionId = 'sess-legacy';
    const tx = transcript(sessionId);
    const served = serving('turn,project-name');
    const legacy: FetchLike = async (input, init) => {
      const res = await served.fetch(input, init);
      const headers = new Headers(res.headers);
      if (headers.has(FEATURES_HEADER)) headers.set(FEATURES_HEADER, 'turn,project-name');
      return new Response(res.body, { status: res.status, headers });
    };
    await runHook('session-start', { session_id: sessionId, transcript_path: tx, hook_event_name: 'SessionStart' }, { helpers: 'run', fetch: legacy });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'first', prompt_id: '66666666-6666-4666-8666-666666666666' }, { helpers: 'run', fetch: legacy });
    await runHook('user-prompt-submit', { session_id: sessionId, transcript_path: tx, prompt: 'second', prompt_id: '77777777-7777-4777-8777-777777777777' }, { helpers: 'run', fetch: legacy });
    expect(served.asked.map((a) => ({ identity: a.identity, v7: /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(a.promptId ?? '') }))).toEqual([{ identity: undefined, v7: true }, { identity: undefined, v7: true }]);
    expect(delivered(sessionId)).toEqual([]);
  });
});

describe('a Codex prompt, whose harness key names a turn', () => {
  const rollout = (sessionId: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-identity-codex-'));
    const file = path.join(dir, `rollout-2026-10-18T16-47-57-${sessionId}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, source: 'cli', cwd: '/repo' } })}\n`);
    return file;
  };
  const opener = (sessionId: string, turnId: string) => canonicalPromptId(deriveId, { scheme: 'codex-turn-v1', sessionId, turnId, submission: { opener: true } });
  const toolPrompts = (sessionId: string) => (rig.env.sqlite.query(`SELECT payload FROM events WHERE session_id = ? AND kind = 'tool.use' ORDER BY received_at, rowid`)
    .all(sessionId) as { payload: string }[]).map((r) => (JSON.parse(r.payload) as { promptId?: string }).promptId ?? null);

  it('matches the masked ask to its uploaded opener by both canonical id and prompt hash', async () => {
    const sessionId = mintId(), tx = rollout(sessionId);
    const served = serving('turn,prompt-identity,prompt-scheme');
    const wire = recordingFetch(served.fetch);
    const hook = { helpers: 'run' as const, fetch: wire.fetch, symbiont: 'codex' };
    const common = { session_id: sessionId, transcript_path: tx, cwd: '/repo' };
    await runHook('session-start', common, hook);
    const prompt = 'review **this**\n' + CAPTURE_SAMPLE;
    await runHook('user-prompt-submit', { ...common, turn_id: 't1', prompt }, hook);
    fs.appendFileSync(tx, [
      { type: 'turn_context', payload: { turn_id: 't1' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    ].map(row => JSON.stringify(row) + '\n').join(''));
    await runHook('stop', common, hook);
    const uploaded = wire.requests.filter(row => row.path.startsWith('/blobs/')).map(row => row.body).join('');
    expect(captureLeaks(uploaded)).toEqual([]);
    let offset = 0;
    const lines = uploaded.trimEnd().split('\n').map(raw => {
      const line = { offset, value: JSON.parse(raw) };
      offset += Buffer.byteLength(raw + '\n');
      return line;
    });
    const events = await PARSERS.codex.parse({ lines, sessionId, transcriptId: sessionId, now: Date.now(), scheme: 'codex-turn-v1', recordScheme: 'source-record-v1' });
    const ask = served.asked[0]!;
    expect(events.find(event => event.kind === 'prompt')?.payload).toMatchObject({
      promptId: ask.promptId, promptKeyHash: promptKeyHash(sha256Text, ask.text), text: ask.text,
    });
  });

  it('claims the opener for the first prompt of a turn and scopes a steering prompt; its tool hook ships no call, since the rollout holds them', async () => {
    const sessionId = '01a150c5-6b8f-7f61-acf3-4c7ea2c29481';
    const tx = rollout(sessionId);
    const served = serving('turn,project-name,prompt-identity,prompt-scheme');
    const hook = { helpers: 'run' as const, fetch: served.fetch, symbiont: 'codex' };
    const common = { session_id: sessionId, transcript_path: tx, cwd: '/repo' };
    const tool = (turnId: string, id: string) => runHook('post-tool-use', { ...common, hook_event_name: 'PostToolUse', turn_id: turnId, tool_name: 'web_search', tool_use_id: id, tool_input: { q: id }, tool_response: 'ok' }, hook);
    await runHook('session-start', { ...common, hook_event_name: 'SessionStart' }, hook);
    await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: 'open the turn' }, hook);
    await tool('t1', 'call_1');
    const steering = await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: 'steer it' }, hook);
    await tool('t1', 'call_2');
    await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 't2', prompt: 'next turn' }, hook);
    expect(steering.stdout).toContain('Recalled for: steer it');
    expect(served.asked.map(({ promptId, promptScheme, scopeReason }) => ({ promptId, promptScheme, scopeReason }))).toEqual([
      { promptId: opener(sessionId, 't1'), promptScheme: 'codex-turn-v1', scopeReason: undefined },
      { promptId: undefined, promptScheme: undefined, scopeReason: 'steering' },
      { promptId: opener(sessionId, 't2'), promptScheme: 'codex-turn-v1', scopeReason: undefined },
    ]);
    expect(delivered(sessionId)).toEqual([
      { receiptId: '00000000-0000-4000-8000-000000000001', answerId: '00000000-0000-4000-8000-0000000000a1', renderedIn: opener(sessionId, 't1'), renderedScheme: 'codex-turn-v1' },
      { receiptId: '00000000-0000-4000-8000-000000000002', answerId: '00000000-0000-4000-8000-0000000000a2', renderedScopeReason: 'steering' },
      { receiptId: '00000000-0000-4000-8000-000000000003', answerId: '00000000-0000-4000-8000-0000000000a3', renderedIn: opener(sessionId, 't2'), renderedScheme: 'codex-turn-v1' },
    ]);
    expect(toolPrompts(sessionId)).toEqual([]);
  });

  it('keeps a turn claimed in a joining repository\'s held capture once the repository joins: the same turn\'s next prompt steers it', async () => {
    const sessionId = '01a150c5-6b8f-7f61-acf3-4c7ea2c29483';
    const tx = rollout(sessionId);
    const served = serving('turn,project-name,prompt-identity,prompt-scheme');
    const hook = { helpers: 'run' as const, fetch: served.fetch, symbiont: 'codex' };
    const common = { session_id: sessionId, transcript_path: tx, cwd: '/repo' };
    await runHook('session-start', { ...common, hook_event_name: 'SessionStart' }, hook);
    // The turn's opener ran while the repository was still joining: its claim sits in the held capture's state.
    const held = { root: '/checkout/joining', rootKey: 'b'.repeat(32), serverUrl: 'https://member-test.invalid' };
    expect(appendPending(held, sessionId, [], (state) => { state.turn = { id: 't1', promptId: opener(sessionId, 't1') }; }, { login: {}, mycoHome, now: Date.now() })).toBe('pending');
    const project = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    flushPending(held.rootKey, project, { mycoHome, now: Date.now() });
    expect(readSessionState(project.dir, sessionId).turn).toEqual({ id: 't1', promptId: opener(sessionId, 't1') });
    await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: 'steer it' }, hook);
    expect(served.asked.map(({ promptId, scopeReason }) => ({ promptId, scopeReason }))).toEqual([{ promptId: undefined, scopeReason: 'steering' }]);
  });

  it('keeps a held turn claim beside a joined spool\'s own legacy prompt id: the same turn\'s next prompt steers it', async () => {
    const sessionId = '01a150c5-6b8f-7f61-acf3-4c7ea2c29484';
    const tx = rollout(sessionId);
    const served = serving('turn,project-name,prompt-identity,prompt-scheme');
    const hook = { helpers: 'run' as const, fetch: served.fetch, symbiont: 'codex' };
    const common = { session_id: sessionId, transcript_path: tx, cwd: '/repo' };
    await runHook('session-start', { ...common, hook_event_name: 'SessionStart' }, hook);
    const project = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
    updateSessionState(project.dir, sessionId, (state) => { state.promptId = 'legacy-prompt'; delete state.turn; });
    const held = { root: '/checkout/joining', rootKey: 'c'.repeat(32), serverUrl: 'https://member-test.invalid' };
    expect(appendPending(held, sessionId, [], (state) => { state.turn = { id: 't1', promptId: opener(sessionId, 't1') }; }, { login: {}, mycoHome, now: Date.now() })).toBe('pending');
    flushPending(held.rootKey, project, { mycoHome, now: Date.now() });
    expect(readSessionState(project.dir, sessionId)).toMatchObject({ promptId: 'legacy-prompt', turn: { id: 't1', promptId: opener(sessionId, 't1') } });
    await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: 'steer it' }, hook);
    expect(served.asked.map(({ promptId, scopeReason }) => ({ promptId, scopeReason }))).toEqual([{ promptId: undefined, scopeReason: 'steering' }]);
  });

  it('never gives a steered turn back its opener when held and project states of one session merge', () => {
    const steered = { id: 't1' };
    const claimed = { id: 't1', promptId: 'opener' };
    for (const [target, held, merged] of [
      [claimed, steered, steered], [steered, claimed, steered], [undefined, steered, steered], [undefined, claimed, claimed],
      [claimed, undefined, claimed], [{ id: 't2', promptId: 'next' }, steered, { id: 't2', promptId: 'next' }],
    ] as const) {
      const into = emptySessionState();
      const from = emptySessionState();
      if (target !== undefined) into.turn = { ...target };
      if (held !== undefined) from.turn = { ...held };
      const { state } = reconcileSessionState(into, from as SourceSessionState);
      expect({ target, held, turn: state.turn }).toEqual({ target, held, turn: merged });
    }
  });

  it('names no prompt for a Deployment that does not pin schemes', async () => {
    const sessionId = '01a150c5-6b8f-7f61-acf3-4c7ea2c29482';
    const tx = rollout(sessionId);
    const features = 'turn,project-name,prompt-identity';
    const served = serving(features);
    const older: FetchLike = async (input, init) => {
      const res = await served.fetch(input, init);
      const headers = new Headers(res.headers);
      if (headers.has(FEATURES_HEADER)) headers.set(FEATURES_HEADER, features);
      return new Response(res.body, { status: res.status, headers });
    };
    const hook = { helpers: 'run' as const, fetch: older, symbiont: 'codex' };
    const common = { session_id: sessionId, transcript_path: tx, cwd: '/repo' };
    await runHook('session-start', { ...common, hook_event_name: 'SessionStart' }, hook);
    await runHook('user-prompt-submit', { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 't1', prompt: 'open the turn' }, hook);
    expect(served.asked.map(({ promptId, scopeReason }) => ({ promptId, scopeReason }))).toEqual([{ promptId: undefined, scopeReason: 'transcript_only' }]);
  });
});

it('Copilot delivery names the parsed prompt through native tool and originating-message keys', async () => {
  const sessionId = 'copilot-render-source';
  const tx = transcript(sessionId);
  const records = [
    { type: 'user.message', id: 'event-one', data: { messageId: 'submission-one', content: 'inspect orchard' } },
    { type: 'user.message', id: 'event-two', data: { messageId: 'submission-two', content: 'inspect orchard' } },
    { type: 'assistant.message', id: 'assistant-one', data: { originatingMessageId: 'submission-one', content: '', toolRequests: [{ toolCallId: 'orchard-call', name: 'view', arguments: { path: 'orchard.txt' } }] } },
    { type: 'tool.execution_start', data: { toolCallId: 'orchard-call', toolName: 'view', arguments: { path: 'orchard.txt' } } },
  ];
  fs.writeFileSync(tx, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const served = serving('turn,prompt-identity,prompt-scheme');
  const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) => runHook(name,
    { session_id: sessionId, transcript_path: tx, ...raw }, { helpers: 'run', fetch: served.fetch, symbiont: 'copilot' });
  await hook('session-start', {});
  await hook('user-prompt-submit', { prompt: 'inspect orchard' });
  const rendered = await hook('post-tool-use', { toolCallId: 'orchard-call', tool_name: 'view', tool_input: { path: 'orchard.txt' } });
  expect(rendered.stdout).toContain('Recalled for: inspect orchard');
  expect((await hook('post-tool-use', { toolCallId: 'orchard-call', tool_name: 'view', tool_input: {} })).stdout).not.toContain('Recalled for: inspect orchard');
  let offset = 0;
  const lines = records.map(value => { const line = { value, offset }; offset += Buffer.byteLength(JSON.stringify(value) + '\n'); return line; });
  const parsed = await PARSERS.copilot.parse({ lines, sessionId, transcriptId: 'copilot-source', now: Date.now(), recordScheme: 'source-record-v1', scheme: 'member-transcript-v1' });
  const promptId = parsed.find(event => event.kind === 'prompt')!.payload.promptId;
  expect(delivered(sessionId)).toEqual([expect.objectContaining({ renderedIn: promptId, renderedScheme: 'member-transcript-v1' })]);
  expect(delivered(sessionId)[0]?.renderedToolCallKey).toBeUndefined();
  expect(parsed.find(event => event.kind === 'tool.failure')!.payload.promptId).toBe(promptId);
});

it.each([['an ambiguous native prompt lookup still delivers unscoped memory', ['one', 'two']], ['a prompt megabytes behind its tool call still scopes the memory', ['one']]] as const)('%s', async (_title, origins) => {
  const far = origins.length === 1, sessionId = 'copilot-lookup-' + (far ? 'far' : 'ambiguous');
  const tx = transcript(sessionId);
  fs.writeFileSync(tx, [
    { type: 'user.message', data: { messageId: 'one', content: 'inspect orchard' } },
    ...origins.map(originatingMessageId => ({ type: 'assistant.message', data: {
      originatingMessageId, toolRequests: [{ toolCallId: 'ambiguous' }],
    } })),
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  if (far) fs.appendFileSync(tx, JSON.stringify({ type: 'padding', text: 'x'.repeat(3 * 1024 * 1024) }) + '\n');
  const served = serving('turn,prompt-identity,prompt-scheme');
  const opts = { helpers: 'run' as const, fetch: served.fetch, symbiont: 'copilot' };
  await runHook('session-start', { session_id: sessionId, transcript_path: tx }, opts);
  await runHook('user-prompt-submit', { session_id: sessionId, prompt: 'inspect orchard' }, opts);
  const result = await runHook('post-tool-use', { session_id: sessionId, transcript_path: tx, toolCallId: 'ambiguous', tool_name: 'view' }, opts);
  expect(result.stdout).toContain('Recalled for: inspect orchard');
  if (!far) expect(result.stderr).toContain('prompt link unavailable');
  expect(delivered(sessionId)).toEqual([expect.objectContaining(far ? { renderedScheme: 'member-transcript-v1' } : { renderedScopeReason: 'transcript_only' })]);
});

it('a tool hook retains the native request key when transcript lines have not arrived', async () => {
  const sessionId = 'copilot-delayed-transcript';
  const tx = transcript(sessionId);
  fs.writeFileSync(tx, '');
  const served = serving('turn,prompt-identity,prompt-scheme');
  const hook = (name: Parameters<typeof runHook>[0], raw: Record<string, unknown>) => runHook(name,
    { session_id: sessionId, transcript_path: tx, ...raw }, { helpers: 'run', fetch: served.fetch, symbiont: 'copilot' });
  await hook('session-start', {});
  await hook('user-prompt-submit', { prompt: 'inspect orchard' });
  const rendered = await hook('post-tool-use', { tool_use_id: 'late-orchard-call', tool_name: 'view' });
  expect(rendered.stdout).toContain('Recalled for: inspect orchard');
  expect(delivered(sessionId)).toEqual([expect.objectContaining({ renderedScopeReason: 'transcript_only', renderedToolCallKey: 'late-orchard-call' })]);
  await hook('post-tool-use', { tool_use_id: 'late-orchard-call', tool_name: 'view' });
  expect(delivered(sessionId)).toHaveLength(1);
});

it('keeps the masked prompt identity across capture and selection and adds a masked file opening only to the ask', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-selection-'));
  const opening = 'Repair capture ownership '.padEnd(PROMPT_FILE_OPENING_CHARS - 10);
  fs.writeFileSync(path.join(root, 'task.txt'), opening + MYCO_TOKENS.member.digestInput(rig.token));
  fs.writeFileSync(path.join(root, 'other.txt'), 'Private note ' + rig.token);
  const sessionId = 'sess-selection';
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', root });
  const served = serving('turn,prompt-identity');
  const spool = new MemberSpool({ serverUrl: 'https://member-test.invalid', projectId: 'proj_1' }, { mycoHome });
  let queued = '';
  const fetch: FetchLike = (input, init) => {
    if (String(input).endsWith('/context/prompt')) queued = Object.values(readSessionState(spool.dir, sessionId).promptRecall!.asks)[0]!.request.text;
    return served.fetch(input, init);
  };
  const opts = { helpers: 'run' as const, fetch };
  // The real reader, without its time limit: from source it can start slower than the limit allows (#2729).
  const start = childProcess.spawnSync as (...call: never[]) => unknown;
  using _reader = spyOn(childProcess, 'spawnSync').mockImplementation(((file: never, args: never, options?: { input?: unknown }) => start(file, args, (typeof options?.input !== 'string' ? options
    : { ...options, timeout: 30_000, input: options.input.replace(/"deadline":\d+/, `"deadline":${Date.now() + 30_000}`) }) as never)) as never);
  const prompt = 'Investigate capture delays. Read @other.txt and @task.txt.\n' + CAPTURE_SAMPLE;
  const common = { session_id: sessionId, cwd: root, transcript_path: transcript(sessionId) };
  fs.writeFileSync(common.transcript_path, JSON.stringify({ type: 'user', promptId: '11111111-1111-4111-8111-111111111111', uuid: '11111111-1111-4111-8111-111111111111', message: { role: 'user', content: prompt } }) + '\n');
  await runHook('session-start', common, opts);
  await runHook('user-prompt-submit', { ...common, prompt, prompt_id: '11111111-1111-4111-8111-111111111111' }, opts);
  await runHook('stop', common, opts);
  const selected = served.asked[0]!.text;
  expect(captureLeaks(queued + selected)).toEqual([]);
  expect(selected).toBe(queued + '\n\n[File opening]\n' + opening + '**********');
  const { publishFixture, readFixtureRecords } = await import('../myco-server/helpers/fixtures.js');
  await publishFixture(rig.env);
  expect((await readFixtureRecords(rig.env.serverEnv, 'proj_1', sessionId)).find(record => record.k === 'prompt')!.text).toBe(queued);
  fs.rmSync(root, { recursive: true, force: true });
});
