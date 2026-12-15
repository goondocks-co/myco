/** Text and answers for the hosted database, whose operator path binds no values. */
export { SQL_NOW_MS } from '../core/run-deadline.js';
export { abortSql, refusalCode, refused } from '../db/kernel/refusal.js';
export { budgetCompletionMessage, budgetMigration } from '../db/meta/budget-activation.js';
export { MAINTENANCE_CLAIM_KEY, RECOVERY_EXPORT_START_KEY } from '../db/meta/write-fence.js';
export { migrationFileName, renderMigrationFile, renderMigrationFiles } from '../db/migrate.js';
export {
  CLOSED_OPERATOR_EXPORT_BOUND_MS, exportStartSql, operatorExportHold, operatorExportStart, releaseClosedOperatorExportSql,
} from '../db/recovery/export-start.js';
export { recoveryHoldOf, recoveryHoldSql } from '../db/recovery/holds.js';
export { FAILED_RESTORE_UPLOAD_SQL } from '../db/recovery/restore-jobs.js';
export { SCHEMA_STEPS } from '../db/schema.js';
export { THIN_LEARNING_PAUSE_VERSION, THIN_LEARNING_REMOVAL_VERSION, thinLearningUpgradeAdmission } from '../db/thin-learning-admission.js';
