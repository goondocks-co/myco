import { sha256 } from '../utils/sha256.js';
import { boundedCapture, maskedValue, memberMask } from './capture-mask.js';
import { canonicalRecordId, canonicalSubagentId, promptPlanKey } from '@goondocks/myco-shared/record-identity';
import { extractMycoActivity } from '@goondocks/myco-shared/myco-activity';
import { namedCall } from '@goondocks/myco-shared/activity/calls';
/**
 * The member envelope: normalized hook input → one phase-1 capture event per
 * kind in the server's closed catalogue. Every builder returns the complete
 * envelope the wire accepts (`{eventId, sessionId, kind, createdAt, channel,
 * producer, payload}`) and, when a field travels as a blob, the source the
 * spool re-reads at drain time. Text over the inline ceiling is staged
 * through the injected `stage` function and referenced by its SHA-256.
 *
 * Ids: minted ids are UUIDv7 (`Bun.randomUUIDv7`); derived ids are UUIDv5
 * over `MEMBER_ID_NAMESPACE` so a lost session-state or a second machine
 * derives the same id from the same facts.
 */
import crypto from 'node:crypto';
import { resolveHomeDir } from '../paths/home.js';
import { getPluginVersion } from '../version.js';
import { TOOL_OUTPUT_CAPTURE_CHARS } from '../constants.js';
import type { NormalizedHookInput } from '../hooks/normalize.js';
import type { PromptOrigin } from '../hooks/capture-rules.js';
import { MEMBER_ID_NAMESPACE, MEMBER_INLINE_TEXT_MAX_BYTES } from './constants.js';

export type { MemberKind } from '@goondocks/myco-shared/member-protocol';
import { CONTEXT_DELIVERED_KIND, type DeliveredSessionRecord, type PromptIdScheme, type PromptScopeReason } from '@goondocks/myco-shared/prompt-identity';
import { filesNamedByToolInput, TURN_KIND, type PlanStatus, type TranscriptRole, type TurnPhase, type WireKind, type WirePromptOrigin } from '@goondocks/myco-shared/member-protocol';
export type { TranscriptRole } from '@goondocks/myco-shared/member-protocol';
export type { WireKind } from '@goondocks/myco-shared/member-protocol';

export interface MemberEnvelope {
  eventId: string;
  sessionId: string;
  kind: WireKind;
  createdAt: number;
  channel: OutboundChannel;
  producer: { adapter: string; version: string };
  payload: Record<string, unknown>;
}

/** Where the bytes of a blob-referenced field live until the drain uploads them. */
export interface BlobSource {
  path: string;
  sha256: string;
  mediaType: string;
  size: number;
  /** Original file bytes available to reconstruct a staged object after local corruption. */
  recovery?: { path: string; offset?: number };
  /** Retained legacy staging consulted while the destination owns the primary payload path. */
  migrationSource?: { path: string; retiredPath: string };
}

/** One event ready for the spool: the wire envelope plus its blob source, when the payload references one. */
export interface OutboundEvent {
  /** Only the appending hook can supply HEAD. Delivery seals an unobserved end bare. */
  gitObservation?: 'pending' | import('./git-facts.js').GitObservation;
  envelope: MemberEnvelope;
  blobSource?: BlobSource;
}

/** Writes bytes somewhere the drain can read them back and returns the reference; the member spool supplies this. */
export interface BlobStager {
  (bytes: Uint8Array, mediaType: string): BlobSource;
  readonly mycoHome?: string;
}

/** How an event reaches the Deployment. `import` marks bytes that already existed on this machine's disk (#1148); the Deployment reads them beside live work, never ahead of it, and schedules no title for a session that ended weeks ago. */
export const OUTBOUND_CHANNELS = ['cli', 'import'] as const;
export type OutboundChannel = (typeof OUTBOUND_CHANNELS)[number];

export interface EnvelopeContext {
  /** The manifest name of the symbiont driving the hook (`producer.adapter`). */
  agent: string;
  sessionId: string;
  stage: BlobStager;
  now?: () => number;
  version?: string;
  /** How these events reach the Deployment; `cli` where a caller names none. */
  channel?: OutboundChannel;
  /** The producer every envelope names, where a caller fixes one rather than naming this build's. */
  producer?: { adapter: string; version: string };
}

export const TEXT_MEDIA_TYPE = 'text/plain; charset=utf-8';
export const JSON_MEDIA_TYPE = 'application/json';

/** Server-side string bounds the builders truncate to (pinned against the worker catalogue by `tests/member/protocol-pins.test.ts`). */
export const BOUNDS = {
  agent: 64, branch: 256, projectName: 200, originPath: 1024, parentReason: 64, toolName: 64, output: 4096, errorMessage: 4096,
  agentType: 64, trigger: 64, message: 4096, level: 64, threadLabel: 256, title: 256,
  description: 4096, fileItem: 1024, tagItem: 64, sessionTitle: 256, sessionSummary: 4096,
} as const;
const MAX_PLAN_TAGS = 32;

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

/** A fresh time-ordered id. */
export function mintId(): string {
  return Bun.randomUUIDv7();
}

const NAMESPACE_BYTES = Buffer.from(MEMBER_ID_NAMESPACE.replace(/-/g, ''), 'hex');

/** UUIDv5 over the member namespace of the NUL-joined parts. */
export function deriveId(...parts: string[]): string {
  const hash = crypto.createHash('sha1');
  hash.update(NAMESPACE_BYTES);
  hash.update(parts.join('\0'));
  const bytes = hash.digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const subagentIdFor = (sessionId: string, agentId: string): string => canonicalSubagentId(deriveId, sessionId, agentId);
export const planKeyForPath = (projectId: string, planPath: string): string => deriveId('plan', projectId, planPath);
export const planKeyForTag = (sessionId: string, tag: string, position: number): string => deriveId('plan-tag', sessionId, tag, String(position));
/** A plan a person pasted inside a tag envelope in a prompt, keyed by the prompt and tag occurrence: the Deployment's parse counts positions over assistant text only, so this key never meets one it derives. */
export const planKeyForPromptTag = (sessionId: string, tag: string, promptId: string, occurrence = 0): string =>
  promptPlanKey(deriveId, sessionId, tag, promptId, occurrence);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** An absolute path with the user's home prefix replaced by `~`. */
export function homeRelativePath(p: string): string {
  const home = resolveHomeDir();
  if (p === home) return '~';
  if (p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
  return p;
}

const trunc = (ctx: EnvelopeContext, value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length > 0 ? boundedCapture(ctx.stage.mycoHome, value, max) : undefined;


/** True when the value's JSON serialization — the size the server measures — fits under the inline ceiling. */
export function fitsInline(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value ?? null), 'utf-8') <= MEMBER_INLINE_TEXT_MAX_BYTES;
}

/** The inline field, or the blob reference when the text's serialized size exceeds the inline ceiling. */
function inlineOrBlob(ctx: EnvelopeContext, field: string, text: string): { fields: Record<string, unknown>; blobSource?: BlobSource } {
  if (fitsInline(text)) return { fields: { [field]: text } };
  const source = ctx.stage(Buffer.from(text, 'utf-8'), TEXT_MEDIA_TYPE);
  return { fields: { blob: source.sha256 }, blobSource: source };
}

/** The inline JSON field, or the blob reference when its serialization exceeds the inline ceiling. */
function inlineJsonOrBlob(ctx: EnvelopeContext, field: string, value: unknown): { fields: Record<string, unknown>; blobSource?: BlobSource } {
  if (fitsInline(value)) return { fields: { [field]: value ?? null } };
  const source = ctx.stage(Buffer.from(JSON.stringify(value ?? null), 'utf-8'), JSON_MEDIA_TYPE);
  return { fields: { blob: source.sha256 }, blobSource: source };
}

/** An open JSON value bounded by its serialized size; over the ceiling it is replaced by a size marker. */
function boundedJson(value: unknown): unknown {
  return fitsInline(value) ? value : { truncated: true, bytes: Buffer.byteLength(JSON.stringify(value ?? null), 'utf-8') };
}

function compact(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) if (v !== undefined) out[k] = v;
  return out;
}

/** Anything outside the server's producer grammar (`[A-Za-z0-9._-]`), and the bound it holds them to. */
const PRODUCER_UNSAFE = /[^A-Za-z0-9._-]/g;
const PRODUCER_MAX_CHARS = 64;

/**
 * A producer identifier the server will accept.
 *
 * The member produces both of these values, so it owns making them conform. A
 * dev build's version carries semver build metadata —
 * `0.0.0-dev+1.4.8-6-ge1c936ce-dirty` — whose `+` is outside the grammar, and
 * the server's refusal is TERMINAL: the event is dropped, not retried, and
 * only a `refused.jsonl` line survives it. Losing capture over the spelling of
 * a provenance string is the wrong trade, so anything outside the class
 * becomes `-` and the result is cut to the bound. The value stays legible —
 * `0.0.0-dev-1.4.8-6-ge1c936ce-dirty` still names the build.
 */
export function producerIdentifier(value: string): string {
  const normalized = value.replace(PRODUCER_UNSAFE, '-').slice(0, PRODUCER_MAX_CHARS);
  return normalized.length > 0 ? normalized : 'unknown';
}

function envelope(ctx: EnvelopeContext, kind: WireKind, payload: Record<string, unknown>, blobSource?: BlobSource): OutboundEvent {
  const env: MemberEnvelope = {
    eventId: mintId(),
    sessionId: ctx.sessionId,
    kind,
    createdAt: (ctx.now ?? Date.now)(),
    channel: ctx.channel ?? 'cli',
    producer: ctx.producer ?? { adapter: producerIdentifier(ctx.agent), version: producerIdentifier(ctx.version ?? getPluginVersion()) },
    payload: compact(payload),
  };
  return blobSource ? { envelope: env, blobSource } : { envelope: env };
}

/** Hook-rule origins map onto the wire's: `human` is the wire's `user`; the others keep their name. */
export function wireOrigin(origin: PromptOrigin | undefined): WirePromptOrigin {
  return origin === undefined || origin === 'human' ? 'user' : origin;
}

/** A tool's output as text: a string as it is, a structured result as compact JSON, nothing for an absent one. */
export function toolOutputText(output: unknown): string | undefined {
  if (output === undefined || output === null) return undefined;
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function toolCallPayload(ctx: EnvelopeContext, input: NormalizedHookInput, opts: { promptId?: string; toolCallId?: string; success: boolean }) {
  const toolName = trunc(ctx, input.toolName, BOUNDS.toolName) ?? 'unknown';
  const toolInput = maskedValue(input.toolInput, memberMask(ctx.stage.mycoHome));
  const spilled = inlineJsonOrBlob(ctx, 'input', toolInput);
  // Whose call it is, the Deployment says. What one of these names answered is cut below, so its evidence is taken first.
  const call = opts.success ? namedCall(toolName, toolInput) : null;
  const mycoResult = call
    ? extractMycoActivity(/myco_[a-z]+$/.exec(call.name)?.[0], call.input, { output: input.toolOutput })?.result : undefined;
  const output = toolOutputText(input.toolOutput);
  return {
    payload: {
      toolCallId: opts.toolCallId ?? (input.toolKey === undefined ? mintId()
        : canonicalRecordId(deriveId, { kind: 'tool-call', sessionId: ctx.sessionId, source: { key: input.toolKey, block: 0 } })),
      ...(input.childId && { nested: true }),
      promptId: opts.promptId,
      toolName,
      ...spilled.fields,
      output: output === undefined ? undefined : boundedCapture(ctx.stage.mycoHome, output, TOOL_OUTPUT_CAPTURE_CHARS),
      success: opts.success,
      mycoResult,
      filesAffected: filesNamedByToolInput(toolInput),
    },
    blobSource: spilled.blobSource,
  };
}

// ---------------------------------------------------------------------------
// Builders — one per kind
// ---------------------------------------------------------------------------

export function sessionStartEvent(ctx: EnvelopeContext, facts: {
  branch?: string; headSha?: string; startedAt?: number; originPath?: string; projectName?: string; parentSessionId?: string; parentReason?: string;
  launchParentSessionId?: string; startedWith?: string[];
}): OutboundEvent {
  return envelope(ctx, 'session.start', {
    agent: trunc(ctx, ctx.agent, BOUNDS.agent),
    branch: trunc(ctx, facts.branch, BOUNDS.branch),
    headSha: facts.headSha,
    startedAt: facts.startedAt,
    projectName: trunc(ctx, facts.projectName, BOUNDS.projectName),
    originPath: facts.originPath === undefined ? undefined : trunc(ctx, homeRelativePath(facts.originPath), BOUNDS.originPath),
    parentSessionId: facts.parentSessionId,
    parentReason: trunc(ctx, facts.parentReason, BOUNDS.parentReason),
    launchParentSessionId: facts.launchParentSessionId,
    startedWith: facts.startedWith,
  });
}

/** A session's end. `title` and `summary` are carried by an import alone: the Deployment stores them only from the import channel. */
export function sessionEndEvent(ctx: EnvelopeContext, facts: { endedAt?: number; branch?: string; headSha?: string; dirty?: boolean; title?: string; summary?: string } = {}): OutboundEvent {
  return envelope(ctx, 'session.end', {
    endedAt: facts.endedAt ?? (ctx.now ?? Date.now)(),
    branch: trunc(ctx, facts.branch, BOUNDS.branch),
    headSha: facts.headSha,
    dirty: facts.headSha === undefined ? undefined : facts.dirty,
    title: trunc(ctx, facts.title, BOUNDS.sessionTitle),
    summary: trunc(ctx, facts.summary, BOUNDS.sessionSummary),
  });
}

/** An import's title for a session whose lifecycle it leaves alone: a `session.end` naming no instant, which the Deployment reads as the title alone. */
export function sessionTitleEvent(ctx: EnvelopeContext, facts: { title: string; summary?: string }): OutboundEvent {
  return envelope(ctx, 'session.end', { title: trunc(ctx, facts.title, BOUNDS.sessionTitle), summary: trunc(ctx, facts.summary, BOUNDS.sessionSummary) });
}

export function promptEvent(ctx: EnvelopeContext, facts: {
  promptId: string; text: string; origin?: PromptOrigin; parentPromptId?: string; threadId?: string; threadLabel?: string;
}): OutboundEvent {
  const spilled = inlineOrBlob(ctx, 'text', facts.text);
  return envelope(ctx, 'prompt', {
    promptId: facts.promptId,
    ...spilled.fields,
    origin: wireOrigin(facts.origin),
    parentPromptId: facts.parentPromptId,
    threadId: facts.threadId,
    threadLabel: trunc(ctx, facts.threadLabel, BOUNDS.threadLabel),
  }, spilled.blobSource);
}

export function toolUseEvent(ctx: EnvelopeContext, input: NormalizedHookInput, opts: { promptId?: string; toolCallId?: string } = {}): OutboundEvent {
  const { payload, blobSource } = toolCallPayload(ctx, input, { ...opts, success: true });
  return envelope(ctx, 'tool.use', payload, blobSource);
}

export function toolFailureEvent(ctx: EnvelopeContext, input: NormalizedHookInput, opts: { promptId?: string; toolCallId?: string } = {}): OutboundEvent {
  const { payload, blobSource } = toolCallPayload(ctx, input, { ...opts, success: false });
  const error = input.toolError ?? input.raw.error;
  const errorMessage = typeof error === 'string' ? error : error === undefined ? 'tool failed' : JSON.stringify(error);
  return envelope(ctx, 'tool.failure', { ...payload, errorMessage: boundedCapture(ctx.stage.mycoHome, errorMessage, BOUNDS.errorMessage) || 'tool failed', resultReason: 'reported' }, blobSource);
}

/** A completion hook may carry either a successful call or its declared error. */
export function toolCompletionEvent(ctx: EnvelopeContext, input: NormalizedHookInput, opts: { promptId?: string; toolCallId?: string } = {}): OutboundEvent {
  return typeof input.toolError === 'string' && input.toolError.length > 0
    ? toolFailureEvent(ctx, input, opts) : toolUseEvent(ctx, input, opts);
}

export function responseEvent(ctx: EnvelopeContext, facts: { text: string; promptId?: string; responseId?: string }): OutboundEvent {
  const spilled = inlineOrBlob(ctx, 'text', facts.text);
  return envelope(ctx, 'response', {
    responseId: facts.responseId ?? mintId(),
    promptId: facts.promptId,
    ...spilled.fields,
  }, spilled.blobSource);
}

/** A harness without delegation ids identifies its sub-agent by type. Only the label is masked and bounded. */
export function subagentIdentity(ctx: EnvelopeContext, input: NormalizedHookInput) {
  const id = input.delegationId ?? input.raw.agent_id;
  const type = input.delegationType ?? input.raw.agent_type;
  const original = typeof id === 'string' && id.length > 0 ? id : typeof type === 'string' && type.length > 0 ? type : 'unknown';
  return { subagentId: subagentIdFor(ctx.sessionId, original), agentType: trunc(ctx, type, BOUNDS.agentType) };
}

export function subagentStartEvent(ctx: EnvelopeContext, input: NormalizedHookInput, opts: { parentPromptId?: string; identity?: ReturnType<typeof subagentIdentity> } = {}): OutboundEvent {
  return envelope(ctx, 'subagent.start', { ...opts.identity ?? subagentIdentity(ctx, input), parentPromptId: opts.parentPromptId });
}

export function subagentStopEvent(ctx: EnvelopeContext, input: NormalizedHookInput, opts: { parentPromptId?: string } = {}): OutboundEvent {
  return envelope(ctx, 'subagent.stop', { ...subagentIdentity(ctx, input), parentPromptId: opts.parentPromptId });
}

/** A turn's start or end, timed by the envelope's own `createdAt`. */
export function turnEvent(ctx: EnvelopeContext, opts: { phase: TurnPhase; promptId?: string; branch?: string; headSha?: string; dirty?: boolean }): OutboundEvent {
  return envelope(ctx, TURN_KIND, {
    phase: opts.phase, promptId: opts.promptId, branch: trunc(ctx, opts.branch, BOUNDS.branch), headSha: opts.headSha, dirty: opts.dirty,
  });
}

/**
 * That this hook rendered a cached context answer into its prompt: the receipt and answer rows the Deployment wrote for
 * it, and the prompt it reached, or why that prompt has no name. An advertised kind: build it only for a Deployment
 * that names the `prompt-identity` feature.
 */
export function contextDeliveredEvent(ctx: EnvelopeContext, facts: { receiptId?: string; answerId?: string; sessionRecord?: DeliveredSessionRecord; renderedIn?: string; renderedScheme?: PromptIdScheme; renderedToolCallKey?: string; renderedScopeReason?: PromptScopeReason }): OutboundEvent {
  return envelope(ctx, CONTEXT_DELIVERED_KIND, { ...facts });
}

export function compactionEvent(ctx: EnvelopeContext, phase: 'pre' | 'post', input: NormalizedHookInput): OutboundEvent {
  const summary = typeof input.raw.compact_summary === 'string' && input.raw.compact_summary.length > 0 ? input.raw.compact_summary : undefined;
  const spilled = summary === undefined ? { fields: {} } : inlineOrBlob(ctx, 'summary', summary);
  return envelope(ctx, phase === 'pre' ? 'compaction.pre' : 'compaction.post', {
    trigger: trunc(ctx, input.raw.trigger, BOUNDS.trigger),
    ...spilled.fields,
  }, spilled.blobSource);
}

/** The first non-empty string among the named keys. */
function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const v = record[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

export function stopFailureEvent(ctx: EnvelopeContext, input: NormalizedHookInput): OutboundEvent {
  return envelope(ctx, 'stop.failure', {
    message: trunc(ctx, firstString(input.raw, ['error', 'message']), BOUNDS.message),
    data: boundedJson({ error: input.raw.error, error_details: input.raw.error_details }),
  });
}

export function taskCompletedEvent(ctx: EnvelopeContext, input: NormalizedHookInput): OutboundEvent {
  return envelope(ctx, 'task.completed', {
    message: trunc(ctx, firstString(input.raw, ['task_subject', 'message']), BOUNDS.message),
    data: boundedJson({ task_id: input.raw.task_id, task_subject: input.raw.task_subject, task_description: input.raw.task_description }),
  });
}

/** The raw hook payload without the identity fields every hook carries. */
function dataOf(input: NormalizedHookInput): Record<string, unknown> {
  const { session_id, transcript_path, cwd, hook_event_name, ...rest } = input.raw;
  void session_id; void transcript_path; void cwd; void hook_event_name;
  return rest;
}

export function notificationEvent(ctx: EnvelopeContext, input: NormalizedHookInput): OutboundEvent {
  const message = firstString(input.raw, ['message', 'notification', 'title', 'text']) ?? JSON.stringify(dataOf(input));
  return envelope(ctx, 'notification', {
    message: boundedCapture(ctx.stage.mycoHome, message, BOUNDS.message),
    level: trunc(ctx, firstString(input.raw, ['level', 'severity', 'notification_type']), BOUNDS.level),
    data: boundedJson(dataOf(input)),
  });
}

export function errorEvent(ctx: EnvelopeContext, input: NormalizedHookInput): OutboundEvent {
  const message = firstString(input.raw, ['message', 'error', 'title']) ?? JSON.stringify(dataOf(input));
  return envelope(ctx, 'error', {
    message: boundedCapture(ctx.stage.mycoHome, message, BOUNDS.message),
    level: trunc(ctx, firstString(input.raw, ['level', 'severity', 'code']), BOUNDS.level),
    data: boundedJson(dataOf(input)),
  });
}

export function planEvent(ctx: EnvelopeContext, facts: {
  planKey: string; content: string; title?: string; status?: PlanStatus; originPath?: string; tags?: string[]; promptId?: string;
}): OutboundEvent {
  const spilled = inlineOrBlob(ctx, 'content', facts.content);
  return envelope(ctx, 'plan', {
    planKey: facts.planKey,
    promptId: facts.promptId,
    title: trunc(ctx, facts.title, BOUNDS.title),
    ...spilled.fields,
    status: facts.status,
    originPath: facts.originPath === undefined ? undefined : trunc(ctx, homeRelativePath(facts.originPath), BOUNDS.originPath),
    tags: facts.tags?.slice(0, MAX_PLAN_TAGS).map((t) => boundedCapture(ctx.stage.mycoHome, t, BOUNDS.tagItem)),
  }, spilled.blobSource);
}

/** An attachment whose bytes are already staged (an image decoded from a transcript, a file on disk). */
export function attachmentEvent(ctx: EnvelopeContext, facts: {
  blobSource: BlobSource; attachmentId?: string; promptId?: string; description?: string; originPath?: string;
}): OutboundEvent {
  return envelope(ctx, 'attachment', {
    attachmentId: facts.attachmentId ?? mintId(),
    promptId: facts.promptId,
    blob: facts.blobSource.sha256,
    description: trunc(ctx, facts.description, BOUNDS.description),
    originPath: facts.originPath === undefined ? undefined : trunc(ctx, homeRelativePath(facts.originPath), BOUNDS.originPath),
  }, facts.blobSource);
}

/** One slice of a transcript: the bytes are read from the transcript file itself at drain time. */
export function transcriptSegmentEvent(ctx: EnvelopeContext, facts: {
  transcriptId: string; baseOffset: number; blobSource: BlobSource; originPath?: string; headHash?: string; role?: TranscriptRole;
}): OutboundEvent {
  if (facts.blobSource.size < 1) throw new Error('transcriptSegmentEvent: a segment carries at least one byte');
  return envelope(ctx, 'transcript.segment', {
    transcriptId: facts.transcriptId,
    baseOffset: facts.baseOffset,
    length: facts.blobSource.size,
    blob: facts.blobSource.sha256,
    originPath: facts.originPath === undefined ? undefined : trunc(ctx, homeRelativePath(facts.originPath), BOUNDS.originPath),
    agent: trunc(ctx, ctx.agent, BOUNDS.agent),
    role: facts.role,
    // The digest of the file's first bytes. Until it is sent the Deployment's
    // integrity gate has nothing to compare, and a file truncated and rewritten
    // in place keeps its path and inode and so keeps its identity: its bytes
    // would be appended to the record of the file it replaced.
    headHash: facts.headHash,
  }, facts.blobSource);
}

/** The SHA-256 the blob route keys on. */
export { sha256 as blobKeyOf };
