/** A Deployment in a local volume: create, migrate and serve it, open its store, and prepare a recovered copy. */
export { diskBlobStore, sweepPartialObjects } from '../platform/bun/blobs.js';
export { copyNativeDatabase, readDatabaseFile, withNativeStore } from '../platform/bun/database.js';
export type { NativeSqlite } from '../platform/bun/native.js';
export { withPrivateRecoveryCopy, type PrivateRecoveryCopy } from '../platform/bun/private-recovery-copy.js';
export { prepareRecoveredDeployment } from '../platform/bun/recovered-deployment.js';
export {
  DEFAULT_PORT, admitNativeUpgrade, bootstrapDatabase, inspectNativeDeployment, migrateAndPlace, migrateOnly, nativeNeedsUpdate, stampedSchemaVersion, startDeployment,
  volumeMetaValue, type DeploymentOptions, type StartedDeployment, type VolumeMetaKey,
} from '../platform/bun/server-main.js';
export type { StaticAssets } from '../platform/bun/static.js';
export { operatorRows } from '../db/server-updates/operator.js';
