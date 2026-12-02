import { changed, trigger } from '../ddl.js';
import { PROJECT_ID_GRAMMAR } from '../project-id.js';

export const PACK_RECHECK_TABLE = 'session_pack_rechecks';
export const PACK_FAILURE_TABLE = 'session_pack_failures';
export const PACK_VERIFIED_FORMAT_INDEX = 'idx_session_packs_verified_format';
export const PACK_RECHECK_INDEX = 'idx_session_pack_rechecks_due';
export const PACK_RECEIPT_RECHECK_INDEX = 'idx_session_pack_receipt_rechecks_due';

export const PACK_RECHECK_DELAY_MS = 6 * 60 * 60_000;
export const PACK_RECHECK_CAP_MS = 30 * 24 * 60 * 60_000;
export const PACK_MISMATCH = 'session_pack_mismatch';

export const packReceiptBehindSql = (session: string) => `EXISTS(SELECT 1 FROM session_pack_state c WHERE c.id=1 AND
  (${session}.last_received_at,${session}.project_id,${session}.session_id)<=(c.cursor_received,c.cursor_project,c.cursor_session))`;

/** A current-format defect survives ordinary requeues, and an unchanged reason retains its delay. */
export const enqueuePackRecheckSql = (selection: string) => `
  INSERT INTO ${PACK_RECHECK_TABLE}(project_id,session_id,check_at,reason,error_code,format_version,delay_ms)
    ${selection}
  ON CONFLICT(project_id,session_id) DO UPDATE SET check_at=excluded.check_at,reason=excluded.reason,
    error_code=excluded.error_code,format_version=excluded.format_version,delay_ms=excluded.delay_ms
  WHERE excluded.format_version>${PACK_RECHECK_TABLE}.format_version
    OR (excluded.format_version=0 AND ${PACK_RECHECK_TABLE}.format_version=0 AND excluded.reason<>${PACK_RECHECK_TABLE}.reason
      AND excluded.reason<>'receipt')`;

export function sessionPackRecheckSchemaStatements(): string[] {
  const project = `project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR})`;
  const changedReceipt = changed(['last_received_at','project_id','session_id']);
  const queueable = `${packReceiptBehindSql('NEW')}
    AND NOT EXISTS(SELECT 1 FROM session_tombstones z WHERE (z.project_id,z.session_id)=(NEW.project_id,NEW.session_id))
    AND NOT EXISTS(SELECT 1 FROM session_packs p WHERE (p.project_id,p.session_id)=(NEW.project_id,NEW.session_id))`;
  const now = "CAST(strftime('%s','now') AS INTEGER)*1000";
  const receipt = enqueuePackRecheckSql(`SELECT NEW.project_id,NEW.session_id,
    MAX(${now},COALESCE(f.retry_after,0)),
    CASE WHEN f.error_code IS NULL THEN 'receipt' ELSE 'defect' END,f.error_code,
    CASE WHEN f.error_code IS NULL THEN 0 ELSE f.format_version END,
    CASE WHEN f.error_code IS NULL AND f.retry_after>${now} THEN ${PACK_RECHECK_DELAY_MS} ELSE 0 END
    FROM (SELECT 1) LEFT JOIN ${PACK_FAILURE_TABLE} f ON (f.project_id,f.session_id)=(NEW.project_id,NEW.session_id) WHERE true`).trim();
  const dropWhenAhead = `DELETE FROM ${PACK_RECHECK_TABLE}
    WHERE (project_id,session_id)=(NEW.project_id,NEW.session_id) AND NOT ${packReceiptBehindSql('NEW')}`;
  const cleanup = [PACK_RECHECK_TABLE, PACK_FAILURE_TABLE].map(table =>
    `DELETE FROM ${table} WHERE (project_id,session_id)=(NEW.project_id,NEW.session_id)`);
  return [
    `CREATE TABLE IF NOT EXISTS ${PACK_RECHECK_TABLE}(
      ${project},session_id TEXT NOT NULL,check_at INTEGER NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('receipt','ineligible','retired','mismatch','defect')),
      error_code TEXT,format_version INTEGER NOT NULL DEFAULT 0,
      delay_ms INTEGER NOT NULL CHECK(delay_ms BETWEEN 0 AND ${PACK_RECHECK_CAP_MS}),
      CHECK ((reason='defect' AND error_code IS NOT NULL AND format_version>0)
        OR (reason<>'defect' AND error_code IS NULL AND format_version=0)),
      PRIMARY KEY(project_id,session_id)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS ${PACK_FAILURE_TABLE}(
      ${project},session_id TEXT NOT NULL,format_version INTEGER NOT NULL,generation INTEGER,
      retry_after INTEGER NOT NULL,error_code TEXT,
      CHECK (generation IS NOT NULL OR error_code IS NOT NULL),
      PRIMARY KEY(project_id,session_id)) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS ${PACK_RECHECK_INDEX} ON ${PACK_RECHECK_TABLE}(format_version,check_at,project_id,session_id) WHERE reason<>'receipt'`,
    `CREATE INDEX IF NOT EXISTS ${PACK_RECEIPT_RECHECK_INDEX} ON ${PACK_RECHECK_TABLE}(format_version,check_at,project_id,session_id) WHERE reason='receipt'`,
    `CREATE INDEX IF NOT EXISTS ${PACK_VERIFIED_FORMAT_INDEX} ON session_packs(format_version,updated_at,project_id,pack_id)
      WHERE state='verified' AND stale=0`,
    trigger('session_pack_receipt_insert','sessions','INSERT',receipt,queueable).sql,
    trigger('session_pack_receipt_insert_ahead','sessions','INSERT',dropWhenAhead,
      `EXISTS(SELECT 1 FROM ${PACK_RECHECK_TABLE} r WHERE (r.project_id,r.session_id)=(NEW.project_id,NEW.session_id))`).sql,
    trigger('session_pack_receipt_update','sessions','UPDATE OF last_received_at,project_id,session_id',receipt,
      `(${changedReceipt}) AND ${queueable}`).sql,
    trigger('session_pack_receipt_update_ahead','sessions','UPDATE OF last_received_at,project_id,session_id',dropWhenAhead,
      `(${changedReceipt}) AND ${packReceiptBehindSql('OLD')}`).sql,
    trigger('session_pack_recheck_tombstone','session_tombstones','INSERT',cleanup).sql,
  ];
}
