import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_TOKEN_KINDS } from './schema-vNEXT-token-kinds.js';

/** The database clock is sampled once across the cutover and any resumed statements. */
const cutover = "(SELECT CAST(value AS INTEGER) FROM schema_meta WHERE key='token_kinds_at')";
const defaultDays = 90;
const lifetime = defaultDays * 86_400_000;
const scheduleExpiry = (expiry: string) =>
  `UPDATE telemetry_totals SET work_due=${expiry} WHERE id=1 AND (${expiry}) IS NOT NULL AND (work_due IS NULL OR work_due>${expiry})`;

export const TOKEN_KINDS_STEP: SchemaStep = {
  version: NEXT_TOKEN_KINDS,
  statements: [
    `INSERT OR IGNORE INTO schema_meta(key,value)
      SELECT 'token_kinds_at',CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)
      WHERE EXISTS(SELECT 1 FROM telemetry_keys) OR EXISTS(SELECT 1 FROM enrollment_authorities)
        OR EXISTS(SELECT 1 FROM identity_link_authorities) OR EXISTS(SELECT 1 FROM device_requests)`,
    'ALTER TABLE telemetry_keys ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0',
    `ALTER TABLE telemetry_keys ADD COLUMN ttl_days INTEGER NOT NULL DEFAULT ${defaultDays}`,
    'ALTER TABLE telemetry_keys ADD COLUMN rotated_to TEXT',
    `UPDATE telemetry_keys SET expires_at=${cutover}+${lifetime} WHERE expires_at=0`,
    'CREATE INDEX IF NOT EXISTS idx_telemetry_key_expiry ON telemetry_keys(expires_at,id) WHERE revoked_at IS NULL',
    'CREATE INDEX IF NOT EXISTS idx_telemetry_empty_key_expiry ON telemetry_keys(expires_at,id) WHERE revoked_at IS NULL AND spans=0',
    scheduleExpiry('(SELECT MIN(expires_at) FROM telemetry_keys WHERE revoked_at IS NULL)'),
    `CREATE TRIGGER IF NOT EXISTS telemetry_key_default_expiry AFTER INSERT ON telemetry_keys BEGIN
        UPDATE telemetry_keys SET expires_at=NEW.created_at+${lifetime} WHERE id=NEW.id AND NEW.expires_at=0;
        ${scheduleExpiry('(SELECT expires_at FROM telemetry_keys WHERE id=NEW.id AND revoked_at IS NULL)')};
      END`,
    `CREATE TRIGGER IF NOT EXISTS telemetry_key_rotated AFTER UPDATE OF rotated_to ON telemetry_keys
      WHEN NEW.rotated_to IS NOT NULL AND NEW.spans=0 BEGIN
        ${scheduleExpiry('NEW.expires_at')};
      END`,
    ...['enrollment_authorities', 'identity_link_authorities'].map(table =>
      `UPDATE ${table} SET revoked_at=${cutover} WHERE revoked_at IS NULL AND used_at IS NULL AND expires_at>${cutover}`),
    `UPDATE device_requests SET expires_at=${cutover} WHERE expires_at>${cutover} AND decision IS NOT 'denied'
      AND NOT EXISTS (SELECT 1 FROM enrollment_authorities a WHERE a.id=device_requests.id AND a.used_at IS NOT NULL)`,
  ],
  deploymentIndexes: [
    { index: 'idx_telemetry_key_expiry', read: 'Issuance and intake count only keys whose intake window is open.' },
    { index: 'idx_telemetry_empty_key_expiry', read: 'Housekeeping seeks empty keys by end date while retained reports age out.' },
  ],
  reaches: [
    ...changing(['telemetry_totals'], 'The work deadline includes the earliest key expiry.'),
    ...changing(['schema_meta', 'telemetry_keys'], 'Existing keys expire from one recorded upgrade instant.'),
    ...changing(['enrollment_authorities', 'identity_link_authorities', 'device_requests'], 'Pending exchanges end when token kinds become mandatory.'),
  ],
};
