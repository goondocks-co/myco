/**
 * Where a harness's manifest home paths land when a person moves its settings folder: a path under the default
 * folder, or one the declaration carries, moves into the folder; any other path stays where the manifest puts it.
 * Reads nothing beyond the provision record and the environment, so the hooks can use it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandHome, resolveMycoHome } from '../paths/home.js';
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import { readProvisionRecord } from './provision-record.js';

/**
 * How Myco knows of a folder. `default` is the harness's own; `variable` is named by the harness's variable in this
 * environment; `home` was found directly in the home folder by the harness's markers; `recorded` was named by the
 * person or set up before.
 */
export type SettingsFolderOrigin = 'default' | 'variable' | 'home' | 'recorded';

export interface SettingsFolder {
  /** The folder, absolute. */
  path: string;
  origin: SettingsFolderOrigin;
}

/**
 * A path's identity on this machine: its deepest existing ancestor resolved through every link, with the rest
 * appended, so every spelling of one folder or file (an alias, a linked parent) names it the same way, whether or not
 * it exists yet.
 */
export function canonicalFolder(target: string): string {
  const rest: string[] = [];
  let probe = path.resolve(target);
  for (;;) {
    try {
      return path.join(fs.realpathSync(probe), ...rest);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || path.dirname(probe) === probe) return path.join(probe, ...rest);
      rest.unshift(path.basename(probe));
      probe = path.dirname(probe);
    }
  }
}

/** The part of a manifest's `settingsFolder` declaration that places paths. */
export interface SettingsFolderPlacement {
  settingsFolder?: { path: string; variable: string; exclusive?: boolean; carries?: Record<string, string> };
}

/**
 * A manifest home path resolved for `folder`. In the default folder every path resolves where the manifest puts it;
 * in any other, including the default folder named by the variable, paths under it and carried paths move into it.
 */
export function pathInSettingsFolder(manifest: SettingsFolderPlacement, target: string, folder: SettingsFolder, homeDir?: string): string {
  const declared = manifest.settingsFolder;
  if (declared === undefined || folder.origin === 'default') return expandHome(target, homeDir);
  if (target === declared.path) return folder.path;
  if (target.startsWith(`${declared.path}/`)) return path.join(folder.path, target.slice(declared.path.length + 1));
  const carried = declared.carries?.[target];
  return carried === undefined ? expandHome(target, homeDir) : path.join(folder.path, carried);
}

/**
 * The folder a harness's variable names, as the harness reads it: an absolute value as is, a relative one against the
 * working directory of the process that reads it. A `~` is not expanded. Null when the variable is unset or blank.
 */
export function settingsVariableFolder(manifest: SettingsFolderPlacement, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  const name = manifest.settingsFolder?.variable;
  const value = name === undefined ? undefined : env[name]?.trim();
  return value ? path.resolve(cwd, value) : null;
}

/**
 * Every folder beyond the default ones that a harness on this machine uses for its settings: those the provision record
 * holds and those the harnesses' variables name in this environment.
 */
export function movedSettingsFolders(mycoHome: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const recorded = Object.values(readProvisionRecord(mycoHome)?.settingsFolders ?? {}).flat();
  const named = Object.values(HOOK_CONFIG).flatMap((config) => {
    const folder = settingsVariableFolder(config, env, cwd);
    return folder === null ? [] : [folder];
  });
  return [...new Set([...recorded, ...named])];
}

/** Active and previously provisioned homes take the place of an implicit default. */
export function exclusiveSettingsFolders(manifest: SettingsFolderPlacement, agent: string, mycoHome?: string,
  env = process.env, cwd = process.cwd()): SettingsFolder[] {
  if (!manifest.settingsFolder?.exclusive) return [];
  const named = settingsVariableFolder(manifest, env, cwd);
  const recorded = readProvisionRecord(mycoHome ?? resolveMycoHome({ env, cwd }))?.settingsFolders?.[agent] ?? [];
  const folders: SettingsFolder[] = named === null ? [] : [{ path: canonicalFolder(named), origin: 'variable' }];
  for (const folder of recorded) {
    const path = canonicalFolder(folder);
    if (!folders.some(entry => entry.path === path)) folders.push({ path, origin: 'recorded' });
  }
  return folders;
}

/** Both hook lookup and activity scans resolve the transcript roots of an exclusive home here. */
export function exclusiveTranscriptDiscovery<T extends { roots: string[] }>(manifest: SettingsFolderPlacement, agent: string,
  discovery: T, mycoHome?: string, env = process.env): T {
  const folders = exclusiveSettingsFolders(manifest, agent, mycoHome, env);
  if (folders.length === 0) return discovery;
  return { ...discovery, roots: folders.flatMap(folder => discovery.roots.map(root => pathInSettingsFolder(manifest, root, folder, env.HOME))) };
}
