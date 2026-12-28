/**
 * Every hook's envelope, driven through the in-process worker: each kind in
 * the member's table lands `persisted:true` with its projected row. The
 * worker is the oracle — a field the builders misname is refused by name
 * (`unknown_field`) and the test fails on that answer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeHookInput } from '@myco/hooks/normalize.js';
import { attachmentEvent, compactionEvent, contextDeliveredEvent, errorEvent, homeRelativePath, mintId, notificationEvent, planEvent, planKeyForTag, promptEvent, responseEvent, sessionEndEvent, sessionStartEvent, stopFailureEvent, subagentStartEvent, subagentStopEvent, taskCompletedEvent, toolFailureEvent, toolUseEvent, transcriptSegmentEvent, turnEvent, type EnvelopeContext, type OutboundEvent, type WireKind } from '@myco/member/envelope.js';
import { MEMBER_INLINE_TEXT_MAX_BYTES } from '@myco/member/constants.js';
import { TOOL_OUTPUT_CAPTURE_CHARS } from '@myco/constants.js';
import { memberRig, tempMycoHome, tempStager, type MemberRig } from './helpers/server.js';

const ORIGINAL_ENV = { MYCO_HOME: process.env.MYCO_HOME, HOME: process.env.HOME };
let mycoHome: string;
let stager: ReturnType<typeof tempStager>;

beforeAll(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  stager = tempStager();
});
afterAll(() => {
  process.env.MYCO_HOME = ORIGINAL_ENV.MYCO_HOME;
  process.env.HOME = ORIGINAL_ENV.HOME;
});

const SESSION = 'sess-envelope-1';
const ctx = (sessionId = SESSION): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: stager.stage, version: '2.0.0-test' });
/** A Claude Code hook's input, normalized as a hook whose command names Claude Code normalizes it. */
const input = (raw: Record<string, unknown>) => {
  const argv = process.argv;
  process.argv = ['node', 'myco', 'hook', 'post-tool-use', '--symbiont', 'claude-code'];
  try {
    return normalizeHookInput({ session_id: SESSION, transcript_path: '/fixture/t.jsonl', ...raw });
  } finally {
    process.argv = argv;
  }
};

/** Post an outbound event as the rig's member, uploading its blob first when it has one. */
async function deliver(rig: MemberRig, out: OutboundEvent): Promise<Record<string, unknown>> {
  if (out.blobSource) expect((await rig.uploadBlob(out.blobSource)).stored).toBe(true);
  return rig.postEvent(out.envelope);
}

const PROJECTION_TABLE: Record<string, string> = {
  'session.start': 'sessions', 'session.end': 'sessions', prompt: "events WHERE kind='prompt'", 'tool.use': "events WHERE kind IN ('tool.use','tool.failure')", 'tool.failure': "events WHERE kind IN ('tool.use','tool.failure')",
  response: "events WHERE kind='response'", plan: 'plans', attachment: 'attachments', 'transcript.segment': 'transcript_segments',
};

describe('member envelope — every kind through the worker', () => {
  const promptId = mintId();

  const cases: Array<{ kind: WireKind; build: () => OutboundEvent }> = [
    { kind: 'session.start', build: () => sessionStartEvent(ctx(), { branch: 'main', startedAt: Date.now(), originPath: '/work/repo', parentSessionId: 'sess-parent', parentReason: 'resume' }) },
    { kind: 'prompt', build: () => promptEvent(ctx(), { promptId, text: 'hello', origin: 'human' }) },
    { kind: 'tool.use', build: () => toolUseEvent(ctx(), input({ tool_name: 'Read', tool_input: { file_path: '/work/repo/a.ts' }, tool_output: 'x'.repeat(500) }), { promptId }) },
    { kind: 'tool.failure', build: () => toolFailureEvent(ctx(), input({ tool_name: 'Bash', tool_input: { command: 'false' }, error: 'exit 1', is_interrupt: false }), { promptId }) },
    { kind: 'response', build: () => responseEvent(ctx(), { text: 'done', promptId }) },
    { kind: 'subagent.start', build: () => subagentStartEvent(ctx(), input({ agent_id: 'agent-7', agent_type: 'Explore' }), { parentPromptId: promptId }) },
    { kind: 'subagent.stop', build: () => subagentStopEvent(ctx(), input({ agent_id: 'agent-7', agent_type: 'Explore', last_assistant_message: 'ok' }), { parentPromptId: promptId }) },
    { kind: 'compaction.pre', build: () => compactionEvent(ctx(), 'pre', input({ trigger: 'auto' })) },
    { kind: 'compaction.post', build: () => compactionEvent(ctx(), 'post', input({ trigger: 'manual', compact_summary: 'summary text' })) },
    { kind: 'stop.failure', build: () => stopFailureEvent(ctx(), input({ error: 'rate_limit', error_details: { retry: true } })) },
    { kind: 'task.completed', build: () => taskCompletedEvent(ctx(), input({ task_id: 't1', task_subject: 'Ship it', task_description: 'all of it' })) },
    { kind: 'notification', build: () => notificationEvent(ctx(), input({ message: 'needs attention', level: 'warn' })) },
    { kind: 'error', build: () => errorEvent(ctx(), input({ message: 'boom', code: 'E_NET' })) },
    { kind: 'plan', build: () => planEvent(ctx(), { planKey: planKeyForTag(SESSION, 'ultraplan', 0), content: '# Plan\n\ndo it', title: 'Plan', status: 'active', originPath: '/work/repo/.claude/plans/p.md', tags: ['ultraplan'] }) },
    { kind: 'attachment', build: () => attachmentEvent(ctx(), { blobSource: stager.stage(new Uint8Array([137, 80, 78, 71]), 'image/png'), promptId, description: 'screenshot' }) },
    { kind: 'transcript.segment', build: () => transcriptSegmentEvent(ctx(), { transcriptId: `tx_${'a'.repeat(32)}`, baseOffset: 0, blobSource: stager.stage(new TextEncoder().encode('{"type":"user"}\n'), 'text/plain; charset=utf-8'), originPath: '/fixture/t.jsonl' }) },
    { kind: 'session.end', build: () => sessionEndEvent(ctx(), { endedAt: Date.now() }) },
    { kind: 'turn', build: () => turnEvent(ctx(), { phase: 'start', promptId }) },
    { kind: 'context.delivered', build: () => contextDeliveredEvent(ctx(), { answerId: mintId(), renderedIn: promptId }) },
  ];

  it('lands every kind persisted:true with its projected row, in hook order', async () => {
    const rig = await memberRig();
    const before: Record<string, number> = {};
    for (const table of new Set(Object.values(PROJECTION_TABLE))) before[table] = rig.rows(table);
    let events = 0;
    for (const c of cases) {
      const out = c.build();
      expect(out.envelope.kind).toBe(c.kind);
      const answer = await deliver(rig, out);
      expect({ kind: c.kind, ...answer }).toMatchObject({ kind: c.kind, persisted: true });
      events += 1;
      expect(rig.rows('events')).toBe(events);
    }
    expect(rig.rows('sessions')).toBe(before.sessions + 1);
    expect(rig.rows("events WHERE kind='prompt'")).toBe(before["events WHERE kind='prompt'"] + 1);
    expect(rig.rows("events WHERE kind IN ('tool.use','tool.failure')")).toBe(before["events WHERE kind IN ('tool.use','tool.failure')"] + 2);
    expect(rig.rows("events WHERE kind='response'")).toBe(before["events WHERE kind='response'"] + 1);
    expect(rig.rows('plans')).toBe(before.plans + 1);
    expect(rig.rows('attachments')).toBe(before.attachments + 1);
    expect(rig.rows('transcript_segments')).toBe(before.transcript_segments + 1);
    const session = rig.env.sqlite.query(`SELECT branch, origin_path, ended_at FROM sessions WHERE session_id = ?`).get(SESSION) as { branch: string; origin_path: string; ended_at: number };
    expect(session.branch).toBe('main');
    expect(session.origin_path).toBe('/work/repo');
    expect(session.ended_at).toBeGreaterThan(0);
  });
});

describe('member envelope — field rules', () => {
  it('carries tool output up to TOOL_OUTPUT_CAPTURE_CHARS and names myco tools by op', () => {
    const out = toolUseEvent(ctx(), input({ tool_name: 'mcp__myco__myco_cortex', tool_input: { op: 'canopy_map', path: '/x' }, tool_output: 'y'.repeat(5000) }));
    expect(out.envelope.payload).toMatchObject({ toolName: 'mcp__myco__myco_cortex', mycoTool: 'myco_cortex', mycoOp: 'canopy_map', success: true, filesAffected: ['/x'] });
    expect((out.envelope.payload.output as string).length).toBe(TOOL_OUTPUT_CAPTURE_CHARS);
    expect(TOOL_OUTPUT_CAPTURE_CHARS).toBe(4096);
    const named = (tool_name: string) => toolUseEvent(ctx(), input({ tool_name, tool_input: { op: 'list' }, tool_output: '' })).envelope.payload.mycoTool;
    for (const name of ['myco_plans', 'myco-myco_plans', 'myco__myco_plans', 'mcp__plugin_myco_myco__myco_plans']) expect(named(name)).toBe('myco_plans');
    for (const name of ['mcp__other__myco_plans', 'mcp__mycology__myco_plans', 'other-myco_plans']) expect(named(name)).toBeUndefined();
  });

  it('spills text over the inline ceiling to a staged blob and keeps it inline otherwise', async () => {
    const small = promptEvent(ctx(), { promptId: mintId(), text: 'short' });
    expect(small.blobSource).toBeUndefined();
    expect(small.envelope.payload.text).toBe('short');
    const big = promptEvent(ctx(), { promptId: mintId(), text: 'z'.repeat(MEMBER_INLINE_TEXT_MAX_BYTES + 1) });
    expect(big.envelope.payload.text).toBeUndefined();
    expect(big.envelope.payload.blob).toBe(big.blobSource!.sha256);
    expect(fs.statSync(big.blobSource!.path).size).toBe(MEMBER_INLINE_TEXT_MAX_BYTES + 1);
    const rig = await memberRig();
    expect(await deliver(rig, big)).toMatchObject({ persisted: true });
    const row = rig.env.sqlite.query(`SELECT json_extract(payload,'$.blob') AS blob_key,json_extract(payload,'$.text') AS text FROM events WHERE kind='prompt' AND json_extract(payload,'$.promptId') = ?`).get(big.envelope.payload.promptId as string) as { blob_key: string; text: string | null };
    expect(row.blob_key).toBe(big.blobSource!.sha256);
    expect(row.text).toBeNull();
  });

  it('sends originPath home-relative', () => {
    process.env.HOME = path.join(mycoHome, 'userhome');
    try {
      expect(homeRelativePath(path.join(process.env.HOME, 'code', 'repo'))).toBe('~/code/repo');
      expect(homeRelativePath('/opt/elsewhere')).toBe('/opt/elsewhere');
      expect(sessionStartEvent(ctx(), { originPath: path.join(process.env.HOME, 'r') }).envelope.payload.originPath).toBe('~/r');
    } finally {
      process.env.HOME = ORIGINAL_ENV.HOME;
    }
  });
});
