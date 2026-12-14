import { UNKNOWN_RECORD_RESTORE_REFUSAL } from '@goondocks/myco-shared/backup-words';

/** A complete read cannot represent a record kind outside the document format's vocabulary. */
export class DocumentRecordKindUnknownError extends Error {
  static readonly code = UNKNOWN_RECORD_RESTORE_REFUSAL.code;
  readonly code = DocumentRecordKindUnknownError.code;

  constructor(readonly recordKind: string) {
    super('This server version does not recognize a conversation record kind.');
  }
}
