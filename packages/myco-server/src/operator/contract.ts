/** Values and types the operator, the runner and the CLI share with the Deployment: light enough for a caller that needs one number. */
export { recoverySchemaObjects, type RecoverySchemaObject } from '@goondocks/myco-shared/recovery-schema-contract';
export { MIN_SESSION_SECRET_LENGTH } from '../auth/owner/config.js';
export { fromBase64 } from '../base64.js';
export { SERVER_SCHEMA_VERSION, TITLING_IDLE_CLOSE_MINUTES_DEFAULT } from '../constants.js';
export type { PreparedStatement, RelationalStore, RunResult, SecretWrappingKey } from '../core/adapters.js';
export {
  HOSTED_RECOVERY_CREDENTIAL_NAMES, RECOVERY_CREDENTIAL_NAMES, STAGING_FORMAT, STAGING_MANIFEST_FILE, STAGING_OBJECTS_DIRECTORY,
  STAGING_SCHEMA_FILE, STAGING_SQL_FILE, recordedFleet, type HostedRecoveryConfiguration, type RecoveryFingerprint,
  type RecoveryStagingObject,
} from '../core/recovery-staging.js';
export { BLOB_KEY_GRAMMAR } from '../ingest/kinds.js';
export { WRAPPING_KEY_BYTES, wrappingKeyFromText } from '../platform/wrapping-key.js';
export { setTelemetrySuppression } from '../telemetry.js';
