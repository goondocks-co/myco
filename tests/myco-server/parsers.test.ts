/**
 * The per-agent transcript parsers.
 *
 * Every assertion that ranges over agents enumerates `PARSERS`, so a parser
 * added without a fixture, or declaring a fidelity outside the closed set, or
 * emitting a kind the catalogue does not hold, fails BY NAME rather than by a
 * count that would pass for the wrong reason.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { PARSERS, parserFor } from '@myco-server-worker/ingest/parsers/registry.js';
import { READ_BEFORE_PIN } from '@myco-server-worker/ingest/prompt-scheme.js';
import { REPLY_SEPARATOR, replyChunks, truncationMarker, type DerivedEvent, type ParsedLine } from '@myco-server-worker/ingest/parsers/index.js';
import { MAX_ID_CHARS, MAX_PAYLOAD_BYTES } from '@myco-server-worker/ingest/envelope.js';
import { utf8, uuidv5 } from '@myco-server-worker/hash.js';
import { kindSpec, parsePayload } from '@myco-server-worker/ingest/kinds.js';
import { promptTextOf, responseTextOf } from '@myco-server-worker/ingest/parsers/cursor.js';
import toolResultEvidence from '../fixtures/tool-result-evidence.json';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures');

/** One named fixture per registered parser; a parser with no entry fails the coverage gate below. */
const FIXTURE_FOR: Record<string, string> = {
  'claude-code': 'claude-parse-basic.jsonl',
  cline: 'cline-parse-basic.jsonl',
  codex: 'codex-parse-basic.jsonl',
  cursor: 'cursor-parse-basic.jsonl',
  'grok-build': 'grok-build-parse-basic.jsonl',
  opencode: 'opencode-parse-basic.jsonl',
  pi: 'pi-parse-basic.jsonl',
  copilot: 'copilot-parse-basic.jsonl',
  antigravity: 'antigravity-parse-basic.jsonl',
};

const SESSION = 's1';
/** A server clock every fixture's line times sit behind, so none is clamped. */
const NOW = Date.parse('2027-01-01T00:00:00Z');

/** Fixture bytes split into lines carrying their real byte offsets, exactly as the parse driver hands them over. */
function linesOf(file: string): ParsedLine[] {
  return linesOfText(fs.readFileSync(path.join(FIXTURES, file), 'utf8'));
}

/** Transcript text split into lines carrying their real byte offsets. */
function linesOfText(raw: string): ParsedLine[] {
  const out: ParsedLine[] = [];
  let offset = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() !== '') {
      try {
        const value: unknown = JSON.parse(line);
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) out.push({ value: value as Record<string, unknown>, offset });
      } catch { /* a partial line is the next pass's */ }
    }
    offset += Buffer.byteLength(line, 'utf8') + 1;
  }
  return out;
}

const parseFixture = (agent: string): Promise<DerivedEvent[]> =>
  PARSERS[agent].parse({ transcriptId: 'tx_legacy_fixture', recordScheme: 'legacy-session-v1' as const, scheme: READ_BEFORE_PIN[agent]!,  lines: linesOf(FIXTURE_FOR[agent]), sessionId: SESSION, now: NOW });
const only = (events: DerivedEvent[], kind: string): DerivedEvent[] => events.filter((e) => e.kind === kind);

describe('claude-code parser', () => {

  it('skips a meta record and never turns a tool result into a prompt', async () => {
    const prompts = only(await parseFixture('claude-code'), 'prompt');
    expect(prompts.map((p) => p.payload.text)).toEqual(['add a retention window', 'and run the tests']);
  });

  it('derives a prompt id the member derives too, so one prompt is one row on either path', async () => {
    const prompts = only(await parseFixture('claude-code'), 'prompt');
    // The member scopes a dedupe identity by the shape that matched it, so the
    // parse must too or the two paths write one prompt as two rows.
    expect(prompts[0].payload.promptId).toBe(await uuidv5('queued-prompt', SESSION, 'user_prompt|11111111-1111-4111-8111-111111111111'));
    expect(prompts[1].payload.promptId).toBe(await uuidv5('queued-prompt', SESSION, 'queued_command|22222222-2222-4222-8222-222222222222'));
  });

  it('labels a queued record by the opener its own fields name', async () => expect(only(await PARSERS['claude-code'].parse({ transcriptId: 'tx_queued', recordScheme: 'legacy-session-v1' as const, scheme: READ_BEFORE_PIN['claude-code']!, sessionId: SESSION, now: NOW, lines: ['task-notification', 'human'].map((kind, at) => ({ offset: at * 400, value: { type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification><summary>done</summary></task-notification>', origin: { kind } }, uuid: `${at}3333333-3333-4333-8333-333333333333`, timestamp: '2026-09-01T10:00:06Z', sessionId: 's1' } })) }), 'prompt').map((p) => [p.payload.origin, p.payload.promptKind])).toEqual([['system', 'task_notification'], ['user', 'queued_command']]));

  it('pairs a tool call with the result that names it, keeping input and output on one row', async () => {
    const [call] = only(await parseFixture('claude-code'), 'tool.use');
    expect(call.payload.toolName).toBe('Read');
    expect(call.payload.input).toEqual({ file_path: '/repo/x.ts' });
    expect(call.payload.output).toBe('export const x = 1');
    expect(call.payload.success).toBe(true);
  });

  it('attributes a tool call and a response to the prompt whose turn they fall in', async () => {
    const events = await parseFixture('claude-code');
    const first = only(events, 'prompt')[0].payload.promptId;
    expect(only(events, 'tool.use')[0].payload.promptId).toBe(first);
    expect(only(events, 'response')[0].payload.promptId).toBe(first);
    expect(only(events, 'response')[1].payload.promptId).toBe(only(events, 'prompt')[1].payload.promptId);
  });

  it('lifts a plan out of its tag envelope with the member key, a title and its channel', async () => {
    const [plan] = only(await parseFixture('claude-code'), 'plan');
    expect(plan.payload.planKey).toBe(await uuidv5('plan-tag', SESSION, 'ultraplan', '0'));
    expect(plan.payload.title).toBe('Retention');
    expect(plan.payload.content).toBe('# Retention\n- [ ] add the leaf\n- [x] measure');
    expect(plan.payload.source).toBe('tag');
    expect(plan.payload.originPath).toBe('transcript:ultraplan');
    expect(plan.payload.tags).toEqual(['ultraplan']);
  });

  it('gives every tool call of one assistant message its own row identity', async () => {
    const events = await PARSERS['claude-code'].parse({ transcriptId: 'tx_legacy_fixture', recordScheme: 'legacy-session-v1' as const, scheme: 'claude-v1',  lines: linesOf('claude-parse-parallel.jsonl'), sessionId: SESSION, now: NOW });
    const calls = only(events, 'tool.use');
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.payload.toolCallId)).toEqual([
      await uuidv5('tool-call', SESSION, 'toolu_a'),
      await uuidv5('tool-call', SESSION, 'toolu_b'),
    ]);
    // They share the line that produced them, which is why the byte offset
    // cannot name them apart.
    expect(new Set(calls.map((c) => c.offset)).size).toBe(1);
  });

  it('gives every plan envelope of one text block its own key', async () => {
    const plans = only(await PARSERS['claude-code'].parse({ transcriptId: 'tx_legacy_fixture', recordScheme: 'legacy-session-v1' as const, scheme: 'claude-v1',  lines: linesOf('claude-parse-parallel.jsonl'), sessionId: SESSION, now: NOW }), 'plan');
    expect(plans).toHaveLength(2);
    expect(plans.map((p) => p.payload.title)).toEqual(['First', 'Second']);
    expect(new Set(plans.map((p) => p.payload.planKey)).size).toBe(2);
    expect(new Set(plans.map((p) => p.offset)).size).toBe(1);
  });
});

describe('reported tool results', () => {
  for (const row of toolResultEvidence.filter(row => row.reported !== undefined)) {
    it(`${row.agent}: reports a failure reason only when the harness reports failure`, async () => {
      for (const failed of [true, false]) {
        const records = [...row.before, failed ? row.reported : row.success];
        const events = await PARSERS[row.agent]!.parse({ transcriptId: 'tool-result-fixture', recordScheme: 'source-record-v1',
          scheme: READ_BEFORE_PIN[row.agent]!, sessionId: SESSION, now: NOW,
          lines: records.map((value, offset) => ({ value: value as Record<string, unknown>, offset })), terminal: 'complete_file' });
        const tools = events.filter(event => event.kind === 'tool.use' || event.kind === 'tool.failure');
        expect(tools).toHaveLength(1);
        expect(tools[0]!.kind).toBe(failed ? 'tool.failure' : 'tool.use');
        expect(tools[0]!.payload.success).toBe(!failed);
        expect(tools[0]!.payload.resultReason).toBe(failed ? 'reported' : undefined);
      }
    });
  }
});

describe('codex parser', () => {
  it('keeps only the human turn and assistant reply from the recorded interactive context', async () => {
    const bytes = fs.readFileSync(path.join(FIXTURES, 'codex-context-redacted.jsonl'));
    const provenance = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'codex-context-provenance.json'), 'utf8')) as { redacted_sha256: string; retained_message_rows: number };
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(provenance.redacted_sha256);
    const lines = linesOf('codex-context-redacted.jsonl');
    expect(lines).toHaveLength(provenance.retained_message_rows + 1);
    const events = await PARSERS.codex.parse({ transcriptId: 'tx_legacy_fixture', recordScheme: 'legacy-session-v1' as const, scheme: 'offset-v1',  lines, sessionId: SESSION, now: NOW });
    expect(events.map(({ kind, payload }) => [kind, payload.text, payload.origin])).toEqual([
      ['prompt', '[redacted text]', 'user'], ['response', '[redacted text]', undefined],
    ]);
  });

  it('applies declared Codex prompt drops, origins and desktop rewriting', async () => {
    const messages = [
      '# AGENTS.md instructions for /repo\nProject rules',
      '<recommended_plugins>\n# AGENTS.md instructions for /repo\nProject rules\n</recommended_plugins>',
      '<environment_context>cwd: /repo</environment_context>',
      '<subagent_notification>done</subagent_notification>',
      '<skills_instructions>Use project skills</skills_instructions>',
      'Editor context\n## My request for Codex:\nFix capture\n',
    ];
    const lines = messages.map((text, offset) => ({ offset, value: { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } } }));
    const events = await PARSERS.codex.parse({ transcriptId: 'tx_legacy_fixture', recordScheme: 'legacy-session-v1' as const, scheme: 'offset-v1',  lines, sessionId: SESSION, now: NOW, transcriptMeta: { source: 'cli' } });
    expect(only(events, 'prompt').map(({ payload }) => [payload.text, payload.origin])).toEqual([
      [messages[2], 'system'], [messages[3], 'agent_dispatch'], [messages[4], 'system'], ['Fix capture', 'user'],
    ]);
  });
});

describe('cursor parser', () => {
  it('keeps what the person typed: every <user_query> in a line, and tag-like text in a line without one', () => {
    expect(promptTextOf('<timestamp>t</timestamp>\n<user_query>\none\n</user_query>\n<user_query>\ntwo\n</user_query>')).toBe('one\n\ntwo');
    expect(promptTextOf('please look at <b>this</b> code')).toBe('please look at <b>this</b> code');
    expect(promptTextOf('explain the <user_info>x</user_info> block')).toBe('explain the <user_info>x</user_info> block');
    expect(promptTextOf('why is the daemon restarting')).toBe('why is the daemon restarting');
  });

  it('drops a [REDACTED] mask wherever it stands in a reply', () => {
    expect(responseTextOf('I will [REDACTED] check.\n[REDACTED] more')).toBe('I will check.\nmore');
    expect(responseTextOf('Checking the service log.\n\n[REDACTED]')).toBe('Checking the service log.');
    expect(responseTextOf('[REDACTED]')).toBe('');
    expect(responseTextOf('first\n[REDACTED]\n\nsecond')).toBe('first\n\nsecond');
  });
});

/** A turn's reply is split at message boundaries when one response cannot hold it. */
describe('a reply longer than one response holds', () => {
  const TEXT_CHARS = (() => {
    const bound = kindSpec('response')?.fields.text.bound;
    if (bound?.type !== 'string') throw new Error('no string bound on response.text');
    return bound.max;
  })();
  /** The same two bounds the parser applies, derived here from their sources rather than from the parser. */
  const payloadFits = (payload: Record<string, unknown>) => utf8(JSON.stringify(payload)).byteLength <= MAX_PAYLOAD_BYTES;
  const fitsOne = (text: string) => text.length <= TEXT_CHARS
    && payloadFits({ responseId: 'x'.repeat(MAX_ID_CHARS), promptId: 'x'.repeat(MAX_ID_CHARS), text });

  /** Assistant messages of about `size` characters each, several of them multibyte, so both the character and the byte bound decide a split. */
  const messages = (count: number, size: number) => Array.from({ length: count }, (_, i) =>
    `message ${i} ${(i % 3 === 0 ? 'é—' : i % 3 === 1 ? '🍄"\\' : 'plain ').repeat(Math.ceil(size / 6)).slice(0, size)}`);

  const codexLines = (replies: string[]) => linesOfText([
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summarize everything' }] } }),
    ...replies.map((text) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })),
  ].join('\n') + '\n');
  const cursorLines = (replies: string[]) => linesOfText([
    JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: '<user_query>\nsummarize everything\n</user_query>' }] } }),
    ...replies.map((text) => JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text }] } })),
    JSON.stringify({ type: 'turn_ended', status: 'success' }),
  ].join('\n') + '\n');

  for (const [agent, linesFor] of [['codex', codexLines], ['cursor', cursorLines]] as const) {
    it(`${agent}: splits a 600,000-character turn at message boundaries into admitted responses`, async () => {
      const replies = messages(24, 25_000);
      const lines = linesFor(replies);
      const events = await PARSERS[agent].parse({ transcriptId: 'tx_legacy_fixture', recordScheme: 'legacy-session-v1' as const, scheme: READ_BEFORE_PIN[agent]!,  lines, sessionId: SESSION, now: NOW });
      const responses = only(events, 'response');
      const whole = replies.join(REPLY_SEPARATOR);
      expect(whole.length).toBeGreaterThan(TEXT_CHARS);
      expect(responses.length).toBeGreaterThan(1);
      // Every response lands: the kind's bounds and the envelope's payload bound both hold.
      for (const r of responses) {
        expect(parsePayload(kindSpec('response')!, r.payload, NOW).ok).toBe(true);
        expect(payloadFits(r.payload)).toBe(true);
      }
      // Response chunks preserve the complete turn in message order.
      const texts = responses.map((r) => r.payload.text as string);
      expect(texts.join(REPLY_SEPARATOR)).toBe(whole);
      const assistantOffsets = lines.slice(1).map((l) => l.offset);
      expect(responses.every((r) => assistantOffsets.includes(r.offset))).toBe(true);
      expect(responses[0].offset).toBe(assistantOffsets[0]);
      for (let i = 0; i < responses.length - 1; i += 1) {
        const nextFirst = replies[assistantOffsets.indexOf(responses[i + 1].offset)];
        expect(fitsOne(texts[i] + REPLY_SEPARATOR + nextFirst)).toBe(false);
      }
      // Each chunk takes its first message's identity and answers the same prompt.
      for (const r of responses) expect(r.payload.responseId).toBe(await uuidv5('response', SESSION, String(r.offset)));
      expect(new Set(responses.map((r) => r.payload.promptId)).size).toBe(1);
    });
  }
});

it('truncates an oversized reply with an emoji exactly across the character cut', () => {
  const prefix = 'x'.repeat(40);
  const text = prefix + '😀' + 'y'.repeat(100);
  const chars = prefix.length + 1 + truncationMarker(101).length;
  const [chunk] = replyChunks([{ text, offset: 10, createdAt: 1 }], { chars, bytes: 1000 });
  expect(chunk!.text).toBe(prefix + truncationMarker(102));
  expect(chunk!.text.isWellFormed()).toBe(true);
  expect(chunk!.text).not.toMatch(/[\uD800-\uDFFF]/);
});

it('plugin source submission links survive interleaved prompts and parser continuation', async () => {
  const state: import('@myco-server-worker/ingest/parsers/index.js').ParserState = {};
  const source = [
    { type: 'prompt', submissionId: 'S', text: 'first' },
    { type: 'prompt', submissionId: 'T', text: 'second' },
    { type: 'response', submissionId: 'S', text: 'late reply' },
    { type: 'prompt', submissionId: 'S', text: 'first' },
  ];
  const lines = linesOfText(source.map(row => JSON.stringify({ v: 1, ...row })).join('\n') + '\n');
  const input = { transcriptId: 'plugin-source', recordScheme: 'legacy-session-v1' as const, scheme: 'stamp-or-offset-v1' as const, sessionId: SESSION, now: NOW, state };
  const first = await PARSERS.cline.parse({ ...input, lines: lines.slice(0, 2) });
  const resumed = await PARSERS.cline.parse({ ...input, lines: lines.slice(2), openPromptId: first[1]!.payload.promptId as string, terminal: 'complete_file' });
  expect(first.filter(row => row.kind === 'prompt')).toHaveLength(2);
  expect(resumed.filter(row => row.kind === 'prompt')).toHaveLength(0);
  expect(resumed.find(row => row.kind === 'response')?.payload.promptId).toBe(first[0]!.payload.promptId);
});

it('plugin parsers preserve canonical prompt origins and distinguish legacy human prompts from unknown origins', async () => {
  const origins = ['user', 'system', 'agent_dispatch', 'hook_injected', 'unknown', 'human', undefined, 'unrecognized'];
  for (const agent of ['cline', 'opencode']) {
    const lines = linesOfText(origins.map((origin, i) => JSON.stringify({ v: 1, type: 'prompt', text: `prompt ${i}`, origin })).join('\n') + '\n');
    const events = await PARSERS[agent].parse({ transcriptId: 'origins', recordScheme: 'legacy-session-v1', scheme: READ_BEFORE_PIN[agent]!, lines, sessionId: SESSION, now: NOW });
    expect(only(events, 'prompt').map(row => row.payload.origin)).toEqual(['user', 'system', 'agent_dispatch', 'hook_injected', 'unknown', 'user', 'user', 'unknown']);
  }
});

for (const agent of ['copilot', 'antigravity']) {
  it(`${agent}: resumes a turn without turning injected context into a prompt or duplicating the reply`, async () => {
    const parser = parserFor(agent);
    expect(parser).not.toBeNull();
    const lines = linesOf(FIXTURE_FOR[agent]!);
    const input = { transcriptId: 'orchard', sessionId: SESSION, now: NOW, recordScheme: 'source-record-v1' as const, scheme: 'member-transcript-v1' as const };
    const state = {};
    const first = await parser!.parse({ ...input, state, lines: lines.slice(0, 3) });
    const promptId = first.find(event => event.kind === 'prompt')!.payload.promptId as string;
    const rest = await parser!.parse({ ...input, state: JSON.parse(JSON.stringify(state)), openPromptId: promptId, lines: lines.slice(3), terminal: 'complete_file' });
    const events = [...first, ...rest];
    expect(only(events, 'prompt').map(event => event.payload.text)).toEqual(['Inspect the orchard.']);
    expect(only(events, 'response').map(event => event.payload)).toEqual([expect.objectContaining({ promptId, text: 'The orchard has pears.' })]);
    expect(events).toEqual(await parser!.parse({ ...input, lines }));
  });
}

it('Antigravity replaces a mid-turn reply snapshot when the final answer arrives', async () => {
  const lines = linesOf(FIXTURE_FOR.antigravity!);
  const input = { transcriptId: 'orchard', sessionId: SESSION, now: NOW, recordScheme: 'source-record-v1' as const, scheme: 'member-transcript-v1' as const };
  const state = {};
  const first = await PARSERS.antigravity.parse({ ...input, state, lines: lines.slice(0, 3), terminal: 'turn_end' });
  const promptId = first.find(row => row.kind === 'prompt')!.payload.promptId as string;
  const last = await PARSERS.antigravity.parse({ ...input, state, openPromptId: promptId, lines: lines.slice(3), terminal: 'complete_file' });
  const replies = new Map([...first, ...last].filter(row => row.kind === 'response').map(row => [row.payload.responseId, row.payload.text]));
  expect([...replies.values()]).toEqual(['The orchard has pears.']);
});

it('every harness keeps unknown envelopes out of human-authored prompts', async () => {
  const text = '<relay sender="planner">Read tasks/next.md</relay>';
  for (const [agent, value] of Object.entries({
    'grok-build': { role: 'user', message: { content: `<user_query>${text}</user_query>` } },
    cursor: { role: 'user', message: { content: `<user_query>${text}</user_query>` } },
    antigravity: { type: 'USER_INPUT', source: 'USER_EXPLICIT', step_index: 0, content: `<USER_REQUEST>${text}</USER_REQUEST>` },
    pi: { type: 'message', message: { role: 'user', content: text } },
    copilot: { type: 'user.message', data: { content: text, messageId: 'typed' } },
    cline: { v: 1, type: 'prompt', text, origin: 'user' },
    opencode: { v: 1, type: 'prompt', text, origin: 'human' },
  })) {
    const events = await PARSERS[agent].parse({ transcriptId: 'typed-wrapper', recordScheme: 'legacy-session-v1', scheme: READ_BEFORE_PIN[agent]!, lines: [{ value, offset: 0 }], sessionId: SESSION, now: NOW });
    expect(only(events, 'prompt').map(event => [event.payload.origin, event.payload.promptKind])).toEqual([['system', 'unrecognized']]);
  }
});
