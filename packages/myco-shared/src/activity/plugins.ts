/** Myco's own plugin, which is part of it, and those an administrator added to a server as the server tells them. */
import type { PluginManifest } from './contract.js';
import myco from './myco.json';

/** How Myco describes its own calls. It is no entry of anybody's list. */
export const MYCO: PluginManifest = myco;

/** The most plugins a server has at once. */
export const MAX_PLUGINS = 20;

export interface SavedPlugin {
  manifest: PluginManifest;
  addedAt: number;
  /** Who added it, for an administrator; null where that person is no longer on the server. */
  addedBy?: string | null;
  /** When it was taken out. Its words stay for what was stored while it was there, and no new call is its. */
  removedAt: number | null;
}
/** Every plugin a server has or had. A change names the revision it was made from. */
export interface PluginList { revision: number; plugins: SavedPlugin[] }

/** What session pages take words from: Myco's own, then the server's in the order they were added. */
export const declaredPlugins = (list: Pick<PluginList, 'plugins'> | undefined): PluginManifest[] => [MYCO, ...(list?.plugins ?? []).map(({ manifest }) => manifest)];
