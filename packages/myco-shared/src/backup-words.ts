/** The availability cost of the hosted database export used by manual and scheduled backups. */
export const HOSTED_BACKUP_PAUSE_NOTICE = 'Each hosted backup pauses database requests while it exports the database: the dashboard and tools cannot read or save data, capture waits on members’ machines for later delivery, and larger databases take longer.';
/** Said in place of the pause notice when the destination already holds this backup's database: nothing is exported again. */
export const HOSTED_BACKUP_CONTINUE_NOTICE = 'Continuing a backup whose database copy is already in this directory: the database is not exported again, so database requests are not paused. Only stored objects not yet copied are read.';
/** Said where a copy of stored objects stops, on either target: what the destination keeps and what the same command does next. */
export const BACKUP_COPY_STOPPED_NOTICE = 'This backup stopped while copying stored objects. Its database copy is complete and every object copied so far is kept. Run the same command again to copy only what is missing: the database is not captured again, so a hosted server’s database requests are not paused again.';
/** The most an export made from the dashboard may take: rows, and conservatively estimated bytes. */
export const DASHBOARD_BACKUP_LIMITS = { rows: 10_000, bytes: 8 * 1024 * 1024 } as const;

/** The command that backs up a whole server, named wherever an export is too small for the job. */
export const SERVER_BACKUP_COMMAND = 'myco server backup --to <directory> --target <local|cloudflare>';

/** Why an export of this size is refused, and what backs up a server instead. */
export const EXPORT_TOO_LARGE_WORDS = `An export of this size is not supported: an export holds at most ${DASHBOARD_BACKUP_LIMITS.rows.toLocaleString('en-US')} records and about ${DASHBOARD_BACKUP_LIMITS.bytes / 1_048_576} MiB. To back up this server, run ${SERVER_BACKUP_COMMAND}.`;

export const UNKNOWN_RECORD_RESTORE_REFUSAL = {
  code: 'document_record_kind_unknown',
  message: 'The backup or the existing conversation contains a record kind this server version does not recognize. Update the server, then restore again.',
} as const;

/** What an import counted for one session: the records it placed, and what the export could not carry for them. */
export interface ImportSessionNote {
  projectId: string;
  sessionId: string;
  /** Records the import placed, from which it rebuilt the session's turns and their counts. */
  records: number;
  /** Placed Myco tool calls that had counted toward their turn's record of Myco's own calls. */
  mycoCalls: number;
  /** Placed tool calls and sub-prompts that now sit in another turn, or none, than the export held them in. */
  moved: number;
  /** Placed failed writes with a large input that would have edited a file had they succeeded. */
  failedEdits: number;
}

/** An import note as a reader receives it, with its words. */
export type SaidImportNote = ImportSessionNote & { words: string[] };

const counted = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export function importPublicationNote(count: number, loss: string): string {
  return `Queued ${counted(count, 'imported record', 'imported records')} for publication again. ${loss}`;
}

/** One session's import in plain words: what it rebuilt, then each thing the export did not carry. */
export function importNoteWords(note: ImportSessionNote): string[] {
  return [
    note.records === 0 ? 'Added nothing it did not already hold.' : `Rebuilt its turns and their counts from ${counted(note.records, 'record', 'records')}.`,
    ...(note.mycoCalls === 0 ? [] : [`${counted(note.mycoCalls, 'Myco tool call has', 'Myco tool calls have')} no per-turn record here: an export does not carry the per-turn record of Myco’s own tool calls.`]),
    ...(note.moved === 0 ? [] : [`${counted(note.moved, 'tool call or sub-prompt is', 'tool calls or sub-prompts are')} in a different turn than before: one that sat outside a turn may be placed in a turn.`]),
    ...(note.failedEdits === 0 ? [] : [`${counted(note.failedEdits, 'failed large write', 'failed large writes')} may no longer count as an edited file.`]),
  ];
}

export const NATIVE_BACKUP_NOTICE = 'A native backup copies the database and stored objects while Myco keeps serving.';

/** Retired backup tables and the names their data has for an owner. */
export const RETIRED_BACKUP_TABLES: ReadonlyMap<string, { version: number; name: string; namespaces?: readonly string[] }> = new Map([
  ['skill_candidates', { version: 86, name: 'generated skills' }],
  ['skill_records', { version: 86, name: 'generated skills', namespaces: ['skill'] }],
  ['skill_lineage', { version: 86, name: 'generated skills' }],
  ['skill_usage', { version: 86, name: 'generated skills' }],
  ['digest_extracts', { version: 86, name: 'digests', namespaces: ['digest'] }],
  ['digest_extract_revisions', { version: 86, name: 'digests' }],
  ['cortex_instructions', { version: 86, name: 'old instructions' }],
]);

/** The retired table named directly or by a release-state namespace. */
export function retiredBackupTable(source: unknown): string | undefined {
  if (typeof source !== 'string') return undefined;
  return [...RETIRED_BACKUP_TABLES].find(([table, kind]) => table === source || kind.namespaces?.includes(source))?.[0];
}

/** One notice for the retired data actually present in a backup, or in an export when it is one being imported. */
export function retiredBackupNotice(counts: Readonly<Record<string, number>>, artifact: 'backup' | 'export' = 'backup'): string | null {
  const names = [...new Set([...RETIRED_BACKUP_TABLES]
    .filter(([table]) => (counts[table] ?? 0) > 0).map(([, kind]) => kind.name))];
  return names.length === 0 ? null
    : `This ${artifact} includes older data this version no longer keeps (${names.join(', ')}). It won't be ${artifact === 'export' ? 'imported' : 'restored'}.`;
}
