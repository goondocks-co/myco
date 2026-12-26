/** The availability cost of the hosted database export used by manual and scheduled backups. */
export const HOSTED_BACKUP_PAUSE_NOTICE = 'Each hosted backup pauses database requests while it exports the database: the dashboard and tools cannot read or save data, capture waits on members’ machines for later delivery, and larger databases take longer.';
/** Said in place of the pause notice when the destination already holds this backup's database: nothing is exported again. */
export const HOSTED_BACKUP_CONTINUE_NOTICE = 'Continuing a backup whose database copy is already in this directory: the database is not exported again, so database requests are not paused. Only stored objects not yet copied are read.';
/** Said where a copy of stored objects stops, on either target: what the destination keeps and what the same command does next. */
export const BACKUP_COPY_STOPPED_NOTICE = 'This backup stopped while copying stored objects. Its database copy is complete and every object copied so far is kept. Run the same command again to copy only what is missing: the database is not captured again, so a hosted server’s database requests are not paused again.';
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

/** One notice for the retired data actually present in a backup. */
export function retiredBackupNotice(counts: Readonly<Record<string, number>>): string | null {
  const names = [...new Set([...RETIRED_BACKUP_TABLES]
    .filter(([table]) => (counts[table] ?? 0) > 0).map(([, kind]) => kind.name))];
  return names.length === 0 ? null
    : `This backup includes older data this version no longer keeps (${names.join(', ')}). It won't be restored.`;
}
