import { RESTORE_UPLOAD_PREFIX, RESTORE_UPLOAD_SUFFIX } from '../../core/recovery-objects.js';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';

export const FAILED_RESTORE_UPLOAD_SQL = `SELECT 1 AS failed FROM restore_jobs
  WHERE id=substr(?1,${RESTORE_UPLOAD_PREFIX.length + 1},length(?1)-${RESTORE_UPLOAD_PREFIX.length + RESTORE_UPLOAD_SUFFIX.length})
    AND upload_key=?1 AND state='failed'`;
const failedUpload = read<[key: string], { failed: number }>({ name: 'restore.failedUpload', sql: FAILED_RESTORE_UPLOAD_SQL });
export const restoreUploadFailed = async (db: RelationalStore, key: string): Promise<boolean> =>
  (await first(db, failedUpload.bind(key)))?.failed === 1;
