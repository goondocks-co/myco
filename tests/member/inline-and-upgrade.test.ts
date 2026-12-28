/**
 * Delivery when no helper can outlive the hook, and journals across builds (#1561 PR 3b).
 *
 * - G4g, sandbox: a credential from the environment never starts a helper. Its prompt hook asks for recall; its
 *   turn's end (`--ship inline`) delivers everything in the hook.
 * - The same for any hook told to ship inline, and for a helper started inside the caller's Job Object (`contained`):
 *   the turn's end delivers in-process, and nothing waits on a helper that ends with the hook.
 * - G4h, upgrade directions: a journal this build writes holds only events an older build can read (its protocol
 *   stamp on every line), and a journal an older build wrote delivers whole here.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MEMBER_PROTOCOL } from '@myco/member/constants.js';
import { ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_SERVER_URL } from '@myco/member/credential.js';
import { ENV_JOIN_CODE } from '@myco/member/constants.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { ServerClient } from './helpers/env-client.js';
import type { DetachedSpawn } from '@myco/runtime/spawn-detached.js';
import { runHelper } from '@myco/member/helper.js';
import { helperPass } from '@myco/member/helper-pass.js';
import { TAIL_IDLE_MS } from '@myco/member/backlog.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { recordingFetch, registerTestMember, runHook, runHookWithHookRows } from './helpers/hooks.js';

import { documentTurnDetail } from '@myco-server-worker/content/session-turns.js';
import { publishFixture, readFixtureRecords } from '../myco-server/helpers/fixtures.js';

let mycoHome: string;
let rig: MemberRig;
const savedHome = process.env.MYCO_HOME;
const savedEnv = { ...process.env };
beforeEach(async () => {
  mycoHome = tempMycoHome();
  scratch.push(mycoHome);
  process.env.MYCO_HOME = mycoHome;
  rig = await memberRig();
});
/** Directories a test made, removed after it. */
const scratch: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const key of [ENV_SERVER_URL, ENV_MEMBER_TOKEN, ENV_PROJECT, ENV_JOIN_CODE]) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
  process.env.MYCO_HOME = savedHome;
});

const transcript = (id: string, prompts = ['hi']): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-inline-tx-'));
  scratch.push(dir);
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, prompts.flatMap((prompt, i) => [
    { type: 'user.message', id: `user-${i}`, data: { messageId: `message-${i}`, content: prompt } },
    { type: 'assistant.message', id: `request-${i}`, data: { originatingMessageId: `message-${i}`, content: '',
      toolRequests: [{ toolCallId: `call-${i}`, name: 'view', arguments: { path: 'orchard.txt' } }] } },
    { type: 'tool.execution_start', data: { toolCallId: `call-${i}`, toolName: 'view', arguments: { path: 'orchard.txt' } } },
    { type: 'tool.execution_complete', data: { toolCallId: `call-${i}`, success: true, result: { content: 'Pear trees' } } },
    { type: 'assistant.message', id: `reply-${i}`, data: { originatingMessageId: `message-${i}`, content: 'The orchard has pears.' } },
    { type: 'assistant.turn_end' },
  ]).map(row => JSON.stringify({ ...row, timestamp: '2026-06-01T12:00:00Z' })).join('\n') + '\n');
  return file;
};
/** A start that must never happen. */
const noStart: DetachedSpawn = () => { throw new Error('no helper may be started here'); };
const spool = () => new MemberSpool({ projectId: 'proj_1', serverUrl: process.env[ENV_SERVER_URL] ?? 'https://member-test.invalid' }, { mycoHome });
async function expectCaptured(sessionId: string, prompts = ['hi']): Promise<void> {
  await publishFixture(rig.env);
  const rows = await readFixtureRecords(rig.env.serverEnv, 'proj_1', sessionId);
  const turns = rows.filter(row => row.k === 'prompt');
  expect(turns.map(row => row.text)).toEqual(prompts);
  expect(rows.filter(row => row.k === 'reply').map(row => row.text)).toEqual(prompts.map(() => 'The orchard has pears.'));
  expect(rows.filter(row => row.k === 'tool').map(row => row.prompt_id)).toEqual(turns.map(row => row.id));
  for (const turn of turns) {
    const page = await documentTurnDetail(rig.env.serverEnv, { projectId: 'proj_1' }, sessionId, turn.id);
    expect(page?.responses.map(row => row.text)).toEqual(['The orchard has pears.']);
    expect(page?.tools.total).toBe(1);
  }
}

describe('a transcript whose harness disappears', () => {
  it('ships a turn while it runs, lands its end after those bytes, and never uploads them again', async () => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
    const sessionId = 'sess-normal-delivery', tx = transcript(sessionId);
    const spy = recordingFetch(rig.fetch), opts = { fetch: spy.fetch, symbiont: 'copilot' };
    const input = { session_id: sessionId, transcript_path: tx };
    const route = { projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, pass = (now: () => number) => runHelper({ ...route, mycoHome, now, lingerMs: 0, noSuccessor: true, pass: helperPass(route, mycoHome, { fetch: spy.fetch, now }) });
    await runHook('session-start', { ...input, cwd: process.cwd() }, opts);
    await runHook('user-prompt-submit', { ...input, prompt: 'hi' }, opts);
    await pass(Date.now);
    const uploaded = spy.requests.filter(request => request.path.startsWith('/blobs/'));
    expect(uploaded).toHaveLength(1);
    await runHook('stop', input, { ...opts, argv: ['--ship', 'inline'], helperSpawn: noStart });
    await pass(() => Date.now() + TAIL_IDLE_MS + 1);
    expect(spy.requests.filter(request => request.path.startsWith('/blobs/'))).toEqual(uploaded);
    await expectCaptured(sessionId);
  });
});

describe('a sandbox (G4g)', () => {
  it('captures from the environment\'s credential alongside prompt recall, and delivers everything at the turn\'s end, in the hook', async () => {
    process.env[ENV_SERVER_URL] = 'https://sandbox.test';
    process.env[ENV_MEMBER_TOKEN] = rig.token;
    process.env[ENV_PROJECT] = 'proj_1';
    const spy = recordingFetch(rig.fetch);
    const tx = transcript('sess-sandbox', ['in the sandbox', 'another request']);
    const start = await runHook('session-start', { session_id: 'sess-sandbox', transcript_path: tx, cwd: process.cwd() }, { fetch: spy.fetch, credential: 'env', symbiont: 'copilot', helperSpawn: noStart });
    const prompt = await runHook('user-prompt-submit', { session_id: 'sess-sandbox', prompt: 'in the sandbox', transcript_path: tx }, { fetch: spy.fetch, credential: 'env', symbiont: 'copilot', helperSpawn: noStart });
    expect(prompt.stdout).toBe('');
    expect(spy.requests.some(request => request.path === '/context/prompt')).toBe(true);
    expect(Object.values(readSessionState(spool().dir, 'sess-sandbox').promptRecall?.asks ?? {}).every(ask => ask.request.text === '')).toBe(true);
    await runHook('user-prompt-submit', { session_id: 'sess-sandbox', prompt: 'another request', transcript_path: tx }, { fetch: spy.fetch, credential: 'env', symbiont: 'copilot', helperSpawn: noStart });
    expect(Object.values(readSessionState(spool().dir, 'sess-sandbox').promptRecall?.asks ?? {}).every(ask => ask.request.text === '')).toBe(true);
    // No start was tried: a tried start is logged as one the caller ships inline.
    for (const hook of [start, prompt]) expect(hook.stderr).not.toContain('could not start a helper');
    expect(fs.existsSync(path.join(mycoHome, 'logs', 'helper.log'))).toBe(false);
    expect(spool().depth('sess-sandbox')).toBeGreaterThan(0);

    await runHook('stop', { session_id: 'sess-sandbox', last_assistant_message: 'done', transcript_path: tx }, { fetch: spy.fetch, credential: 'env', symbiont: 'copilot', argv: ['--ship', 'inline'], helperSpawn: noStart });
    await expectCaptured('sess-sandbox', ['in the sandbox', 'another request']);
    expect(spool().depth('sess-sandbox')).toBe(0);
  });
});

describe('a turn\'s end that ships inline', () => {
  beforeEach(() => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
  });

  it('delivers in the hook when the helper it started is held in the caller\'s Job Object, or could not be started', async () => {
    for (const [sessionId, start] of [
      ['sess-contained', () => ({ started: true, pid: process.pid, contained: true })],
      ['sess-failed', () => ({ started: false })],
    ] as Array<[string, DetachedSpawn]>) {
      const tx = transcript(sessionId);
      // The helper this start stands for never runs: it ends with the hook, or never began.
      await runHook('stop', { session_id: sessionId, last_assistant_message: `done ${sessionId}`, transcript_path: tx }, { fetch: rig.fetch, symbiont: 'copilot', helperSpawn: start });
      expect({ sessionId, depth: spool().depth(sessionId) }).toEqual({ sessionId, depth: 0 });
      await expectCaptured(sessionId);
    }
  });

  it('waits only for what the turn\'s end appended: a transcript of the session waiting out a refusal holds it no longer', async () => {
    const tx = transcript('sess-own');
    await runHookWithHookRows('user-prompt-submit', { session_id: 'sess-own', prompt: 'own', transcript_path: tx }, { fetch: rig.fetch, symbiont: 'windsurf', helperSpawn: () => ({ started: true, pid: process.pid, contained: true }) });
    // The session's transcripts wait out a refusal for ten minutes: the session as a whole is not delivered before then.
    updateSessionState(spool().dir, 'sess-own', (state) => { state.transcriptRetry = { at: Date.now() + 600_000, backoffMs: 600_000 }; });
    // A helper the harness's job holds takes the lock and keeps it for eight seconds, delivering as it goes.
    let passStarted = false;
    const deliver = helperPass({ projectId: 'proj_1', serverUrl: process.env[ENV_SERVER_URL] ?? 'https://member-test.invalid' }, mycoHome, { fetch: rig.fetch });
    const holder = runHelper({
      projectId: 'proj_1', serverUrl: process.env[ENV_SERVER_URL] ?? 'https://member-test.invalid', mycoHome, contained: true, noSuccessor: true, lingerMs: 8_000, deadlineMs: 8_000,
      pass: async (deadline, o) => { passStarted = true; await Bun.sleep(300); return deliver(deadline, o); },
    });
    while (!passStarted) await Bun.sleep(5);
    const started = Date.now();
    await runHookWithHookRows('stop', { session_id: 'sess-own', last_assistant_message: 'own reply', transcript_path: tx }, { fetch: rig.fetch, symbiont: 'windsurf', helperSpawn: noStart });
    // Back once its own records are delivered, not when the helper lets go or the session's transcript ships.
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(rig.rows("events WHERE kind='response'")).toBe(1);
    expect(fs.statSync(tx).size).toBeGreaterThan(readSessionState(spool().dir, 'sess-own').transcript?.nextOffset ?? 0);
    await holder;
  }, 20_000);
});

describe('a journal across builds (G4h)', () => {
  beforeEach(() => {
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
  });

  it('delivers whole a journal an older build wrote: no journal stamp, the same protocol', async () => {
    const s = spool();
    const ctx = { agent: 'copilot', sessionId: 'sess-old', stage: s.stagerFor('sess-old'), version: '1.9.0' };
    const lines = ['one', 'two'].map((text) => {
      const { envelope } = promptEvent(ctx, { promptId: mintId(), text });
      return JSON.stringify({ ...envelope, _memberProtocol: MEMBER_PROTOCOL, timestamp: new Date().toISOString() });
    });
    fs.mkdirSync(s.dir, { recursive: true });
    fs.writeFileSync(path.join(s.dir, 'sess-old.jsonl'), `${lines.join('\n')}\n`, { mode: 0o600 });
    const drained = await s.drainSession('sess-old', new ServerClient({ serverUrl: process.env[ENV_SERVER_URL] ?? 'https://member-test.invalid', token: rig.token, projectId: 'proj_1' }, rig.fetch), unboundedBudget());
    expect(drained).toMatchObject({ acked: 2, endedBy: 'drained' });
    expect(fs.existsSync(path.join(s.dir, 'sess-old.jsonl'))).toBe(false);
  });
});
