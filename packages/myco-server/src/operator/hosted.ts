/** Text and answers for the hosted database, whose operator path binds no values. */
export { PLACEMENT_OPERATION, UNPLACED_SQL } from '../db/identity/placement-guard.js';
export { budgetCompletionMessage, budgetMigration } from '../db/meta/budget-activation.js';
export { HOSTED_STAMP_SQL, HOSTED_TABLES_SQL } from '../db/meta/deployment.js';
export {
  JOBS_HELD_UNDER_CLAIM_SQL, MAINTENANCE_STATE_SQL, claimBlockersSql, claimLost, claimedSql, exportReservedBy, maintenanceClaimOf, releaseClaimSql, settleLapsedExportsSql,
  stopJobsUnderClaimSql, takeClaimSql, takeClaimStoppingJobsSql,
} from '../db/meta/maintenance-claim.js';
export {
  MIGRATION_LEDGER_SQL, MIGRATION_LEDGER_TABLE, fillMigrationLedgerSql, isMigrationFile, migrationFileAfter, renderMigrationFiles,
} from '../db/migrate.js';
export {
  CLOSED_OPERATOR_EXPORT_BOUND_MS, exportStartSql, operatorExportHold, operatorExportStart, releaseClosedOperatorExportSql,
} from '../db/recovery/export-start.js';
export { IMPORT_IDENTITY_SQL, IMPORT_PARTS_SQL, IMPORT_TABLES_SQL, importIdentityOf, importUnderway } from '../db/recovery/hosted-import.js';
export { recoveryHoldOf, recoveryHoldSql } from '../db/recovery/holds.js';
export { UNFINISHED_IMPORT_UPLOAD_SQL } from '../db/recovery/restore-jobs.js';
export { THIN_LEARNING_PAUSE_VERSION, THIN_LEARNING_REMOVAL_VERSION, thinLearningUpgradeAdmission } from '../db/thin-learning-admission.js';
