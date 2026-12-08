import type { RelationalStore } from '../../core/adapters.js';
import { first, write } from '../index.js';
import { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY } from '../meta/write-fence.js';

const KEY = `key = '${RECOVERY_EXPORT_START_KEY}'`;
const OWNER = "json_extract(CASE WHEN json_valid(value) THEN value END, '$.attempt')";
const CLAIM = `EXISTS (SELECT 1 FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}')`;

export const exportStartSql = {
  reserve: `INSERT INTO schema_meta(key, value)
    SELECT '${RECOVERY_EXPORT_START_KEY}', ?1 WHERE NOT ${CLAIM} AND (?3 IS NULL OR
      EXISTS (SELECT 1 FROM recovery_holds WHERE token = ?3 AND holder = 'operator' AND released_at IS NULL))
    ON CONFLICT(key) DO UPDATE SET value = schema_meta.value WHERE ${OWNER} = ?2
    RETURNING key`,
  release: `DELETE FROM schema_meta WHERE ${KEY} AND ${OWNER} = ?1`,
  refusal: `SELECT ${CLAIM} AS maintenance`,
};

export const operatorExportStart = (hold: string, id: string): string => `operator:${hold}:${id}`;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function releaseClosedOperatorExportSql(hold: string, id: string): string {
  if (!UUID.test(hold) || !UUID.test(id)) throw new Error('invalid recovery export receipt');
  return `DELETE FROM schema_meta WHERE ${KEY} AND ${OWNER} = '${operatorExportStart(hold, id)}'
    AND EXISTS (SELECT 1 FROM recovery_holds WHERE token = '${hold}' AND holder = 'operator' AND released_at IS NOT NULL)`;
}

export function exportStartReservation(attempt: string, reservedAt: number): string {
  return JSON.stringify({ attempt, reserved_at: reservedAt });
}

const reserve = write<[reservation: string, attempt: string, operatorHold: string | null], { key: string }>({
  name: 'recovery.reserveExportStart', sql: exportStartSql.reserve,
});
const release = write<[attempt: string], { key: string }>({
  name: 'recovery.releaseExportStart', sql: `${exportStartSql.release} RETURNING key`,
});

export async function reserveExportStart(db: RelationalStore, attempt: string, at: number): Promise<boolean> {
  return (await first(db, reserve.bind(exportStartReservation(attempt, at), attempt, null))) !== null;
}

export async function releaseExportStart(db: RelationalStore, attempt: string): Promise<void> {
  await first(db, release.bind(attempt));
}
