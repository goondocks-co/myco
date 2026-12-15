/** The archive bundles a recovery snapshot holds, each with its proofs and the events that name an entry of it. */
import { ARCHIVE_BUNDLE_ENTRIES, type BundleEntryIdentity } from '../../core/archive-bundle.js';
import { composedStatements } from '../composed-statements.js';
import { read, write } from '../index.js';
import type { DatabaseFile } from './database-file.js';

export const RECOVERY_LOCATOR_PAGE_ROWS = 256;
const INVENTORY_TABLE = 'temp.recovery_bundle_locator_inventory';
/** A damaged snapshot can hold no envelope hash; the null reaches verification, where no entry matches it. */
type LocatorRow = { project_id: string; event_id: string; envelope_hash: string; token_id: string };

const locatorPage = read<[project: string, event: string, limit: number], LocatorRow & { bundle_id: number | null; bundle_entry: number | null }>({
  name: 'snapshotFile.locators', sql: `SELECT project_id,event_id,bundle_id,bundle_entry,envelope_hash,token_id
  FROM events WHERE (project_id,event_id)>(?1,?2) ORDER BY project_id,event_id LIMIT ?3` });
// The temporary table exists only while a snapshot is verified, so its statements are defined when first asked for.
const inventoryWrites = composedStatements<never, 'write'>('snapshotFile.locatorInventoryWrite');
const inventoryReads = composedStatements<LocatorRow & { entry: number }, 'read'>('snapshotFile.locatorInventoryRead');
const change = (sql: string) => inventoryWrites(sql, name => write({ name, sql }));
const lookup = (sql: string) => inventoryReads(sql, name => read({ name, sql }));

/** Indexes every bundle locator by its bundle, in one bounded pass over the snapshot's events, until it is closed. */
export function bundleLocators(file: DatabaseFile): { forBundle(projectId: string, bundleId: number): BundleEntryIdentity[]; close(): void } {
  file.run(change(`CREATE TABLE ${INVENTORY_TABLE} (
    project_id TEXT NOT NULL,bundle_id INTEGER NOT NULL,event_id TEXT NOT NULL,entry INTEGER NOT NULL,
    envelope_hash TEXT,token_id TEXT NOT NULL,PRIMARY KEY(project_id,bundle_id,event_id)) WITHOUT ROWID`).bind());
  const close = () => file.run(change(`DROP TABLE ${INVENTORY_TABLE}`).bind());
  try {
    const insert = change(`INSERT INTO ${INVENTORY_TABLE}(project_id,bundle_id,event_id,entry,envelope_hash,token_id) VALUES(?1,?2,?3,?4,?5,?6)`);
    file.together(() => {
      for (let project = '', event = ''; ;) {
        const page = file.all(locatorPage.bind(project, event, RECOVERY_LOCATOR_PAGE_ROWS));
        for (const row of page) {
          if (row.bundle_id === null) continue;
          if (!Number.isSafeInteger(row.bundle_id) || !Number.isSafeInteger(row.bundle_entry) || row.bundle_entry! < 0) {
            throw new Error('content_bundle_entry_invalid');
          }
          file.run(insert.bind(row.project_id, row.bundle_id, row.event_id, row.bundle_entry, row.envelope_hash, row.token_id));
        }
        const last = page.at(-1);
        if (last === undefined) return;
        project = last.project_id; event = last.event_id;
      }
    });
    if (file.first(lookup(`SELECT i.* FROM ${INVENTORY_TABLE} i LEFT JOIN archive_bundles a
      ON a.id=i.bundle_id AND a.project_id=i.project_id WHERE a.id IS NULL LIMIT 1`).bind()) !== null) throw new Error('event_content_reference_invalid');
  } catch (error) { close(); throw error; }
  const ofBundle = lookup(`SELECT * FROM ${INVENTORY_TABLE} WHERE project_id=?1 AND bundle_id=?2 ORDER BY event_id LIMIT ?3`);
  return {
    forBundle: (projectId, bundleId) => file.all(ofBundle.bind(projectId, bundleId, ARCHIVE_BUNDLE_ENTRIES + 1)).map(row => ({
      projectId: row.project_id, entry: row.entry, kind: 'event', resourceId: row.event_id, tokenId: row.token_id,
      eventId: row.event_id, envelopeHash: row.envelope_hash,
    })),
    close,
  };
}

export interface SnapshotBundle {
  id: number; project_id: string; session_id: string; token_id: string; event_id: string; envelope_hash: string;
  archive_key: string; receipt_key: string; digest: string; size: number; version: number; entry_count: number;
}
const bundles = read<[], SnapshotBundle>({ name: 'snapshotFile.bundles', sql: 'SELECT * FROM archive_bundles ORDER BY id' });
const proofs = read<[project: string, archiveKey: string, receiptKey: string], Record<string, unknown>>({ name: 'snapshotFile.bundleProofs',
  sql: 'SELECT * FROM registered_content_proofs WHERE project_id=?1 AND (key=?2 OR key=?3)' });

export const snapshotBundles = (file: DatabaseFile): Iterable<SnapshotBundle> => file.each(bundles.bind());
export const bundleProofs = (file: DatabaseFile, bundle: SnapshotBundle): Record<string, unknown>[] =>
  file.all(proofs.bind(bundle.project_id, bundle.archive_key, bundle.receipt_key));
