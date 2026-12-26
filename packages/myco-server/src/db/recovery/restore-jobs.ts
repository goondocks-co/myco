import { RESTORE_UPLOAD_PREFIX, RESTORE_UPLOAD_SUFFIX } from '../../core/recovery-objects.js';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';

/** Whether the import an upload belongs to never finished. This server runs no import, so a `running` one is as unfinished as a `failed` one. */
export const UNFINISHED_IMPORT_UPLOAD_SQL = `SELECT 1 AS unfinished FROM restore_jobs
  WHERE id=substr(?1,${RESTORE_UPLOAD_PREFIX.length + 1},length(?1)-${RESTORE_UPLOAD_PREFIX.length + RESTORE_UPLOAD_SUFFIX.length})
    AND upload_key=?1 AND state IN ('running','failed')`;
const unfinishedUpload = read<[key: string], { unfinished: number }>({ name: 'restore.unfinishedUpload', sql: UNFINISHED_IMPORT_UPLOAD_SQL });
export const importUploadUnfinished = async (db: RelationalStore, key: string): Promise<boolean> =>
  (await first(db, unfinishedUpload.bind(key)))?.unfinished === 1;
