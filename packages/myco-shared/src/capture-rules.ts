import type { CaptureRule } from './capture-rule-schema.js';
import { getAtPath } from './dot-path.js';
import { ANY_AGENT_RULES_HARNESS } from './any-agent-rules.generated.js';
import type { PromptIdentityDeclaration } from './prompt-identity.js';
import type { RecordIdentityDeclaration } from './record-identity.js';
import type { ToolResultDeclaration } from './tool-result.js';
import type { CompletedTool, TranscriptEvidence } from './transcript-evidence.js';

/** Claude Code's camelCase id names the conversation that owns the record. */
export function claudeRecordBelongsToSession(record: Record<string, unknown>, sessionId: string): boolean {
  return typeof record.sessionId !== 'string' || record.sessionId === '' || record.sessionId === sessionId;
}

export interface CaptureRuleBundle {
  subagentTranscripts?: string;
  name: string;
  rules: readonly CaptureRule[];
  displayEnvelopeTags?: readonly string[];
  /** The tags whose envelopes in a reply hold a plan, from its manifest's `capture.planTags`. */
  planTags?: readonly string[];
  /** Tags of system-notification envelopes this harness declares. Absent means it declares none. */
  notificationEnvelopes?: readonly string[];
  /** What this harness's notification envelopes say, from its manifest's `capture.notificationNotices`. */
  notificationNotices?: readonly NotificationNoticeDeclaration[];
  transcriptTimestamps?: 'recorded' | 'synthetic';
  /** How the agent's prompts are named, from its manifest's `promptIdentity`. */
  promptIdentity: PromptIdentityDeclaration;
  recordIdentity?: RecordIdentityDeclaration;
  toolResult?: ToolResultDeclaration;
  transcriptEvidence?: TranscriptEvidence;
  /** Script calls with separate completion records for the calls they ran. */
  scriptTools?: readonly string[];
  completedTools?: readonly CompletedTool[];
  fileTools?: readonly { tool: string; pathField: string; mutates?: boolean; extract?: 'patch' }[];
}

/** What rule evaluation reads of a bundle. */
export type RuleSource = Pick<CaptureRuleBundle, 'name' | 'rules'>;

/** The prompt identity an agent declares, or undefined for an agent no manifest names. */
export function promptIdentityOf(bundles: readonly CaptureRuleBundle[], agent: string | null): PromptIdentityDeclaration | undefined {
  return bundles.find((bundle) => bundle.name === agent)?.promptIdentity;
}

export function sourceTimestampsRecorded(bundles: readonly CaptureRuleBundle[], agent: string | null): boolean {
  return bundles.find(bundle => bundle.name === agent)?.transcriptTimestamps !== 'synthetic';
}

/** The notification envelopes `agent` declares, or none when it declares none or no manifest names it. */
export function notificationEnvelopes(bundles: readonly CaptureRuleBundle[], agent: string | null): readonly string[] {
  if (agent === null || agent === '') return [];
  return bundles.find((bundle) => bundle.name === agent)?.notificationEnvelopes ?? [];
}

export interface NotificationNoticeDeclaration { envelope: string; line: string; kind: 'background_command'; pattern: string }
/** What finished, as a prompt records it at capture: what ran and, when its harness said, the exit code. */
export interface PromptNotice { kind: 'background_command'; description: string; exitCode: number | null }
/** Characters a notice's description keeps. */
export const NOTICE_DESCRIPTION_CHARS = 160;
/** UTF-8 bytes a notice's JSON may take, escaping and fixed fields included: the producer clips to it and admission checks it. */
export const NOTICE_JSON_BYTES = 512;
/** Characters of a declared line element a notice reads; a longer line records no notice. */
const NOTICE_LINE_CHARS = 2_048;

/** The text of `<line>…</line>` inside the closed `<envelope …>…</envelope>` the prompt opens with, by one forward scan; null when malformed. */
function noticeLine(text: string, envelope: string, line: string): string | null {
  const body = text.trimStart();
  if (!envelopeTagAtStart(body, [envelope])) return null;
  const opened = body.indexOf('>') + 1;
  if (opened === 0 || body[opened - 2] === '/') return null;
  const closed = body.indexOf(`</${envelope}>`, opened);
  if (closed < 0) return null;
  const start = body.indexOf(`<${line}>`, opened);
  if (start < 0 || start >= closed) return null;
  const from = start + line.length + 2;
  const end = body.indexOf(`</${line}>`, from);
  if (end < 0 || end > closed || end - from > NOTICE_LINE_CHARS) return null;
  return body.slice(from, end).replace(/\s+/g, ' ').trim();
}

const noticeBytes = (notice: PromptNotice): number => new TextEncoder().encode(JSON.stringify(notice)).byteLength;

/**
 * The notice a prompt carries: the first declaration of `agent` whose closed envelope the prompt opens with and whose
 * line element inside it its pattern matches. The description is clipped at a code point boundary until the notice's
 * JSON fits `NOTICE_JSON_BYTES`; null for any other prompt, or when no description fits.
 */
export function promptNotice(bundles: readonly CaptureRuleBundle[], agent: string | null, text: string): PromptNotice | null {
  const declared = bundles.find((bundle) => bundle.name === agent)?.notificationNotices ?? [];
  for (const declaration of declared) {
    const line = noticeLine(text, declaration.envelope, declaration.line);
    const groups = line === null ? undefined : new RegExp(declaration.pattern).exec(line)?.groups;
    const points = Array.from(groups?.description?.trim() ?? '');
    const exitCode = groups?.exitCode === undefined ? null : Number(groups.exitCode);
    const notice: PromptNotice = { kind: declaration.kind, description: '', exitCode: Number.isSafeInteger(exitCode) ? exitCode : null };
    let kept = 0;
    for (let length = 0; kept < points.length && length + points[kept]!.length <= NOTICE_DESCRIPTION_CHARS; kept++) length += points[kept]!.length;
    for (; kept > 0; kept--) {
      notice.description = points.slice(0, kept).join('').trimEnd();
      if (notice.description !== '' && noticeBytes(notice) <= NOTICE_JSON_BYTES) return notice;
    }
  }
  return null;
}

/** A prompt that is one complete system-notification envelope its harness declares, with nothing after the closing tag. */
export function isHarnessSystemNotification(bundles: readonly CaptureRuleBundle[], agent: string | null, text: string): boolean {
  const tags = notificationEnvelopes(bundles, agent);
  return tags.length > 0 && isCompleteEnvelope(text, tags);
}

/** The whole prompt is one envelope of a declared tag: its opening tag through the matching close, or one empty tag, and nothing else. */
function isCompleteEnvelope(text: string, tags: readonly string[]): boolean {
  const body = text.trim();
  return tags.some((tag) => {
    const name = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const open = `<${name}(?:\\s[^>]*)?>`;
    return new RegExp(`^${open}[\\s\\S]*</${name}>$`).test(body) || new RegExp(`^<${name}(?:\\s[^>]*)?/>$`).test(body);
  });
}

export function envelopeTagAtStart(prompt: string, tags: readonly string[]): boolean {
  const s = prompt.trimStart();
  for (const tag of tags) {
    if (!s.startsWith('<' + tag)) continue;
    const next = s.charAt(tag.length + 1);
    if (next === '>' || next === '/' || next === '' || /\s/.test(next)) return true;
  }
  return false;
}
const ENCLOSING_ENVELOPE = /^<([A-Za-z][\w.-]*)(\s[^>]*)?>[\s\S]*<\/\1>$|^<([A-Za-z][\w.-]*)(\s[^>]*)?\/>$/;

export function isEnclosingEnvelope(prompt: string): boolean {
  return ENCLOSING_ENVELOPE.test(prompt.trim());
}

const ENVELOPE_OPENING = /^<([A-Za-z_][\w.:-]*)(\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/;

/** A complete outer element carries presentation metadata; its name and attributes assign no origin. */
export function promptEnvelope(prompt: string): { text: string; envelope: { name: string; attributes: string } } | null {
  const body = prompt.trim();
  const opening = ENVELOPE_OPENING.exec(body);
  if (opening === null) return null;
  const [token, name, attributes = ''] = opening;
  if (token.endsWith('/>')) return token.length === body.length ? { text: '', envelope: { name: name!, attributes: attributes.replace(/\/\s*$/, '').trim() } } : null;
  const escaped = name!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokens = new RegExp(`<(/?)${escaped}(?=[\\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>`, 'g');
  tokens.lastIndex = token.length;
  let depth = 1;
  for (let next = tokens.exec(body); next !== null; next = tokens.exec(body)) {
    if (next[1] === '/') depth--;
    else if (!next[0].endsWith('/>')) depth++;
    if (depth === 0) return tokens.lastIndex === body.length
      ? { text: body.slice(token.length, next.index).trim(), envelope: { name: name!, attributes: attributes.trim() } } : null;
  }
  return null;
}

/** The sender named in an envelope's opening attributes. */
export function envelopeSender(attributes: string): string | undefined {
  const assignments = /(?:^|\s+)([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const [, name, doubleQuoted, singleQuoted] of attributes.matchAll(assignments)) {
    if (name === 'from') return doubleQuoted ?? singleQuoted;
  }
  return undefined;
}

/** A clipped prompt preview can still hold its sender envelope's opening. */
export function agentMessagePreview(preview: string, clipped: boolean): string {
  const outer = promptEnvelope(preview);
  if (outer !== null && envelopeSender(outer.envelope.attributes) !== undefined) return outer.text;
  if (!clipped) return preview;
  const trimmed = preview.trimStart();
  const opening = ENVELOPE_OPENING.exec(trimmed);
  if (opening === null) return trimmed.startsWith('<') ? '' : preview;
  return envelopeSender(opening[2] ?? '') === undefined ? preview : trimmed.slice(opening[0].length);
}
export interface UserPromptRuleContext {
  prompt: string;
  transcriptPath?: string;
  transcriptMeta?: Record<string, unknown>;
  record?: Record<string, unknown>;
}

export interface SessionStartRuleContext {
  transcriptPath?: string;
  transcriptMeta?: Record<string, unknown>;
}

export type PromptOrigin = 'human' | 'system' | 'agent_dispatch' | 'hook_injected';

export type UserPromptDecision =
  | { action: 'pass'; prompt: string; origin?: PromptOrigin; opensTurn?: boolean }
  | { action: 'rewrite'; prompt: string; reason?: string; origin?: PromptOrigin; opensTurn?: boolean }
  | { action: 'drop'; reason?: string };

export type SessionStartDecision =
  | { action: 'pass' }
  | { action: 'drop'; reason?: string };

const AGENT_MESSAGE_RULE: CaptureRule = {
  event: 'user_prompt', scope: 'any_agent', when: { prompt_envelope_has_sender: true },
  action: 'classify', set_origin: 'agent_dispatch', trim: true,
};
const unknownEnvelopeRule = (rule: CaptureRule) => rule.when.prompt_is_enclosing_envelope === true
  && Object.keys(rule.when).length === 1;

export function evaluatePromptRules(bundles: readonly RuleSource[], detectedAgent: string, ctx: UserPromptRuleContext): UserPromptDecision {
  const rule = matchingPromptRule(bundles, detectedAgent, ctx);
  if (rule === undefined) return { action: 'pass', prompt: ctx.prompt };
  const decision = applyAction(rule, ctx);
  return decision.action === 'drop' || rule.opens_turn === undefined ? decision : { ...decision, opensTurn: rule.opens_turn };
}

/** What the envelope itself establishes about the record's origin. */
export function recordedEnvelopeOrigin(bundles: readonly RuleSource[], detectedAgent: string, ctx: UserPromptRuleContext): 'agent_dispatch' | 'system' | undefined {
  const rule = matchingPromptRule(bundles, detectedAgent, ctx);
  if (rule?.set_origin === 'agent_dispatch') return 'agent_dispatch';
  if (rule === undefined ? isEnclosingEnvelope(ctx.prompt)
    : rule.set_origin === 'system' && (unknownEnvelopeRule(rule)
      || (rule.when.prompt_envelope_tag_in !== undefined && whenMatches(AGENT_MESSAGE_RULE, ctx)))) return 'system';
  return undefined;
}

function matchingPromptRule(bundles: readonly RuleSource[], detectedAgent: string, ctx: UserPromptRuleContext): CaptureRule | undefined {
  let unknownEnvelope: CaptureRule | undefined;
  for (const bundle of bundles) {
    for (const rule of bundle.rules) {
      if (rule.event !== 'user_prompt' || !scopePermits(rule, bundle.name, detectedAgent) || !whenMatches(rule, ctx)) continue;
      if (!unknownEnvelopeRule(rule)) return rule;
      unknownEnvelope ??= rule;
    }
  }
  return whenMatches(AGENT_MESSAGE_RULE, ctx) ? AGENT_MESSAGE_RULE : unknownEnvelope;
}

export function evaluateStartRules(bundles: readonly RuleSource[], detectedAgent: string, ctx: SessionStartRuleContext): SessionStartDecision {
  const promptCtx: UserPromptRuleContext = { prompt: '', transcriptPath: ctx.transcriptPath, transcriptMeta: ctx.transcriptMeta };
  for (const bundle of bundles) {
    for (const rule of bundle.rules) {
      if (rule.event !== 'session_start' || !scopePermits(rule, bundle.name, detectedAgent) || !whenMatches(rule, promptCtx)) continue;
      if (rule.action === 'drop') return { action: 'drop', reason: rule.reason };
    }
  }
  return { action: 'pass' };
}

function scopePermits(rule: CaptureRule, owningAgent: string, detectedAgent: string): boolean {
  if (owningAgent === detectedAgent) return true;
  if (rule.scope !== 'any_agent') return false;
  // A rule scoped `any_agent` also applies to the hooks of the harness whose manifest declares `capture.anyAgentRules`.
  return detectedAgent === ANY_AGENT_RULES_HARNESS;
}

function whenMatches(rule: CaptureRule, ctx: UserPromptRuleContext): boolean {
  const {
    prompt_starts_with,
    prompt_contains,
    transcript_path_missing,
    transcript_meta_field_exists,
    transcript_meta_field_equals,
    record_field_equals,
    prompt_envelope_tag_in,
    prompt_envelope_has_sender,
    prompt_is_enclosing_envelope,
  } = rule.when;
  const hasAnyCondition =
    prompt_starts_with !== undefined ||
    prompt_contains !== undefined ||
    transcript_path_missing !== undefined ||
    transcript_meta_field_exists !== undefined ||
    transcript_meta_field_equals !== undefined ||
    record_field_equals !== undefined ||
    prompt_envelope_tag_in !== undefined ||
    prompt_envelope_has_sender !== undefined ||
    prompt_is_enclosing_envelope !== undefined;
  if (!hasAnyCondition) return false;

  if (prompt_starts_with && !ctx.prompt.startsWith(prompt_starts_with)) return false;
  if (prompt_contains && !ctx.prompt.includes(prompt_contains)) return false;

  if (transcript_path_missing !== undefined) {
    const missing = !ctx.transcriptPath || ctx.transcriptPath.length === 0;
    if (transcript_path_missing && !missing) return false;
    if (!transcript_path_missing && missing) return false;
  }

  if (transcript_meta_field_exists !== undefined) {
    if (!ctx.transcriptMeta) return false;
    if (!getAtPath(ctx.transcriptMeta, transcript_meta_field_exists)) return false;
  }

  if (transcript_meta_field_equals !== undefined) {
    if (!ctx.transcriptMeta) return false;
    if (getAtPath(ctx.transcriptMeta, transcript_meta_field_equals.path) !== transcript_meta_field_equals.value) {
      return false;
    }
  }

  if (record_field_equals !== undefined) {
    if (!ctx.record) return false;
    if (getAtPath(ctx.record, record_field_equals.path) !== record_field_equals.value) {
      return false;
    }
  }

  if (prompt_envelope_tag_in !== undefined) {
    if (!envelopeTagAtStart(ctx.prompt, prompt_envelope_tag_in)) return false;
  }
  if (prompt_is_enclosing_envelope !== undefined) {
    if (prompt_is_enclosing_envelope !== isEnclosingEnvelope(ctx.prompt)) return false;
  }
  if (prompt_envelope_has_sender !== undefined) {
    const outer = ctx.prompt.trimStart().startsWith('<') ? promptEnvelope(ctx.prompt) : null;
    const hasSender = outer !== null && envelopeSender(outer.envelope.attributes) !== undefined;
    if (prompt_envelope_has_sender !== hasSender) return false;
  }

  return true;
}

function applyAction(rule: CaptureRule, ctx: UserPromptRuleContext): UserPromptDecision {
  if (rule.action === 'drop') {
    return { action: 'drop', reason: rule.reason };
  }
  if (rule.action === 'classify') {
    return { action: 'pass', prompt: ctx.prompt, origin: rule.set_origin };
  }
  if (rule.strip_envelope) {
    const stripped = stripEnvelope(ctx.prompt, rule.strip_envelope.open, rule.strip_envelope.close);
    if (stripped === null) {
      return { action: 'pass', prompt: ctx.prompt, origin: rule.set_origin };
    }
    return { action: 'rewrite', prompt: stripped, reason: rule.reason, origin: rule.set_origin };
  }
  const marker = rule.extract_after;
  if (!marker) return { action: 'pass', prompt: ctx.prompt, origin: rule.set_origin };
  const idx = ctx.prompt.indexOf(marker);
  if (idx === -1) return { action: 'pass', prompt: ctx.prompt, origin: rule.set_origin };
  const after = ctx.prompt.slice(idx + marker.length);
  const next = rule.trim ? after.trim() : after;
  if (!next) return { action: 'pass', prompt: ctx.prompt, origin: rule.set_origin };
  return { action: 'rewrite', prompt: next, reason: rule.reason, origin: rule.set_origin };
}
function stripEnvelope(prompt: string, open: string, close: string): string | null {
  if (!prompt.startsWith(open) || !prompt.endsWith(close)) return null;
  if (prompt.length < open.length + close.length) return null;
  const inner = prompt
    .slice(open.length, prompt.length - close.length)
    .replace(/^\s+/, '')
    .replace(/\s+$/, '');
  return inner.length > 0 ? inner : null;
}
