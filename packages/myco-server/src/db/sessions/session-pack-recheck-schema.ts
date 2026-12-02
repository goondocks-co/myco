import { changed, trigger } from '../ddl.js';
import { PROJECT_ID_GRAMMAR } from '../project-id.js';

export const PACK_RECHECK_TABLE = 'session_pack_rechecks';
export const PACK_VERIFIED_FORMAT_INDEX = 'idx_session_packs_verified_format';
export const PACK_RECHECK_INDEX = 'idx_session_pack_rechecks_due';

/** A defect survives ordinary requeues. A pack can record a new defect only for its own format. */
export const enqueuePackRecheckSql = (selection: string) => `
  INSERT INTO ${PACK_RECHECK_TABLE}(project_id,session_id,check_at,reason,error_code,format_version)
    ${selection}
  ON CONFLICT(project_id,session_id) DO UPDATE SET check_at=excluded.check_at,reason=excluded.reason,
    error_code=excluded.error_code,format_version=excluded.format_version
  WHERE excluded.format_version>${PACK_RECHECK_TABLE}.format_version`;

export function sessionPackRecheckSchemaStatements(): string[] {
  const behind = `EXISTS(SELECT 1 FROM session_pack_state c WHERE c.id=1 AND
    (NEW.last_received_at,NEW.project_id,NEW.session_id)<=(c.cursor_received,c.cursor_project,c.cursor_session))
    AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(NEW.project_id,NEW.session_id))
    AND NOT EXISTS(SELECT 1 FROM session_packs p WHERE (p.project_id,p.session_id)=(NEW.project_id,NEW.session_id))`;
  const receipt = enqueuePackRecheckSql(`SELECT NEW.project_id,NEW.session_id,
    CAST(strftime('%s','now') AS INTEGER)*1000,'receipt',NULL,0 WHERE true`).trim();
  return [
    `CREATE TABLE IF NOT EXISTS ${PACK_RECHECK_TABLE}(
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),session_id TEXT NOT NULL,check_at INTEGER NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('receipt','ineligible','retired','defect')),
      error_code TEXT,format_version INTEGER NOT NULL DEFAULT 0,
      CHECK ((reason='defect' AND error_code IS NOT NULL AND format_version>0)
        OR (reason<>'defect' AND error_code IS NULL AND format_version=0)),
      PRIMARY KEY(project_id,session_id)) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${PACK_RECHECK_INDEX} ON ${PACK_RECHECK_TABLE}(format_version,check_at,project_id,session_id)`,
    `CREATE INDEX IF NOT EXISTS ${PACK_VERIFIED_FORMAT_INDEX} ON session_packs(format_version,updated_at,project_id,pack_id)
      WHERE state='verified' AND stale=0`,
    trigger('session_pack_receipt_insert','sessions','INSERT',receipt,behind).sql,
    trigger('session_pack_receipt_update','sessions','UPDATE OF last_received_at,project_id,session_id',receipt,
      `(${changed(['last_received_at','project_id','session_id'])}) AND ${behind}`).sql,
    trigger('session_pack_recheck_tombstone','session_tombstones','INSERT',
      `DELETE FROM ${PACK_RECHECK_TABLE} WHERE (project_id,session_id)=(NEW.project_id,NEW.session_id)`).sql,
  ];
}
