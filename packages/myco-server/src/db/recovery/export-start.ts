import type { RelationalStore } from '../../core/adapters.js';
import { D1_EXPORT_BOUND_MS, D1_EXPORT_CANCEL_MARGIN_MS } from '@goondocks/myco-shared/d1-export';
import { SQL_NOW_MS } from '../../core/run-deadline.js';
import { first, read, write } from '../index.js';
import { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY } from '../meta/write-fence.js';

const KEY = `key = '${RECOVERY_EXPORT_START_KEY}'`;
const JSON_VALUE = 'CASE WHEN json_valid(value) THEN value END';
const OWNER = `json_extract(${JSON_VALUE}, '$.attempt')`;
const RESERVED_AT = `json_extract(${JSON_VALUE}, '$.reserved_at')`;
const CLAIM = `EXISTS (SELECT 1 FROM schema_meta WHERE key = '${MAINTENANCE_CLAIM_KEY}')`;
const OPERATOR_PREFIX = 'operator:';
// D1's GLOB pattern limit applies to each UUID separately.
const UUID_GLOB = '????????-????-????-????-????????????';
const UUID_LENGTH = UUID_GLOB.length;
const UUID_HEX_LENGTH = 32;
const HOLD_TOKEN = `substr(${OWNER}, ${OPERATOR_PREFIX.length + 1}, ${UUID_LENGTH})`;
const START_ID = `substr(${OWNER}, -${UUID_LENGTH})`;
const OWNER_HEX = `replace(${HOLD_TOKEN} || ${START_ID}, '-', '')`;
export const CLOSED_OPERATOR_EXPORT_BOUND_MS = D1_EXPORT_BOUND_MS + D1_EXPORT_CANCEL_MARGIN_MS;

export const exportStartSql = {
  reserve: `INSERT INTO schema_meta(key, value)
    SELECT '${RECOVERY_EXPORT_START_KEY}', json_object('attempt', ?1, 'reserved_at', ${SQL_NOW_MS})
    WHERE NOT ${CLAIM} AND (?2 IS NULL OR
      EXISTS (SELECT 1 FROM recovery_holds WHERE token = ?2 AND holder = 'operator' AND released_at IS NULL))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE ${OWNER} = ?1
    RETURNING key`,
  release: `DELETE FROM schema_meta WHERE ${KEY} AND ${OWNER} = ?1`,
  releaseLapsedOperator: `DELETE FROM schema_meta
    WHERE ${KEY} AND ${OWNER} = ('${OPERATOR_PREFIX}' || ${HOLD_TOKEN} || ':' || ${START_ID})
      AND ${HOLD_TOKEN} GLOB '${UUID_GLOB}' AND ${START_ID} GLOB '${UUID_GLOB}'
      AND length(${OWNER_HEX}) = ${2 * UUID_HEX_LENGTH}
      AND ${OWNER_HEX} NOT GLOB '*[^0-9a-fA-F]*'
      AND typeof(${RESERVED_AT}) IN ('real', 'integer')
      AND ${RESERVED_AT} <= ${SQL_NOW_MS} - ${CLOSED_OPERATOR_EXPORT_BOUND_MS}
      AND EXISTS (SELECT 1 FROM recovery_holds
        WHERE token = ${HOLD_TOKEN}
          AND holder = 'operator' AND released_at IS NOT NULL)`,
  refusal: `SELECT ${CLAIM} AS maintenance, key AS reservation,
    CASE WHEN typeof(${OWNER}) = 'text' THEN ${OWNER} END AS attempt,
    CASE WHEN typeof(${RESERVED_AT}) IN ('real', 'integer') THEN ${RESERVED_AT} END AS reserved_at
    FROM (SELECT 1) LEFT JOIN schema_meta ON ${KEY}`,
};

export const operatorExportStart = (hold: string, id: string): string => `operator:${hold}:${id}`;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function operatorExportHold(owner: string): string | null {
  const [kind, hold, id, extra] = owner.split(':');
  return kind === 'operator' && hold !== undefined && id !== undefined && extra === undefined && UUID.test(hold) && UUID.test(id) ? hold : null;
}

export function releaseClosedOperatorExportSql(hold: string, id: string): string {
  if (!UUID.test(hold) || !UUID.test(id)) throw new Error('invalid recovery export receipt');
  return `DELETE FROM schema_meta WHERE ${KEY} AND ${OWNER} = '${operatorExportStart(hold, id)}'
    AND EXISTS (SELECT 1 FROM recovery_holds WHERE token = '${hold}' AND holder = 'operator' AND released_at IS NOT NULL)`;
}

const reserve = write<[attempt: string, operatorHold: string | null], { key: string }>({
  name: 'recovery.reserveExportStart', sql: exportStartSql.reserve,
});
const release = write<[attempt: string], { key: string }>({
  name: 'recovery.releaseExportStart', sql: `${exportStartSql.release} RETURNING key`,
});
const releaseLapsedOperator = write<[], { key: string }>({
  name: 'recovery.releaseLapsedOperatorExportStart', sql: `${exportStartSql.releaseLapsedOperator} RETURNING key`,
});
const refusal = read<[], { maintenance: number; reservation: string | null; attempt: string | null; reserved_at: number | null }>({
  name: 'recovery.exportStartRefusal', sql: exportStartSql.refusal,
});

export async function reserveExportStart(db: RelationalStore, attempt: string): Promise<boolean> {
  return (await first(db, reserve.bind(attempt, null))) !== null;
}

export const readExportStartRefusal = (db: RelationalStore) => first(db, refusal.bind());

export async function releaseLapsedOperatorExportStart(db: RelationalStore): Promise<void> {
  await first(db, releaseLapsedOperator.bind());
}
export async function releaseExportStart(db: RelationalStore, attempt: string): Promise<void> {
  await first(db, release.bind(attempt));
}
