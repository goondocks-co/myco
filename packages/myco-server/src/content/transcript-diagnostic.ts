import type { PublicationRefusal } from '../ingest/document-admission.js';

const isBlock = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A content-free description of a record that was skipped or stopped the reader. */
export interface ParseDiagnostic {
    subreason?: PublicationRefusal;
    branch: 'foreign_session_record' | 'malformed_lines' | 'event_not_stored' | 'no_progress' | 'event_refused' | 'blob_absent' | 'record_too_large' | 'scheme_unread' | 'scheme_conflict' | 'record_kind_undeclared' | 'record_source_invalid' | 'record_identity_scheme_unsupported';
    offset: number;
    lineKind: string;
}

const LINE_KINDS = new Set(['user', 'assistant', 'attachment', 'session_meta', 'turn_context', 'event_msg', 'response_item', 'system', 'progress']);

/** Admits only bounded, content-free parser diagnostics. */
export function parseDiagnostic(value: unknown): ParseDiagnostic | undefined {
  if (!isBlock(value) || !['foreign_session_record','malformed_lines','event_not_stored','no_progress','event_refused','blob_absent','record_too_large','scheme_unread','scheme_conflict','record_kind_undeclared','record_source_invalid','record_identity_scheme_unsupported'].includes(String(value.branch))
    || !Number.isSafeInteger(value.offset) || Number(value.offset)<0) return undefined;
  return { branch: value.branch as ParseDiagnostic['branch'], offset: Number(value.offset),
    ...(typeof value.subreason === 'string' && ['kind_unsupported','inline_body_required','unpaired_surrogate','payload_invalid'].includes(value.subreason) ? { subreason: value.subreason as PublicationRefusal } : {}),
    lineKind: typeof value.lineKind==='string' && (LINE_KINDS.has(value.lineKind)||value.lineKind==='tool_result') ? value.lineKind : 'unknown' };
}

/**
 * Why a parser read a conversation record (a person's prompt, an agent's reply, a tool call or its result) and placed
 * none of it: it names another session, it carries no id the record is named by, it names no tool, or it falls outside
 * any turn the read holds. A line the harness declares is not conversation is none of these and is not counted.
 */
export const SET_ASIDE_REASONS = ['other_session', 'no_record_id', 'unnamed_tool', 'outside_turn'] as const;
export type SetAsideReason = (typeof SET_ASIDE_REASONS)[number];
/** How many conversation records a transcript's reads set aside, by reason; a reason with none is absent. */
export type SetAsideCounts = Partial<Record<SetAsideReason, number>>;

/** A stored count of set-aside records, admitting only known reasons with positive counts; undefined when it holds none. */
export function setAsideCounts(value: unknown): SetAsideCounts | undefined {
  if (!isBlock(value)) return undefined;
  const counts: SetAsideCounts = {};
  for (const reason of SET_ASIDE_REASONS) {
    const n = value[reason];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) counts[reason] = n;
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
}

/** Two counts together, or undefined when neither holds any. */
export function addSetAside(held: SetAsideCounts | undefined, more: SetAsideCounts | undefined): SetAsideCounts | undefined {
  if (more === undefined) return held;
  const sum: SetAsideCounts = { ...held };
  for (const reason of SET_ASIDE_REASONS) if (more[reason] !== undefined) sum[reason] = (sum[reason] ?? 0) + more[reason]!;
  return setAsideCounts(sum);
}

export function diagnosticLineKind(value: Record<string, unknown>): string {
    if (isBlock(value.message) && Array.isArray(value.message.content)
        && value.message.content.some((block: unknown) => isBlock(block) && block.type === 'tool_result'))
        return 'tool_result';
    return typeof value.type === 'string' && LINE_KINDS.has(value.type) ? value.type : 'unknown';
}
