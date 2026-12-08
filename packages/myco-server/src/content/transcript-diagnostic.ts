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

export function diagnosticLineKind(value: Record<string, unknown>): string {
    if (isBlock(value.message) && Array.isArray(value.message.content)
        && value.message.content.some((block: unknown) => isBlock(block) && block.type === 'tool_result'))
        return 'tool_result';
    return typeof value.type === 'string' && LINE_KINDS.has(value.type) ? value.type : 'unknown';
}
