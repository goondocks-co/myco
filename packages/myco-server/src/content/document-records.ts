import { planStatus } from '@goondocks/myco-shared/member-protocol';
/**
 * Document records from the closed kind catalogue. A parsed transcript event and a member's hook event carry the same
 * payload for a kind, so one mapping serves both; `at` names where the record came from.
 *
 * A tool record keeps its name, its input, a one-line summary of that input, its outcome, an error excerpt, the files
 * it affected and a bounded preview of its output. The complete output is not kept.
 *
 * A plan record is one appearance of a plan: its id is the member event that carried it, or the transcript record
 * the parser minted, and `plan_key` names the canonical plan.
 */
import { namedCall } from '@goondocks/myco-shared/activity/calls';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { handedWorkOfCall } from '@goondocks/myco-shared/activity/handed-work';
import { clipped, INJECTED_KIND, messagesIn } from '@goondocks/myco-shared/activity/messages';
import { mycoCallFields } from '@goondocks/myco-shared/activity/recognise';
import { filesNamedByToolInput } from '@goondocks/myco-shared/member-protocol';
import { utf8Preview } from '../hash.js';
import { assembleToolOutcome, type OutcomeSource, type ToolAssembly } from '../ingest/tool-outcome.js';
import { TOOL_EVIDENCE_VERSION, DOCUMENT_PREVIEW_BYTES, type DocRecord, type RecordKind, type ToolCallRole } from './document.js';
import { isPromptNotice, type Through } from '../read/turn-lead.js';
import { extractMycoActivity } from '@goondocks/myco-shared/myco-activity';

/** Characters kept of what a message answers. */
const QUESTION_CHARS = 4_000;

/** Characters a tool's one-line input summary keeps. */
const TOOL_SUMMARY_CHARS = 200;

interface RecordOrigin {
  src?: readonly [string, number, number];
  ev?: string;
  replySnapshot?: boolean;
  toolRole?: ToolCallRole;
  received_at: number;
  /** Source order of a parsed tool call and its outcome, for merging later outcomes. */
  call?: OutcomeSource | null;
  outcome?: OutcomeSource;
}

const RECORD_KINDS: Readonly<Record<string, RecordKind>> = {
  prompt: 'prompt', response: 'reply', 'tool.use': 'tool', 'tool.failure': 'tool', plan: 'plan',
};

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value ?? {}));
const preview = (value: unknown): string | null => (typeof value === 'string' ? utf8Preview(value, DOCUMENT_PREVIEW_BYTES).preview : null);

/** One line naming what a tool call acted on: its command, path, pattern or URL, else its input's first line. */
function toolSummary(input: unknown): string {
  const held = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : null;
  const named = held === null ? null
    : ['command', 'cmd', 'file_path', 'path', 'notebook_path', 'pattern', 'url', 'query', 'description']
      .map((key) => held[key]).find((value) => typeof value === 'string' || Array.isArray(value));
  const line = (named === undefined || named === null ? text(input) : Array.isArray(named) ? named.join(' ') : String(named))
    .replace(/\s+/g, ' ').trim();
  return line.length <= TOOL_SUMMARY_CHARS ? line : `${line.slice(0, TOOL_SUMMARY_CHARS - 1)}…`;
}

/** Whether a hook or the harness wrote a prompt's text, so that a tool's message can stand in it: a notification opens with its own tag. */
const isAdded = ({ origin, prompt_kind: kind, text }: DocRecord): boolean => origin !== 'user'
  && (kind === INJECTED_KIND || (kind === 'task_notification' && /^\s*<task-notification[\s>]/.test(String(text))));

/** The record an event of a document kind becomes, or null for any other kind. */
export function documentRecord(kind: string, payload: Record<string, unknown>, createdAt: number, at: RecordOrigin, plugins: readonly PluginManifest[]): DocRecord | null {
  const k = RECORD_KINDS[kind];
  if (k === undefined) return null;
  const origin = { tool_evidence_version: TOOL_EVIDENCE_VERSION, created_at: createdAt, received_at: at.received_at, ...(at.src ? { src: at.src } : {}), ...(at.ev ? { ev: at.ev } : {}) };
  const p = payload;
  if (k === 'prompt') {
    const parent = str(p.parentPromptId);
    return {
      k, id: String(p.promptId), prompt_id: parent, ...origin, parent_prompt_id: parent, thread_id: str(p.threadId),
      thread_label: str(p.threadLabel), origin: str(p.origin) ?? 'user', prompt_kind: str(p.promptKind), text: str(p.text),
      origin_session_id: str(p.originSessionId),
      claim: str(p.claim), source_key: str(p.sourceKey), source_thread: str(p.sourceThread), source_record: str(p.sourceRecord),
      prompt_key_hash: str(p.promptKeyHash), ...(isPromptNotice(p.notice) ? { notice: p.notice } : {}),
    };
  }
  if (k === 'reply') return { k, id: String(p.responseId), prompt_id: str(p.promptId), ...origin, text: str(p.text), ...(at.replySnapshot === true ? { reply_snapshot: true } : {}) };
  if (k === 'plan') {
    return {
      k, id: at.ev ?? String(p.planKey), plan_key: String(p.planKey), prompt_id: str(p.promptId), ...origin, title: str(p.title), content: str(p.content),
      status: str(p.status) ?? planStatus.key.active, origin_path: str(p.originPath), source: str(p.source) ?? 'tag',
      tags: Array.isArray(p.tags) ? p.tags : [],
    };
  }
  const input = text(p.input);
  const failed = p.success === false || kind === 'tool.failure';
  const myco = mycoCallFields(str(p.toolName) ?? '', p.input);
  const activity = !failed && p.reportedError !== true
    ? extractMycoActivity(myco.mycoTool, namedCall(String(p.toolName), p.input)?.input, p.mycoResult === undefined ? { output: p.output } : { captured: p.mycoResult })?.activity
    : undefined;
  const handedWork = failed || p.reportedError === true ? [] : handedWorkOfCall(str(p.toolName) ?? '', p.input, p.output, plugins);
  return {
    k, id: String(p.toolCallId), prompt_id: str(p.promptId), ...origin,
    tool_name: str(p.toolName) ?? 'unknown', myco_tool: str(p.mycoTool) ?? myco.mycoTool ?? null, myco_op: str(p.mycoOp) ?? myco.mycoOp ?? null,
    summary: toolSummary(p.input), input, input_bytes: new TextEncoder().encode(input).length,
    files_affected: Array.isArray(p.filesAffected) ? p.filesAffected : filesNamedByToolInput(p.input),
    success: failed ? 0 : 1, output_preview: preview(p.output), error_message: preview(p.errorMessage),
    ...(activity === undefined ? {} : { captured_myco_activity: activity }),
    ...(handedWork.length === 0 ? {} : { captured_handed_work: handedWork }),
    nested: p.nested === true, ...(p.reportedError === true ? { reported_error: true } : {}), result_reason: str(p.resultReason), duration_ms: typeof p.durationMs === 'number' ? p.durationMs : null,
    ...(at.toolRole === undefined ? {} : { tool_role: at.toolRole }),
    call_source: at.call === undefined ? (str(p.toolName) && p.toolName !== 'unknown' ? { ordinal: 0, offset: 0, origin: 'reported' } : null) : at.call,
    outcome_source: at.outcome ?? { ordinal: 0, offset: 0, origin: 'reported' },
  };
}

/**
 * The records an event of a document kind becomes: one, or none for any other kind. A prompt whose text a hook or the
 * harness wrote becomes the messages that plugins' tools brought in it, each its sender's own prompt in the same turn,
 * with the session's own person first. What a hook added with no message in it is no prompt.
 */
export function documentRecords(kind: string, payload: Record<string, unknown>, createdAt: number, at: RecordOrigin, plugins: readonly PluginManifest[]): DocRecord[] {
  const record = documentRecord(kind, payload, createdAt, at, plugins);
  if (record === null) return [];
  if (record.k !== 'prompt' || !isAdded(record)) return [record];
  const messages = typeof record.text === 'string' ? messagesIn(record.text, plugins) : [];
  if (messages.length === 0) return record.prompt_kind === INJECTED_KIND ? [] : [record];
  const turn = str(record.parent_prompt_id) ?? record.id;
  return [...messages.filter(({ from }) => from === null), ...messages.filter(({ from }) => from !== null)].map(({ plugin, from, text, question }, index) => {
    const through: Through = { plugin, from, ...(question === null ? {} : { question: clipped(question, QUESTION_CHARS) }) };
    return {
      ...record, text, origin: from === null ? 'user' : 'agent_dispatch', prompt_kind: 'plugin_message', through,
      ...(record.claim === 'context' ? { claim: 'sibling' } : {}),
      ...(index === 0 ? {} : { id: `${record.id}:${index + 1}`, prompt_id: turn, parent_prompt_id: turn, source_key: null, prompt_key_hash: null }),
    };
  });
}

/**
 * A record arriving under an id the document already holds. A tool call merges its call and outcome by source order;
 * a reply snapshot advances by byte position within its transcript, and other records keep their first version.
 */
export function mergeRecord(held: DocRecord, incoming: DocRecord): DocRecord {
  if (held.k === 'reply' && incoming.k === 'reply' && held.reply_snapshot === true && incoming.reply_snapshot === true
    && held.prompt_id === incoming.prompt_id && held.src !== undefined && incoming.src !== undefined
    && held.src[0] === incoming.src[0] && incoming.src[1] > held.src[1]) return incoming;
  if (held.k !== 'tool' || incoming.k !== 'tool') return held;
  const assembly = (record: DocRecord): ToolAssembly => ({
    values: record, call: (record.call_source ?? null) as OutcomeSource | null, outcome: record.outcome_source as OutcomeSource,
  });
  const merged = assembleToolOutcome(assembly(held), assembly(incoming));
  const record: DocRecord = { ...(merged.values as DocRecord), nested: held.nested === true && incoming.nested === true, call_source: merged.call, outcome_source: merged.outcome };
  if (incoming.myco_activity_counted === true && merged.outcome === incoming.outcome_source && record.success === 1) record.myco_activity_counted = true;
  if (held.call_source == null && incoming.call_source != null) {
    if (incoming.tool_role !== undefined) record.tool_role = incoming.tool_role;
    record.summary = incoming.summary;
    const { input: _replaced, ...bodies } = held.bodies ?? {};
    record.bodies = Object.keys(bodies).length === 0 ? undefined : bodies;
  }
  return record;
}

const parsed = (value: unknown): unknown => {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value) as unknown; } catch { return null; }
};

/**
 * The record a stored material row becomes: a legacy row or a view row of the same kind, with its bodies already
 * read back into `text`, `input` or `content`. A view row keeps its transcript range; a legacy row its event. A plan row
 * is one appearance of its plan: a view row's id is its plan key, as the parser minted it, and a legacy row's is the
 * event that carried it.
 */
export function materialRecord(k: RecordKind, row: Record<string, unknown>): DocRecord {
  const at = {
    created_at: Number(row.created_at), received_at: Number(row.received_at ?? row.created_at),
    ...(typeof row.source_transcript_id === 'string'
      ? { src: [row.source_transcript_id, Number(row.source_offset), Number(row.source_end)] as const }
      : typeof row.event_id === 'string' ? { ev: row.event_id } : {}),
  };
  if (k === 'prompt') {
    const parent = str(row.parent_prompt_id);
    return {
      k, id: String(row.prompt_id), prompt_id: parent, ...at, parent_prompt_id: parent, thread_id: str(row.thread_id),
      thread_label: str(row.thread_label), origin: str(row.origin) ?? 'user', prompt_kind: str(row.prompt_kind), text: str(row.text),
      claim: str(row.claim), source_key: str(row.source_key), source_thread: str(row.source_thread), source_record: str(row.source_record),
      prompt_key_hash: str(row.prompt_key_hash),
    };
  }
  if (k === 'reply') return { k, id: String(row.response_id), prompt_id: str(row.prompt_id), ...at, text: str(row.text) };
  if (k === 'plan') {
    const tags = parsed(row.tags_json);
    return {
      k, id: typeof row.source_transcript_id === 'string' ? String(row.plan_key) : (str(row.event_id) ?? String(row.plan_key)),
      plan_key: String(row.plan_key), prompt_id: str(row.prompt_id), ...at, title: str(row.title), content: str(row.content),
      status: str(row.status) ?? planStatus.key.active, origin_path: str(row.origin_path), source: str(row.source) ?? 'tag', tags: Array.isArray(tags) ? tags : [],
    };
  }
  const input = typeof row.input === 'string' ? row.input : '';
  const files = parsed(row.files_affected);
  const call = parsed(row.call_source), outcome = parsed(row.outcome_source);
  const named = typeof row.tool_name === 'string' && row.tool_name !== 'unknown';
  return {
    k, id: String(row.tool_call_id), prompt_id: str(row.prompt_id), ...at,
    tool_name: str(row.tool_name) ?? 'unknown', myco_tool: str(row.myco_tool), myco_op: str(row.myco_op),
    summary: toolSummary(parsed(input) ?? input), input, input_bytes: new TextEncoder().encode(input).length,
    files_affected: Array.isArray(files) ? files : [], success: Number(row.success) === 0 ? 0 : 1,
    output_preview: preview(row.output_preview), error_message: preview(row.error_message), result_reason: str(row.result_reason),
    duration_ms: typeof row.duration_ms === 'number' ? row.duration_ms : null,
    call_source: typeof call === 'object' && call !== null ? call : named ? { ordinal: 0, offset: 0, origin: 'reported' } : null,
    outcome_source: typeof outcome === 'object' && outcome !== null ? outcome : { ordinal: 0, offset: 0, origin: 'reported' },
  };
}
