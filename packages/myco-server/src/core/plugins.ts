/** The server's plugins: what people read of them, and what an administrator does to them. */
import { idStays, idTaken, readManifest } from '@goondocks/myco-shared/activity/manifest';
import { startedMembers } from '@goondocks/myco-shared/activity/handed-work';
import { MAX_PLUGINS, MYCO, type PluginList } from '@goondocks/myco-shared/activity/plugins';
import { rows } from '../db/index.js';
import { livePlugins, manifestsOf, readPlugins, removePlugin, savePlugin } from '../db/plugins/plugins.js';
import type { RelationalStore } from './adapters.js';

interface PluginAdministrator { env: { db: RelationalStore }; memberId: string; now: number }

/** Why a plugin was not saved or removed: what is wrong with its manifest, or that it does not fit the list as it is now. */
export type PluginRefused = { refused: 'manifest'; problems: string[] } | { refused: 'conflict' | 'not_found' | 'too_many'; detail: string };
const CHANGED: PluginRefused = { refused: 'conflict', detail: 'The plugins changed since this page read them. Nothing was saved; read them again' };

/** The list as session pages need it. Who added what is an administrator's to read. */
export async function pluginsFor(db: RelationalStore, admin: boolean): Promise<PluginList> {
  const list = await readPlugins(db);
  return admin ? list : { ...list, plugins: list.plugins.map(({ addedBy: _, ...plugin }) => plugin) };
}

/** The members of `BAGGAGE` a machine is to send of a session's start. */
export const startedMembersOf = async (db: RelationalStore): Promise<string[]> => startedMembers(manifestsOf(await rows(db, livePlugins.bind())));

export const pluginsAdministration = {
  plugins: ({ env }: PluginAdministrator) => readPlugins(env.db),
  /** Adds a plugin, or with `replaces` gives that one another manifest. Its id stays, because what is stored carries it. */
  async savePlugin({ env, memberId, now }: PluginAdministrator, { manifest, replaces, revision }: { manifest: string; replaces: string | null; revision: number }): Promise<{ id: string } | PluginRefused> {
    const held = await readPlugins(env.db);
    if (held.revision !== revision) return CHANGED;
    const live = held.plugins.filter(({ removedAt }) => removedAt === null).map((plugin) => plugin.manifest);
    if (replaces !== null && !live.some(({ id }) => id === replaces)) return { refused: 'not_found', detail: 'There is no such plugin' };
    const read = readManifest(manifest, [MYCO, ...live.filter(({ id }) => id !== replaces)]);
    if ('problems' in read) return { refused: 'manifest', problems: read.problems };
    const { plugin } = read;
    if (replaces !== null && plugin.id !== replaces) return { refused: 'manifest', problems: [idStays(replaces)] };
    if (replaces === null && live.some(({ id }) => id === plugin.id)) return { refused: 'manifest', problems: [idTaken(plugin.id)] };
    if (replaces === null && live.length >= MAX_PLUGINS) return { refused: 'too_many', detail: `A server has at most ${MAX_PLUGINS} plugins. Remove one first` };
    return await savePlugin(env.db, plugin, { memberId, now, revision }) ? { id: plugin.id } : CHANGED;
  },
  async removePlugin({ env, now }: PluginAdministrator, { id, revision }: { id: string; revision: number }): Promise<{ id: string } | PluginRefused> {
    return await removePlugin(env.db, id, { now, revision }) ? { id } : CHANGED;
  },
};
