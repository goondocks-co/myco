/** A Deployment in a local volume: create, migrate and serve it, open its store, and prepare a recovered copy. */
export { holdRecoveredSwitch } from '../core/embedding/switch-store.js';
export { resetRecoveryLedger } from '../core/object-release.js';
export { discardRecoveredVectorPages } from '../db/embeddings/vector-pages.js';
export { resetEmbeddingIndex } from '../db/embeddings/work.js';
export { readSchemaVersion } from '../db/migrate.js';
export { assignRestoreGeneration } from '../db/storage/release-queue.js';
export { thinLearningUpgradeAdmission } from '../db/thin-learning-admission.js';
export { diskBlobStore, sweepPartialObjects } from '../platform/bun/blobs.js';
export type { NativeSqlite } from '../platform/bun/native.js';
export { withPrivateRecoveryCopy, type PrivateRecoveryCopy } from '../platform/bun/private-recovery-copy.js';
export {
  DEFAULT_PORT, bootstrapDatabase, migrateOnly, stampedSchemaVersion, startDeployment, volumeMetaValue, type DeploymentOptions,
  type StartedDeployment, type VolumeMetaKey,
} from '../platform/bun/server-main.js';
export { sqliteRelationalStore } from '../platform/bun/sqlite.js';
export { configureSqliteLibrary } from '../platform/bun/sqlite-library.js';
export type { StaticAssets } from '../platform/bun/static.js';
