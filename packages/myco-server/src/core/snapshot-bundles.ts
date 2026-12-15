/** Verifies the archive bundles of a recovery snapshot against the objects copied beside it. */
import type { BlobStore, RelationalStore } from './adapters.js';
import { verifyBundleArtifact } from './archive-bundle.js';
import type { DatabaseFile } from '../db/recovery/database-file.js';
import { bundleLocators, bundleProofs, snapshotBundles } from '../db/recovery/snapshot-bundles.js';
import { holdsTable } from '../db/recovery/snapshot-check.js';
import { registeredObjects } from '../db/recovery/snapshot-objects.js';

const refuse = (verb: string) => (): never => { throw new Error(`recovery verification cannot ${verb} objects`); };

/**
 * Every copied bundle must resolve each logical locator before a recovery artifact is complete. `file` and `db` read
 * the same snapshot; `artifact` holds its objects under their artifact keys.
 */
export async function verifySnapshotBundles(file: DatabaseFile, db: RelationalStore, artifact: BlobStore): Promise<void> {
  if (!holdsTable(file, 'archive_bundles')) return;
  const artifactKeys = new Map([...registeredObjects(file)].map(row => [row.source, row.key]));
  const at = <T>(key: string, read: (held: string) => Promise<T | null>): Promise<T | null> => {
    const held = artifactKeys.get(key);
    return held === undefined ? Promise.resolve(null) : read(held);
  };
  const blobs: BlobStore = {
    head: key => at(key, held => artifact.head(held)),
    get: (key, options) => at(key, held => artifact.get(held, options)),
    put: refuse('publish'), delete: refuse('delete'), list: refuse('list'),
  };
  const locators = bundleLocators(file);
  try {
    for (const bundle of snapshotBundles(file)) {
      const proofs = bundleProofs(file, bundle);
      const named = locators.forBundle(bundle.project_id, bundle.id);
      if (named.length > Number(bundle.entry_count)) throw new Error('content_bundle_entry_invalid');
      await verifyBundleArtifact({ db, blobs }, bundle, proofs, named);
    }
  } finally { locators.close(); }
}
