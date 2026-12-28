import { helperPass } from '@myco/member/helper-pass.js';
import { PROMPT_CONTEXT_INLINE_CAP_MS, PROMPT_CONTEXT_TOOL_CAP_MS } from '@myco/member/prompt-context.js';
/**
 * Prompt recall belongs to its submission; session blocks remain cached for later session hooks.
 * - A session start renders the Project's start block once per session; a block the Project withdraws stops being
 *   served.
 * - A delegated agent renders the subagent block once per delegation.
 * - The features the Deployment advertises are read from every answer: a hook emits `turn` events while they are
 *   named, and stops the moment an answer no longer names them; the session's transcripts keep shipping.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURES_HEADER, PROTOCOL_HEADER } from '@goondocks/myco-shared/member-protocol';
import { cacheDeploymentFeatures } from '@myco/member/context-cache.js';
import { projectLine } from '@goondocks/myco-shared/recall';
import { readDeploymentMembership, writeDeploymentMembership } from '@myco/member/registry.js';
import { prefetchContext } from '@myco/member/prefetch.js';
import { ENV_JOIN_CODE } from '@myco/member/constants.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { readSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { ServerClient } from './helpers/env-client.js';
import { deadlineBudget } from '@myco/member/budget.js';
import { ServerClient as SignedInClient, type FetchLike } from '@myco/member/transport.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';
import { recordingFetch, registerTestMember, runHook } from './helpers/hooks.js';

let mycoHome: string;
let rig: MemberRig;
const savedHome = process.env.MYCO_HOME;
beforeEach(async () => {
  mycoHome = tempMycoHome();
  scratch.push(mycoHome);
  process.env.MYCO_HOME = mycoHome;
  rig = await memberRig();
  registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt });
});
/** Directories a test made, removed after it. */
const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  process.env.MYCO_HOME = savedHome;
});

const transcript = (id: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-render-tx-'));
  scratch.push(dir);
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } })}\n`);
  return file;
};
const spool = () => new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, { mycoHome });
/** The context a hook answered, whether its harness takes JSON or plain text. */
const contextOf = (stdout: string): string => {
  try {
    const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string }; additionalContext?: string; additional_context?: string };
    return parsed.hookSpecificOutput?.additionalContext ?? parsed.additionalContext ?? parsed.additional_context ?? stdout;
  } catch {
    return stdout.trim();
  }
};

/** The rig, with the prompt route answered by `serve`: what the Deployment would compose for a prompt. */
function servingPrompts(serve: (body: { promptId: string; text: string }) => string): { fetch: FetchLike; asked: Array<{ promptId: string; text: string; rendered?: string[] }> } {
  const asked: Array<{ promptId: string; text: string; rendered?: string[] }> = [];
  const fetch: FetchLike = async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === '/context/prompt') {
      const body = JSON.parse(await req.clone().text()) as { promptId: string; text: string };
      asked.push(body);
      return Response.json({ persisted: true, context: serve(body), receiptId: crypto.randomUUID(), skipped: [] }, { headers: { [PROTOCOL_HEADER]: '1', [FEATURES_HEADER]: 'turn,prompt-identity,prompt-scheme' } });
    }
    return rig.fetch(req);
  };
  return { fetch, asked };
}

describe('a prompt', () => {
  it('renders the answer selected for this submission, including a single-prompt session', async () => {
    const served = servingPrompts(body => `Recalled for: ${body.text}`);
    const tx = transcript('sess-p');
    cacheDeploymentFeatures('https://member-test.invalid', ['prompt-identity', 'prompt-scheme'], mycoHome);
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/events' && (await request.clone().json() as { kind: string }).kind === 'context.delivered') {
        return Response.json({ persisted: false, code: 'refused' }, { headers: { [PROTOCOL_HEADER]: '1', [FEATURES_HEADER]: 'prompt-identity,prompt-scheme,turn' } });
      }
      return served.fetch(request);
    };
    for (const prompt of ['how do we rotate tokens?', 'and the window?']) {
      const ran = await runHook('user-prompt-submit', { session_id: 'sess-p', prompt, transcript_path: tx }, { helpers: 'run', fetch, symbiont: 'pi' });
      expect(contextOf(ran.stdout)).toBe(`Session:: \`sess-p\`\n\nRecalled for: ${prompt}`);
      expect(served.asked.at(-1)?.promptId).toBe(readSessionState(spool().dir, 'sess-p').promptId!);
      expect(ran.stderr).toContain('wait_ms=');
    }
    expect(served.asked[1]?.rendered).toHaveLength(1);
    expect(Object.values(readSessionState(spool().dir, 'sess-p').promptRecall!.asks).every(held => held.request.text === '')).toBe(true);
    await spool().drainSession('sess-p', new ServerClient({ serverUrl: 'https://member-test.invalid', token: rig.token, projectId: 'proj_1' }, async () => Response.json({ persisted: true })), deadlineBudget(Date.now() + 10_000));
    await runHook('user-prompt-submit', { session_id: 'sess-p', prompt: 'after acknowledgment', transcript_path: tx }, { helpers: 'run', fetch, symbiont: 'pi' });
    expect(served.asked.at(-1)?.rendered).toEqual([]);
    expect(readSessionState(spool().dir, 'sess-p').contextAsks).toBeUndefined();
    const refused = new ServerClient({ serverUrl: 'https://member-test.invalid', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      const record = await new Request(input, init).json() as { kind: string };
      return Response.json(record.kind === 'context.delivered' ? { persisted: false, code: 'session_tombstoned' } : { persisted: true });
    });
    await spool().drainSession('sess-p', refused, deadlineBudget(Date.now() + 10_000));
    expect(readSessionState(spool().dir, 'sess-p').promptRecall?.asks).toEqual({});
    cacheDeploymentFeatures('https://member-test.invalid', [], mycoHome);
    const legacy = await runHook('user-prompt-submit', { session_id: 'sess-legacy', prompt: 'older Deployment', transcript_path: transcript('sess-legacy') }, { helpers: 'run', fetch: served.fetch, symbiont: 'pi' });
    expect(contextOf(legacy.stdout)).toContain('Recalled for: older Deployment');
    expect(readSessionState(spool().dir, 'sess-legacy').promptRecall?.asks).toEqual({});
  });

  async function latePrompt(agent: string, sessionId: string, capMs: number, discardReply: Record<string, unknown> = { persisted: true }) {
    cacheDeploymentFeatures('https://member-test.invalid', ['prompt-identity', 'prompt-scheme'], mycoHome);
    let resolve: ((answer: Response) => void) | undefined;
    let background: Promise<unknown> | undefined;
    let asking: { promptId?: string; text: string } | undefined;
    const discarded: string[] = [];
    const receiptId = crypto.randomUUID();
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/context/discard') {
        discarded.push((await request.json() as { receiptId: string }).receiptId);
        return Response.json(discardReply);
      }
      asking = await request.json() as { promptId?: string; text: string };
      return new Promise<Response>(done => { resolve = done; });
    };
    const spawn = () => {
      background ??= prefetchContext({ spool: spool(), client: new SignedInClient({ serverUrl: 'https://member-test.invalid', token: rig.token, projectId: 'proj_1' }, fetch),
        serverUrl: 'https://member-test.invalid', mycoHome, budget: deadlineBudget(Date.now() + 10_000), now: Date.now });
      return { started: true, pid: process.pid };
    };
    const tx = transcript(sessionId);
    const started = Date.now();
    const first = await runHook('user-prompt-submit', { session_id: sessionId, conversationId: sessionId, trajectory_id: sessionId, tool_info: { user_prompt: 'late recall', transcript_path: tx }, prompt: 'late recall', turn_id: 'turn-one', transcript_path: tx }, { fetch, symbiont: agent, helperSpawn: spawn });
    expect(Date.now() - started).toBeLessThan(capMs + 500);
    if (agent === 'copilot') expect(first.stdout).toBe('');
    else {
      expect(first.stderr).toContain(`cap_ms=${capMs}`);
      expect(contextOf(first.stdout)).toBe(`Session:: \`${sessionId}\``);
    }
    const finish = async () => { resolve!(Response.json({ persisted: true, context: 'held memory', receiptId })); await background; };
    const tool = () => runHook('post-tool-use', { session_id: sessionId, conversationId: sessionId, trajectory_id: sessionId, agent_action_name: 'post_run_command', tool_info: { transcript_path: tx }, tool_name: 'Read', tool_input: {}, turn_id: 'turn-one', transcript_path: tx }, { fetch, symbiont: agent, helperSpawn: spawn });
    return { first, finish, tool, spawn, fetch, tx, asking: () => asking, discarded, receiptId };
  }

  it.each(['codex', 'opencode'])('%s is never given the answer to another person\'s prompt', async agent => {
    const as = (memberId: string) => writeDeploymentMembership({ ...readDeploymentMembership('https://member-test.invalid', mycoHome)!, memberId }, { mycoHome });
    as('mem_first');
    const held = await latePrompt(agent, 'sess-of-first', PROMPT_CONTEXT_TOOL_CAP_MS);
    await held.finish();
    expect(readSessionState(spool().dir, 'sess-of-first').promptRecall!.asks).toMatchObject({ [readSessionState(spool().dir, 'sess-of-first').promptRecall!.current]: { stage: 'ready' } });
    as('mem_second');
    const recalled = () => agent === 'codex' ? held.tool() : runHook('prompt-recall', { session_id: 'sess-of-first' }, { fetch: held.fetch, symbiont: agent });
    expect((await recalled()).stdout).not.toContain('held memory');
    as('mem_first');
    expect((await recalled()).stdout).toContain('held memory');
  });

  it('starts Claude recall beside delivery and renders it once without capturing the tool again', async () => {
    const sessionId = 'sess-claude-late';
    const tx = transcript(sessionId);
    cacheDeploymentFeatures('https://member-test.invalid', ['prompt-identity', 'prompt-scheme'], mycoHome);
    await runHook('session-start', { session_id: sessionId, transcript_path: tx }, { fetch: rig.fetch });
    let releaseEvents!: () => void;
    let releaseAnswer!: (response: Response) => void;
    const events = new Promise<void>(done => { releaseEvents = done; });
    const answer = new Promise<Response>(done => { releaseAnswer = done; });
    let asking: { promptId: string } | undefined;
    const fetch: FetchLike = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/context/prompt') {
        asking = await request.json() as { promptId: string };
        releaseEvents();
        return answer;
      }
      if (new URL(request.url).pathname === '/events') await events;
      return rig.fetch(request);
    };
    let background: Promise<unknown> | undefined;
    const spawn = () => {
      background ??= helperPass({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, mycoHome, { fetch })(Date.now() + 10_000, { force: true });
      return { started: true, pid: process.pid };
    };
    try {
      const prompt = await runHook('user-prompt-submit', { session_id: sessionId, prompt_id: 'claude-turn', prompt: 'late Claude memory', transcript_path: tx }, { fetch, helperSpawn: spawn });
      const startedBeforeDeliveryFinished = asking !== undefined;
      const drainedBeforeAnswer = spool().depth(sessionId) === 0;
      releaseEvents();
      releaseAnswer(Response.json({ persisted: true, context: 'late Claude context', receiptId: crypto.randomUUID() }));
      await background;
      expect(startedBeforeDeliveryFinished).toBe(true);
      expect(drainedBeforeAnswer).toBe(true);
      expect(prompt.stderr).toContain(`cap_ms=${PROMPT_CONTEXT_TOOL_CAP_MS} delivery=pending`);
      const input = { session_id: sessionId, prompt_id: 'claude-turn', tool_name: 'Write', tool_input: {}, transcript_path: tx };
      expect((await runHook('prompt-recall', { ...input, agent_id: 'child-explore', agent_type: 'Explore' }, { fetch })).stdout).toBe('');
      expect(Object.values(readSessionState(spool().dir, sessionId).promptRecall!.asks).map(ask => ask.stage)).toEqual(['ready']);
      const tool = await runHook('prompt-recall', input, { fetch });
      expect(JSON.parse(tool.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'late Claude context' } });
      expect((await runHook('prompt-recall', input, { fetch })).stdout).toBe('');
      const records = spool().readRecords(sessionId).filter(record => record !== null);
      expect(records.filter(record => record.kind === 'context.delivered').map(record => record.payload.renderedIn)).toEqual([asking!.promptId]);
      expect(records.some(record => record.kind === 'tool.use' || record.kind === 'plan')).toBe(false);
    } finally { releaseEvents(); releaseAnswer(Response.json({ persisted: true, context: '' })); await background; }
  });

  it('bounds a hung environment recall without treating a slow share as an outage', async () => {
    let requests = 0;
    const fetch: FetchLike = async () => ++requests === 1 ? new Promise<Response>(() => {}) : Response.json({ persisted: true, context: 'healthy recall' });
    const env = { ...process.env, MYCO_HOME: mycoHome, MYCO_SERVER_URL: 'https://member-test.invalid', MYCO_MEMBER_TOKEN: rig.token, MYCO_PROJECT: 'proj_1' };
    const input = { session_id: 'env-slow', prompt: 'first', transcript_path: transcript('env-slow') };
    const options = { fetch, env, credential: 'env' as const, symbiont: 'copilot' };
    const missed = await runHook('user-prompt-submit', input, options);
    expect(missed.stdout).toBe('');
    expect(missed.stderr).toContain(`cap_ms=${PROMPT_CONTEXT_INLINE_CAP_MS} delivery=discarded`);
    expect(missed.stderr).toContain('result=slow');
    expect(readSessionState(spool().dir, 'env-slow').promptRecall?.asks ?? {}).toEqual({});
    const recovered = await runHook('user-prompt-submit', { ...input, prompt: 'second' }, options);
    // Copilot drops its prompt hook's output, so the answer is held, uncounted, for the first tool call of the same turn.
    expect(recovered.stdout).toBe('');
    expect(recovered.stderr).not.toContain('delivery=inline');
    const tool = () => runHook('post-tool-use', { session_id: 'env-slow', transcript_path: transcript('env-slow'), tool_name: 'view', tool_input: { path: 'README.md' }, cwd: process.cwd() }, options);
    const delivered = await tool();
    expect(contextOf(delivered.stdout)).toContain('healthy recall');
    expect(delivered.stderr).toContain('delivery=tool');
    expect(contextOf((await tool()).stdout)).not.toContain('healthy recall');
    expect(requests).toBe(2);
  });
});

describe('a session start', () => {
  const instructions = (text: string | null) => {
    rig.env.sqlite.query(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'cortex', ?, ?, 'test')`).run(text === null ? 0 : 1, Date.now());
    rig.env.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('instructions.template', ?, ?, 'test')`).run(JSON.stringify(text ?? ''), Date.now());
  };

  it('tells a project\'s first session on this machine its Project, from nothing cached and with no request', async () => {
    const spy = recordingFetch(rig.fetch);
    const first = await runHook('session-start', { session_id: 'sess-cold', transcript_path: transcript('sess-cold'), cwd: process.cwd() }, { fetch: spy.fetch });
    expect(spy.requests).toEqual([]);
    expect(contextOf(first.stdout).startsWith(`${projectLine('proj_1')}\n\n`)).toBe(true);
    expect(contextOf(first.stdout)).toContain('Session:: `sess-cold`');
  });

  it('serves the first session after a join its whole block: the join cached it', async () => {
    instructions('Joined and briefed.');
    // A sandbox's first hook redeems its join code, and caches the Project's blocks with the membership.
    const fresh = tempMycoHome();
    scratch.push(fresh);
    process.env.MYCO_HOME = fresh;
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: 'mem_machine_1' });
    process.env[ENV_JOIN_CODE] = `https://s/join#${issued.key}`;
    try {
      const start = await runHook('session-start', { session_id: 'sess-joined', transcript_path: transcript('sess-joined'), cwd: process.cwd() }, { fetch: rig.fetch, credential: 'env' });
      expect(contextOf(start.stdout)).toContain(projectLine('proj_1'));
      expect(contextOf(start.stdout)).toContain('Joined and briefed.');
      // Previewed for no session: the session's own ask is the one the Deployment records.
      expect(rig.env.sqlite.query(`SELECT session_id FROM session_injections`).all()).toEqual([]);
    } finally {
      delete process.env[ENV_JOIN_CODE];
    }
  });
});
