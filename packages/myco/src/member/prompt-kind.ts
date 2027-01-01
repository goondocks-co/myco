/**
 * Classify user prompts as initial / steering / interrupt by walking the
 * transcript under each symbiont's manifest-declared `capture.prompts` rules.
 */

import { getAtPath } from '../utils/dot-path.js';
import { evaluateUserPromptRules, type PromptOrigin } from '../hooks/capture-rules.js';
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import { extractCodexPromptText } from '../symbionts/parsers/codex-jsonl.js';
import type {
  CapturePrompts,
  MatchExpression,
  PromptShape,
  ResetBoundary,
} from '../symbionts/manifest-schema.js';

export const CLAUDE_INTERRUPT_MARKER = '[Request interrupted by user for tool use]';
export const CODEX_INTERRUPT_MARKER = '<turn_aborted>';

const UNINITIALIZED = Symbol('uninitialized');

export interface UserPromptRecord {
  /** Conversation-flow position: 'initial' | 'steering' | 'interrupt'. */
  kind: string;
  /**
   * Provenance of the prompt — orthogonal to `kind`. Default 'human'.
   * Set to 'system' / 'agent_dispatch' / 'hook_injected' by capture rules
   * matching transcript-synthesized envelopes (e.g. <task-notification>,
   * <subagent_notification>, <environment_context>, <skill>).
   */
  origin: PromptOrigin;
  text: string;
  /** The shape's dedupe identity (`<shape>:<dedupeBy value>`) when the shape declares one. */
  dedupeKey?: string;
}

export type { UserPromptRecord as PromptRecord };

/** Return a kind per user prompt seen in the transcript, in order. */
export function extractUserPromptKinds(
  agent: string,
  events: ReadonlyArray<Record<string, unknown>>,
  transcriptPath?: string,
): string[] {
  return extractUserPromptRecords(agent, events, transcriptPath).map((r) => r.kind);
}

export function extractUserPromptRecords(
  agent: string,
  events: ReadonlyArray<Record<string, unknown>>,
  transcriptPath?: string,
  transcriptMeta?: Record<string, unknown>,
): UserPromptRecord[] {
  const config = HOOK_CONFIG[agent]?.capturePrompts;
  if (!config) return [];
  return walkTranscript(config, agent, events, transcriptPath, transcriptMeta);
}

// ---------------------------------------------------------------------------
// Generic walker
// ---------------------------------------------------------------------------

/**
 * Walk transcript events and emit `{kind, text}` per user prompt. Kind is
 * position-only: `initial` when the walker considers the turn closed,
 * `steering` when mid-turn, `interrupt` on the configured marker prefix.
 */
function walkTranscript(
  config: CapturePrompts,
  agent: string,
  events: ReadonlyArray<Record<string, unknown>>,
  transcriptPath: string | undefined,
  transcriptMeta?: Record<string, unknown>,
): UserPromptRecord[] {
  const seenDedupe = new Set<string>();
  const records: UserPromptRecord[] = [];
  let priorTurnEnded = true;

  // Each reset-boundary with `changeOn` remembers its last seen value so
  // repeated matches with an unchanged value don't re-reset the walker.
  const changeOnState = new Map<ResetBoundary, unknown>();

  for (const event of events) {
    if (matchesAnyResetBoundary(config.resetBoundaries, event, changeOnState)) {
      priorTurnEnded = true;
      continue;
    }

    const shape = findMatchingShape(config.shapes, event);
    if (!shape) continue;

    let dedupeKey: string | undefined;
    if (shape.dedupeBy) {
      dedupeKey = toKey(shape.name ?? shape.match.type, getAtPath(event, shape.dedupeBy));
      if (seenDedupe.has(dedupeKey)) continue;
      seenDedupe.add(dedupeKey);
    }

    const rawText = extractText(event, shape);
    if (!rawText) continue;

    // Apply manifest capture.rules identically to the live hook path. A
    // synthetic transcriptPath is used when none was supplied so structural
    // rules keyed on `transcript_path_missing` don't mis-fire during mining.
    // `transcriptMeta` (the transcript's session_meta payload, when the
    // caller read it) makes `transcript_meta_*` rules fire at mining time
    // exactly as they do at hook time — without it every such rule was
    // structurally inert on this path (capture-rules requires meta present).
    // evaluateUserPromptRules now reads from the generated hook-config by
    // default — no loadManifests() call on the mining path either.
    const decision = evaluateUserPromptRules(
      agent,
      {
        prompt: rawText,
        transcriptPath: transcriptPath ?? '<transcript-walker>',
        transcriptMeta,
        // Raw record context: lets `record_field_equals` rules key on
        // record-level structural signals (e.g. Claude Code's
        // `isCompactSummary`) that never appear in the prompt text.
        record: event,
      },
    );
    if (decision.action === 'drop') continue;
    const text = decision.action === 'rewrite' ? decision.prompt : rawText;
    const origin: PromptOrigin = decision.origin ?? 'human';

    const kind = config.interruptMarker && text.startsWith(config.interruptMarker)
      ? 'interrupt'
      : priorTurnEnded
        ? 'initial'
        : 'steering';

    records.push(dedupeKey === undefined ? { kind, origin, text } : { kind, origin, text, dedupeKey });
    priorTurnEnded = false;
  }

  return records;
}

function findMatchingShape(
  shapes: ReadonlyArray<PromptShape>,
  event: Record<string, unknown>,
): PromptShape | undefined {
  for (const shape of shapes) {
    if (!matchExpression(shape.match, event)) continue;
    // Content-prefix guard: when a shape declares `textStartsWith`, its
    // structurally-identical siblings (e.g. lead prompts / command artifacts
    // that share every top-level field with a teammate-message) are excluded
    // by inspecting the resolved text. Falls through to the next shape so the
    // generic user_prompt shape still claims those entries.
    if (shape.textStartsWith && !extractText(event, shape).startsWith(shape.textStartsWith)) {
      continue;
    }
    return shape;
  }
  return undefined;
}

function matchesAnyResetBoundary(
  boundaries: ReadonlyArray<ResetBoundary>,
  event: Record<string, unknown>,
  state: Map<ResetBoundary, unknown>,
): boolean {
  for (const boundary of boundaries) {
    if (!matchExpression(boundary.match, event)) continue;
    if (!boundary.changeOn) return true;
    const value = getAtPath(event, boundary.changeOn);
    const prev = state.has(boundary) ? state.get(boundary) : UNINITIALIZED;
    state.set(boundary, value);
    if (value !== prev) return true;
  }
  return false;
}

function matchExpression(match: MatchExpression, event: Record<string, unknown>): boolean {
  if (event.type !== match.type) return false;
  if (match.hasField) {
    const v = getAtPath(event, match.hasField);
    if (v === undefined || v === null || v === '' || v === false) return false;
  }
  if (match.fieldEquals) {
    for (const [path, expected] of Object.entries(match.fieldEquals)) {
      if (getAtPath(event, path) !== expected) return false;
    }
  }
  if (match.fieldNotEquals) {
    for (const [path, forbidden] of Object.entries(match.fieldNotEquals)) {
      if (getAtPath(event, path) === forbidden) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Text extraction
// ---------------------------------------------------------------------------

/**
 * Resolve the shape's `textAt` path against `event` and coerce to text.
 * Plain strings pass through. Arrays follow the shape's `textExtraction`
 * mode: `joined_text_parts` delegates to the canonical Codex routine shared
 * with the transcript parser (wrapper-tag strip + join — walker and parser
 * must derive identical text for response prefix-matching); the default
 * `first_text` returns the first `{type:"text"}` block (Claude Code shape).
 */
function extractText(event: Record<string, unknown>, shape: PromptShape): string {
  const value = getAtPath(event, shape.textAt);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    if (shape.textExtraction === 'joined_text_parts') {
      return extractCodexPromptText(value);
    }
    const textBlock = value.find(
      (b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'text',
    ) as { text?: unknown } | undefined;
    const text = textBlock?.text;
    return typeof text === 'string' ? text : '';
  }
  return '';
}

function toKey(scope: string, value: unknown): string {
  return `${scope}|${String(value)}`;
}
