/** The plugins an administrator added to the server. A change is made to the list as its maker read it, or not at all. */
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import type { PluginList } from '@goondocks/myco-shared/activity/plugins';
import type { RelationalStore } from '../../core/adapters.js';
import { commit, read, readSet, write } from '../index.js';

interface PluginRow { manifest: string; revision: number; added_by: string; added_at: number; removed_at: number | null }

/** Every change raises one row's revision and no row is ever deleted, so their sum names one state of the list. */
const REVISION = '(SELECT COALESCE(SUM(revision),0) FROM plugins)';
const everyPlugin = read<[], PluginRow>({ name: 'plugins.every', sql: 'SELECT manifest,revision,added_by,added_at,removed_at FROM plugins ORDER BY removed_at IS NOT NULL,added_at,id' });
/** The manifests calls are read by, in the order they were added. */
export const livePlugins = read<[], { manifest: string }>({ name: 'plugins.live', sql: 'SELECT manifest FROM plugins WHERE removed_at IS NULL ORDER BY added_at,id' });
export const manifestsOf = (rows: readonly { manifest: string }[]): PluginManifest[] => rows.map(({ manifest }) => JSON.parse(manifest) as PluginManifest);

/** The list, with who added each. */
export async function readPlugins(db: RelationalStore): Promise<PluginList> {
  const [rows] = await readSet(db, everyPlugin.bind());
  return { revision: rows.reduce((sum, { revision }) => sum + revision, 0),
    plugins: rows.map(({ manifest, added_by, added_at, removed_at }) => ({ manifest: JSON.parse(manifest) as PluginManifest, addedBy: added_by, addedAt: added_at, removedAt: removed_at })) };
}

const save = write<[id: string, manifest: string, member: string, now: number, revision: number], { id: string }>({ name: 'plugins.save', sql:
  `INSERT INTO plugins(id,manifest,revision,added_by,added_at,updated_at) SELECT ?1,?2,1,?3,?4,?4 WHERE ${REVISION}=?5
    ON CONFLICT(id) DO UPDATE SET manifest=excluded.manifest,revision=plugins.revision+1,updated_at=excluded.updated_at,removed_at=NULL,
      added_by=CASE WHEN plugins.removed_at IS NULL THEN plugins.added_by ELSE excluded.added_by END,
      added_at=CASE WHEN plugins.removed_at IS NULL THEN plugins.added_at ELSE excluded.added_at END
    RETURNING id` });
const remove = write<[id: string, now: number, revision: number], { id: string }>({ name: 'plugins.remove', sql:
  `UPDATE plugins SET removed_at=?2,updated_at=?2,revision=revision+1 WHERE id=?1 AND removed_at IS NULL AND ${REVISION}=?3 RETURNING id` });

/** Adds a plugin, or puts its manifest in place of the one it has. False where the list is no longer at `revision`. */
export async function savePlugin(db: RelationalStore, manifest: PluginManifest, { memberId, now, revision }: { memberId: string; now: number; revision: number }): Promise<boolean> {
  const [saved] = await commit(db, save.bind(manifest.id, JSON.stringify(manifest), memberId, now, revision));
  return saved.results.length === 1;
}

/** Takes a plugin out. False where it is not there, or the list is no longer at `revision`. */
export async function removePlugin(db: RelationalStore, id: string, { now, revision }: { now: number; revision: number }): Promise<boolean> {
  const [removed] = await commit(db, remove.bind(id, now, revision));
  return removed.results.length === 1;
}
