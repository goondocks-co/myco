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
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURES_HEADER, PROTOCOL_HEADER } from '@goondocks/myco-shared/member-protocol';
import { CONTEXT_DELIVERED_KIND } from '@goondocks/myco-shared/prompt-identity';
import { mintId } from '@myco/member/envelope.js';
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
});

describe('a Codex prompt, whose harness key names a turn', () => {
  const rollout = (sessionId: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-identity-codex-'));
    const file = path.join(dir, `rollout-2026-10-18T16-47-57-${sessionId}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, source: 'cli', cwd: '/repo' } })}\n`);
    return file;
  };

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
});
