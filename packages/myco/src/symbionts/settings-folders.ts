/**
 * Every settings folder a harness uses on this machine. A person with several accounts for one harness keeps a folder
 * per account and selects one with the harness's own variable (`settingsFolder.variable` in its manifest).
 *
 * Myco sets up, as it does the default folder: the folder the variable names in the environment Myco runs in, a
 * direct child of the home folder that holds every marker the manifest declares as a real entry of that type (no link
 * along it), and the folders the provision record holds because the person named them or provisioning set them up.
 * A scanned folder the person retired is excluded until they name it again. A child that holds the markers but fails
 * a check is reported with the reason, never written to.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '@myco/paths/home.js';
import { readProvisionRecord } from '../member/provision-record.js';
import { exclusiveSettingsFolders, exclusiveTranscriptDiscovery, canonicalFolder, pathInSettingsFolder, settingsVariableFolder, type SettingsFolder } from '../member/settings-folder-paths.js';
import type { SymbiontManifest, TranscriptDiscovery } from './manifest-schema.js';
import { BUNDLED_MANIFESTS } from './manifests.generated.js';

export interface SettingsFolderContext {
  env?: NodeJS.ProcessEnv;
  /** The working directory a relative variable is read against. */
  cwd?: string;
  homeDir?: string;
  /** Folders the person names now, absolute. */
  named?: readonly string[];
}

type FolderManifest = Pick<SymbiontManifest, 'name' | 'settingsFolder' | 'detectionDir' | 'configDir' | 'registration'>;

/** A direct child of the home folder that holds a harness's markers but fails a check, with the reason. */
export interface RejectedSettingsFolder { folder: string; reason: string }

interface HomeScan { found: string[]; rejected: RejectedSettingsFolder[] }

const homeOf = (env: NodeJS.ProcessEnv, homeDir?: string): string => homeDir ?? (env.HOME && env.HOME.length > 0 ? env.HOME : os.homedir());

function realDirectory(folder: string): string | null {
  try {
    return fs.statSync(folder).isDirectory() ? fs.realpathSync(folder) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw error;
  }
}

function defaultFolderOf(manifest: FolderManifest, home: string): string {
  return expandHome(manifest.settingsFolder?.path ?? manifest.detectionDir ?? `~/${manifest.configDir}`, home);
}

/** Why `relative` is not a real entry of the given type inside `folder` with no link along it, or null when it is. */
function markerProblem(folder: string, relative: string, type: 'file' | 'directory'): string | null {
  const parts = relative.split('/');
  let at = folder;
  for (const [index, part] of parts.entries()) {
    at = path.join(at, part);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(at); } catch { return `${relative} is missing`; }
    if (stat.isSymbolicLink()) return `${relative} is a link`;
    const last = index === parts.length - 1;
    if (last ? (type === 'file' ? !stat.isFile() : !stat.isDirectory()) : !stat.isDirectory()) return `${relative} is not a ${last ? type : 'directory'}`;
  }
  return null;
}

let snapshot: Map<string, HomeScan> | null = null;

/** Run `fn` with one read of the home folder per harness shared by every lookup inside it. */
export function withSettingsFolderSnapshot<T>(fn: () => T): T {
  if (snapshot !== null) return fn();
  snapshot = new Map();
  try { return fn(); } finally { snapshot = null; }
}

/** The direct children of the home folder that hold this harness's markers: those that pass every check, and those that fail one. */
function scanHome(manifest: FolderManifest, home: string): HomeScan {
  const key = `${home}\0${manifest.name}`;
  const held = snapshot?.get(key);
  if (held !== undefined) return held;
  const scan: HomeScan = { found: [], rejected: [] };
  const markers = manifest.settingsFolder?.markers;
  let entries: fs.Dirent[] = [];
  if (markers !== undefined) {
    try { entries = fs.readdirSync(home, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const declared = markers === undefined ? [] : [...markers.files.map(marker => [marker, 'file'] as const), ...markers.directories.map(marker => [marker, 'directory'] as const)];
  for (const entry of entries.filter((candidate) => candidate.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const folder = path.join(home, entry.name);
    if (!declared.every(([marker]) => fs.existsSync(path.join(folder, marker)))) continue;
    const problem = declared.map(([marker, type]) => markerProblem(folder, marker, type)).find((reason) => reason !== null)
      ?? heldTargetEscapes(manifest, { path: folder, origin: 'home' }, home).map((target) => `${path.relative(folder, target) || target} leads outside it`)[0];
    if (problem === undefined) scan.found.push(folder);
    else scan.rejected.push({ folder, reason: problem });
  }
  snapshot?.set(key, scan);
  return scan;
}

/**
 * The folders Myco sets up for this harness, its default one first: the default folder as the manifest names it, then
 * the variable's folder, the scanned folders and the recorded and named ones, each an existing directory, each named
 * by its identity (`canonicalFolder`), never the default folder again, and never one the person retired unless they
 * name it in this invocation.
 */
export function harnessSettingsFolders(manifest: FolderManifest, mycoHome: string, context: SettingsFolderContext = {}): SettingsFolder[] {
  const env = context.env ?? process.env;
  const home = homeOf(env, context.homeDir);
  const overrides = exclusiveSettingsFolders(manifest, manifest.name, mycoHome, env, context.cwd);
  if (overrides.length) return overrides;
  const defaultPath = defaultFolderOf(manifest, home);
  const folders: SettingsFolder[] = [{ path: defaultPath, origin: 'default' }];
  if (manifest.settingsFolder === undefined || manifest.settingsFolder.exclusive) return folders;
  const record = readProvisionRecord(mycoHome);
  const excluded = new Set((record?.excludedSettingsFolders?.[manifest.name] ?? []).map(canonicalFolder));
  const named = new Set((context.named ?? []).map(canonicalFolder));
  const seen = new Set([canonicalFolder(defaultPath)]);
  const add = (folder: string, origin: SettingsFolder['origin']): void => {
    if (realDirectory(folder) === null) return;
    const identity = canonicalFolder(folder);
    if (seen.has(identity) || (excluded.has(identity) && !named.has(identity))) return;
    seen.add(identity);
    folders.push({ path: identity, origin });
  };
  const variable = settingsVariableFolder(manifest, env, context.cwd);
  if (variable !== null) add(variable, 'variable');
  for (const folder of scanHome(manifest, home).found) add(folder, 'home');
  for (const folder of [...record?.settingsFolders?.[manifest.name] ?? [], ...context.named ?? []]) add(folder, 'recorded');
  return folders;
}

/** The folder the harness's variable names where Myco runs, when the person retired it. */
export function excludedVariableFolder(manifest: FolderManifest, mycoHome: string, context: Omit<SettingsFolderContext, 'named'> = {}): string | null {
  const variable = settingsVariableFolder(manifest, context.env ?? process.env, context.cwd);
  if (variable === null) return null;
  const identity = canonicalFolder(variable);
  return (readProvisionRecord(mycoHome)?.excludedSettingsFolders?.[manifest.name] ?? []).some((folder) => canonicalFolder(folder) === identity) ? identity : null;
}

/** Recorded folders of this harness that no longer exist as directories, as recorded. */
export function missingSettingsFolders(manifest: FolderManifest, mycoHome: string): string[] {
  return (readProvisionRecord(mycoHome)?.settingsFolders?.[manifest.name] ?? []).filter((folder) => realDirectory(folder) === null);
}

/** Direct children of the home folder that hold this harness's markers but fail a check, with the reason. */
export function rejectedSettingsFolders(manifest: FolderManifest, context: Omit<SettingsFolderContext, 'named'> = {}): RejectedSettingsFolder[] {
  if (manifest.settingsFolder === undefined) return [];
  const home = homeOf(context.env ?? process.env, context.homeDir);
  const own = canonicalFolder(defaultFolderOf(manifest, home));
  return scanHome(manifest, home).rejected.filter(({ folder }) => canonicalFolder(folder) !== own);
}

/** Where a path really lands: its deepest existing ancestor resolved through every link, with the rest appended. */
function landing(target: string): string | null {
  const rest: string[] = [];
  let probe = path.resolve(target);
  for (;;) {
    try {
      fs.lstatSync(probe);
      return path.join(fs.realpathSync(probe), ...rest);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' || path.dirname(probe) === probe) return null;
      rest.unshift(path.basename(probe));
      probe = path.dirname(probe);
    }
  }
}

/** Directories a registration can create inside a home that moves as a unit. */
export function registrationDirectories(manifest: FolderManifest, folder: SettingsFolder): string[] {
  const reg = manifest.registration;
  if (!manifest.settingsFolder?.exclusive || !reg) return [];
  const placed = (target: string) => pathInSettingsFolder(manifest, target, folder);
  const dirs = [reg.globalHooksTarget && path.dirname(placed(reg.globalHooksTarget)),
    reg.globalSkillsTarget && placed(reg.globalSkillsTarget), folder.path];
  return [...new Set(dirs.filter((dir): dir is string => !!dir && (dir === folder.path || dir.startsWith(folder.path + path.sep))))];
}

/** Remove only empty registration directories created by this installation. */
export function removeRegistrationDirectories(manifest: FolderManifest, folder: SettingsFolder, mycoHome: string): void {
  if (!manifest.settingsFolder?.exclusive) return;
  const owned = readProvisionRecord(mycoHome)?.createdDirectories?.[manifest.name] ?? [];
  for (const dir of registrationDirectories(manifest, folder)) {
    if (!owned.includes(canonicalFolder(dir))) continue;
    try { fs.rmdirSync(dir); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
}

/** The targets that would land outside `folder` once every link along them is followed. */
export function settingsFolderEscapes(folder: string, targets: readonly string[], allowNew = false): string[] {
  const root = allowNew ? landing(folder) : realDirectory(folder);
  if (root === null) return [...targets];
  return targets.filter((target) => {
    const lands = landing(target);
    return lands === null || (lands !== root && !lands.startsWith(root + path.sep));
  });
}

/**
 * The global targets a folder other than the default one holds for this harness (hooks, settings, skills, tools)
 * that would land outside it through a link. Targets the manifest keeps outside every folder are not the folder's.
 */
export function heldTargetEscapes(manifest: FolderManifest, folder: SettingsFolder, homeDir?: string): string[] {
  const reg = manifest.registration;
  if (folder.origin === 'default' || !reg) return [];
  const declared = [reg.globalHooksTarget, reg.globalSettingsTarget, reg.globalSkillsTarget, ...(reg.globalMcpTarget ?? []).map((entry) => entry.path)]
    .filter((target): target is string => typeof target === 'string');
  const held = [...new Set(declared.map((target) => pathInSettingsFolder(manifest, target, folder, homeDir)).filter((target, index) => target !== expandHome(declared[index]!, homeDir)))];
  return settingsFolderEscapes(folder.path, held, manifest.settingsFolder?.exclusive);
}

/**
 * The harness's declared transcript layout with roots in every folder Myco writes into: a root under its default
 * settings folder repeats inside each other admitted folder.
 */
export function transcriptDiscoveryOf(
  manifest: FolderManifest & Pick<SymbiontManifest, 'capture'>, mycoHome: string, env: NodeJS.ProcessEnv = process.env,
): TranscriptDiscovery | undefined {
  const discovery = manifest.capture?.transcriptDiscovery;
  if (discovery === undefined || manifest.settingsFolder === undefined) return discovery;
  const homeDir = homeOf(env);
  if (manifest.settingsFolder.exclusive) return exclusiveTranscriptDiscovery(manifest, manifest.name, discovery, mycoHome, env);
  const moved = harnessSettingsFolders(manifest, mycoHome, { env, homeDir }).slice(1).flatMap((folder) => discovery.roots.flatMap((root) => {
    const inFolder = pathInSettingsFolder(manifest, root, folder, homeDir);
    return inFolder === expandHome(root, homeDir) ? [] : [inFolder];
  }));
  return moved.length === 0 ? discovery : { ...discovery, roots: [...discovery.roots, ...new Set(moved)] };
}

/** An agent's transcript layout across its admitted settings folders, by manifest name, for a caller that reads history. */
export function folderTranscriptDiscovery(agent: string, mycoHome: string): TranscriptDiscovery | undefined {
  const manifest = BUNDLED_MANIFESTS.find((candidate) => candidate.name === agent);
  return manifest === undefined ? undefined : transcriptDiscoveryOf(manifest, mycoHome);
}

/** A folder as the person reads it: under the home folder with `~`. */
export function folderWords(folder: string, homeDir: string = homeOf(process.env)): string {
  return folder === homeDir ? '~' : folder.startsWith(homeDir + path.sep) ? `~${folder.slice(homeDir.length)}` : folder;
}

/** How Myco knows of a folder, in the person's terms. */
export function folderOriginWords(folder: SettingsFolder, variable?: string): string {
  switch (folder.origin) {
    case 'default': return 'default folder';
    case 'variable': return `named by ${variable ?? 'its variable'}`;
    case 'home': return 'found in the home folder';
    case 'recorded': return 'named or set up before';
  }
}
