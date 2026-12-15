import { UNKNOWN_RECORD_RESTORE_REFUSAL } from '@goondocks/myco-shared/backup-words';

/** A failure that names itself. Its `code` decides what happens next and is what is recorded; its message is for people. */
export abstract class CodedFailure extends Error {
  abstract readonly code: string;
}

/** What can be wrong with captured or published content, or with the store's hold on it, where a document is written or read. */
export type DocumentFailureCode =
  | 'completed_tool_identity_absent' | 'completed_tool_source_absent'
  | 'content_archive_digest_mismatch' | 'content_archive_missing' | 'content_archive_size_mismatch'
  | 'content_bundle_entry_digest_mismatch' | 'content_bundle_entry_invalid' | 'content_bundle_format_invalid'
  | 'content_durability_unavailable' | 'content_registration_unverified' | 'content_reservation_refused' | 'content_text_invalid'
  | 'document_body_reference' | 'document_body_reference_missing'
  | 'document_chunk_kind' | 'document_chunk_missing' | 'document_continuation_chunked' | 'document_directory_cursor_invalid'
  | 'document_event_body_missing' | 'document_event_payload_invalid' | 'document_format_unknown' | 'document_object_missing'
  | 'document_owners_invalid' | 'document_page_invalid' | 'document_page_missing' | 'document_pass_full' | 'document_pass_unaffordable'
  | 'document_plans_invalid' | 'document_record_invalid' | 'document_record_too_large' | 'document_record_without_page'
  | 'document_state_invalid' | 'document_statistics_row_too_large' | 'document_transcript_missing'
  | 'event_content_archive_invalid' | 'event_content_format_unsupported' | 'event_content_receipt_invalid' | 'event_content_reference_invalid'
  | 'publication_dependencies_building'
  | 'view_continuation_absent' | 'view_parser_absent' | 'view_record_too_large' | 'view_source_receipt_absent';

export class DocumentFailure extends CodedFailure {
  constructor(readonly code: DocumentFailureCode, options?: ErrorOptions) { super(code, options); }
}

/** A complete read cannot represent a record kind outside the document format's vocabulary. */
export class DocumentRecordKindUnknownError extends CodedFailure {
  static readonly code = UNKNOWN_RECORD_RESTORE_REFUSAL.code;
  readonly code = DocumentRecordKindUnknownError.code;

  constructor(readonly recordKind: string) {
    super('This server version does not recognize a conversation record kind.');
  }
}
