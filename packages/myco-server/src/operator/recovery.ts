/** Recovery artifacts: their inventory, schema, holds, staging and credentials. */
export { SESSION_PACK_FORMAT } from '../constants.js';
export { ARCHIVE_BUNDLE_ENTRIES, verifyBundleArtifact, type BundleEntryIdentity } from '../core/archive-bundle.js';
export { REGISTERED_BLOB_OBJECTS, blobReferenceColumn, kindFilter, referenceLabel } from '../core/blob-references.js';
export { assertRecoveryTenantChoice, type RecoveryTenantMode } from '../core/recovered-tenant.js';
export {
  BACKUP_KEY_PREFIX, RECOVERY_OBJECT_INVENTORY, RECOVERY_OMISSION_REASONS, classifyRecoveryAbsence, matchesInventoryObject,
  objectEligibilitySql, recordMissingRecoveryObject, recoveryObjectColumns, recoveryObjectFromRow, recoveryOmissions, reportRecoveryOmission,
  type InventoryObject, type RecoveryObjectInventory, type RecoveryOmission,
} from '../core/recovery-objects.js';
export {
  settlementOf, type AttemptStage, type HoldSettlement, type ProducerRefusal, type RecoveryProducerPort, type RecoveryProducerStatus,
  type StagingPrunePolicy, type StagingPruneReport, type StagingPruneRequest,
} from '../core/recovery-producer.js';
export { assertStoredCredentialsOpen } from '../core/secrets.js';
export { PackSnapshotError, packSnapshotManifest } from '../core/session-pack-snapshot.js';
export { prunableStagings, type RetainedStaging } from '../core/staging-retention.js';
export { eventPayloadFieldSql, isArchivedEventMetadata } from '../db/document-tables.js';
export { acquireRecoveryHold, openRecoveryHold, readRecoveryHold, releaseOperatorHold } from '../db/recovery/holds.js';
export { restoreUploadFailed } from '../db/recovery/restore-jobs.js';
export {
  SCHEMA_QUERY, exportedTables, quoteIdentifier, recoverableVirtualTables, virtualTableRebuilds, type RecoverySchemaObject,
} from '../db/recovery/schema-catalogue.js';
export { NEXT_SESSION_PACKS } from '../db/schema-vNEXT-session-packs.js';
export { describeRecoveryCredentials, type RecoveryCredential } from '../db/settings/recovery-credentials.js';
export { endStatements, feedStatements, identifierAt, isSelectStatement, newStatementScan, significantStatement } from '../db/sql-statements.js';
export {
  buildRecoverySnapshot, openRecoverySnapshot, preparedObjects, writeSnapshotImport, type RecoverySnapshotFile,
} from '../platform/bun/snapshot.js';
