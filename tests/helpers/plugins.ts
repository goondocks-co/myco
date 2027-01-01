/** Two tools' manifests, and a server that has them added. */
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import type { PluginList } from '@goondocks/myco-shared/activity/plugins';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { readPlugins, savePlugin } from '@myco-server-worker/db/plugins/plugins.js';
import hypha from '../fixtures/plugins/hypha.json';
import routr from '../fixtures/plugins/routr.json';

export const HYPHA = hypha as PluginManifest;
export const ROUTR = routr as PluginManifest;

/** `GET /api/plugins` of a server that has these. */
export const pluginList = (...manifests: PluginManifest[]): PluginList =>
  ({ revision: manifests.length, plugins: manifests.map((manifest) => ({ manifest, addedAt: 1, removedAt: null })) });

export async function addPlugins(db: RelationalStore, ...manifests: PluginManifest[]): Promise<void> {
  for (const manifest of manifests) {
    if (!await savePlugin(db, manifest, { memberId: 'mem_machine_1', now: 1, revision: (await readPlugins(db)).revision })) throw new Error(`${manifest.id} was not added`);
  }
}
