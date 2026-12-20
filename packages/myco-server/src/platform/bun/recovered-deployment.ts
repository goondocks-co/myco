/**
 * Turning a private copy of a recovered database into one a Deployment may start from. Both restores run this one
 * sequence on a copy nothing else can reach; the operator verifies the artifact before it and publishes after it.
 */
import type { RelationalStore, SecretWrappingKey } from '../../core/adapters.js';
import { holdRecoveredSwitch } from '../../core/embedding/switch-store.js';
import { resetRecoveryLedger } from '../../core/object-release.js';
import { prepareRecoveredTenant, type RecoveryTenantMode } from '../../core/recovered-tenant.js';
import { assertStoredCredentialsOpen } from '../../core/secrets.js';
import { discardRecoveredVectorPages } from '../../db/embeddings/vector-pages.js';
import { resetEveryEmbeddingIndex } from '../../db/embeddings/work.js';
import { readSchemaVersion } from '../../db/migrate.js';
import { placeUnderOwnClaim } from '../../db/identity/project-memberships.js';
import { discardRecoveredCredentials, type RecoveryCredential } from '../../db/settings/recovery-credentials.js';
import { assignRestoreGeneration } from '../../db/storage/release-queue.js';
import { withNativeStore } from './database.js';
import type { NativeSqlite } from './native.js';
import { assertPrivateRecoveryCopy, type PrivateRecoveryCopy } from './private-recovery-copy.js';
import { migrateOnly } from './server-main.js';
import { holdsLocalVectors } from './vectors.js';

interface RecoveredDeploymentOptions {
  native?: NativeSqlite;
  tenantMode: RecoveryTenantMode;
  /** Where the copy will serve. A hosted index starts empty; a local volume keeps the vectors it carries. */
  destination: 'local' | 'cloudflare';
  /** Where the copy was taken: a hosted snapshot carries no vectors. */
  source: 'local' | 'cloudflare';
  /** What becomes of the stored credentials: the key that must open every one, or their removal. */
  credentials: { key: SecretWrappingKey } | 'discard';
}

interface RecoveredDeployment {
  schemaVersion: number;
  rebuildEmbeddings: boolean;
  /** The credentials removed, for their owner to enter again. */
  discarded?: RecoveryCredential[];
}

/**
 * Pauses a copied model switch, brings the copy to this build's schema through the one migration applier, and clears
 * what belongs to the source alone: its tenant's live authority where forked, its object lifecycle, and vectors the
 * destination will not hold. Its people are then placed in Projects, under a claim of the copy's own. Every registered blob is named under one fresh restore generation. The file is proven to be
 * the verified private copy before each open, so nothing is ever written to a volume that may be live.
 */
export async function prepareRecoveredDeployment(copy: PrivateRecoveryCopy, options: RecoveredDeploymentOptions): Promise<RecoveredDeployment> {
  const { credentials, native } = options;
  const onCopy = <T>(work: (db: RelationalStore) => Promise<T>): Promise<T> => {
    assertPrivateRecoveryCopy(copy, copy.databasePath);
    return withNativeStore(copy.databasePath, { mode: 'write', native }, work);
  };
  const rebuildEmbeddings = await onCopy(async db => {
    await holdRecoveredSwitch(db, Date.now());
    if (credentials !== 'discard') await assertStoredCredentialsOpen(db, credentials.key);
    return options.destination === 'cloudflare' || options.source === 'cloudflare' || !await holdsLocalVectors(db);
  });
  migrateOnly(copy.databasePath, native, copy);
  return onCopy(async db => {
    const discarded = credentials === 'discard' ? await discardRecoveredCredentials(db) : undefined;
    if (options.destination === 'local') await discardRecoveredVectorPages(db);
    if (rebuildEmbeddings) await resetEveryEmbeddingIndex(db);
    await prepareRecoveredTenant(db, options.tenantMode, Date.now());
    await placeUnderOwnClaim(db, Date.now());
    await resetRecoveryLedger(db);
    await assignRestoreGeneration(db, crypto.randomUUID());
    return { schemaVersion: await readSchemaVersion(db), rebuildEmbeddings, ...(discarded === undefined ? {} : { discarded }) };
  });
}
