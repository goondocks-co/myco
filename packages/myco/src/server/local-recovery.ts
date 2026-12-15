import fs from 'node:fs';
import path from 'node:path';
import { prepareRecoveredDeployment, type NativeSqlite } from '@goondocks/myco-server/native';
import { assertRecoveryTenantChoice, type RecoveryCredential, type RecoveryTenantMode } from '@goondocks/myco-server/recovery';
import { syncDirectoryForDurability } from '@myco/utils/atomic-write.js';
import { copyRecoveryBundle, preparedObjectKeys, restoredFleet } from './recovery-bundle.js';
import { withRecoveryDatabaseCopy } from './recovery-copy.js';
import { prepareRecoveryCredentials } from './recovery-credentials.js';
import { LocalVolume } from './local-volume.js';
import {
  DEFAULT_LOCAL_RECORD, resolveLocalPaths,
  writeLocalRecord, writeLocalSecrets, assertRecordServable, type LocalDeploymentPaths,
} from './local.js';

/** Moves the staged copy's logical-key objects to the keys the prepared database registers, so the volume published is the layout its rows name. */
function placeRestoredObjects(databasePath: string, blobDir: string): void {
  const moved = new Set<string>();
  for (const [logical, { objectKey }] of preparedObjectKeys(databasePath)) {
    if (objectKey === logical) continue;
    const from = path.join(blobDir, ...logical.split('/'));
    const to = path.join(blobDir, ...objectKey.split('/'));
    fs.renameSync(from, to);
    moved.add(path.dirname(to));
  }
  for (const directory of moved) syncDirectoryForDurability(directory);
}

/** Publish a complete native volume only after its data and selected credential policy verify. */
export async function restoreLocalDeployment(options: {
  source: string; secretsFile?: string; newCredentials?: boolean; port?: number; paths?: LocalDeploymentPaths; native?: NativeSqlite;
  /** Publish with a fresh sign-in secret and no sign-in credentials, for a Deployment that holds none. */
  newSignIn?: boolean; report?: (line: string) => void;
  tenantMode?: RecoveryTenantMode; sourceRetired?: boolean;
}): Promise<{ schemaVersion: number; rebuildEmbeddings: boolean; credentialsToReenter?: RecoveryCredential[] }> {
  assertRecoveryTenantChoice(options.tenantMode, options.sourceRetired);
  const paths = options.paths ?? resolveLocalPaths();
  const record = { ...DEFAULT_LOCAL_RECORD, port: options.port ?? DEFAULT_LOCAL_RECORD.port };
  assertRecordServable(record);
  return new LocalVolume(paths).exclusive(async () => {
    if (fs.existsSync(paths.root)) throw new Error('recovery requires a fresh local Deployment directory; existing data was not changed');
    const { secrets, key } = await prepareRecoveryCredentials({ ...options, fork: options.tenantMode === 'fork' });
    const stagingHome = fs.mkdtempSync(path.join(path.dirname(paths.root), '.local-restore-'));
    fs.chmodSync(stagingHome, 0o700);
    try {
      const staging = resolveLocalPaths(stagingHome);
      const manifest = await copyRecoveryBundle(options.source, staging.root, options.report);
      // The fleet is the one recorded setting a native restore carries; its network settings stay this Deployment's own.
      const carried = restoredFleet(manifest.snapshot!.configuration);
      const published = carried.fleet === null ? record : { ...record, fleet: carried.fleet };
      assertRecordServable(published);
      const restored = await withRecoveryDatabaseCopy(staging.databasePath, manifest.snapshot!.database, async copy => {
        const { discarded, ...prepared } = await prepareRecoveredDeployment(copy, { native: options.native, tenantMode: options.tenantMode ?? 'replacement',
          destination: 'local', source: manifest.source.target, credentials: options.newCredentials ? 'discard' : { key } });
        if (prepared.rebuildEmbeddings) options.report?.('Embedding rebuild required before semantic search is ready');
        placeRestoredObjects(copy.databasePath, staging.blobDir);
        fs.renameSync(copy.databasePath, staging.databasePath);
        return { ...prepared, ...(discarded === undefined ? {} : { credentialsToReenter: discarded }) };
      });
      writeLocalSecrets(secrets, staging);
      writeLocalRecord(published, staging);
      options.report?.(carried.report);
      fs.renameSync(path.join(staging.root, 'recovery.json'), path.join(staging.root, 'recovered-from.json'));
      fs.rmSync(path.join(staging.root, '.recovery.lock'));
      for (const file of [staging.databasePath, staging.secretsFile, staging.recordFile]) {
        const fd = fs.openSync(file, 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      syncDirectoryForDurability(staging.root);
      fs.renameSync(staging.root, paths.root);
      syncDirectoryForDurability(path.dirname(paths.root));
      return restored;
    } finally { fs.rmSync(stagingHome, { recursive: true, force: true }); }
  });
}
