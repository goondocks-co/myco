import fs from 'node:fs';
import path from 'node:path';

export interface FilesystemWitness {
  at: string;
  kind: 'root' | 'ancestor' | 'directory' | 'file';
  stamp: string;
}

const ABSENT_ROOT = 'absent';
const ROOT_LINK_PREFIX = 'link:';
const rootMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

function stamp(at: string, kind: FilesystemWitness['kind'], stat = kind === 'directory'
  ? fs.statSync(at, { bigint: true }) : fs.lstatSync(at, { bigint: true })): string {
  const identity = [stat.dev, stat.ino];
  if (kind === 'root') {
    const birthtime = stat.birthtimeNs ?? 0n;
    if (birthtime !== 0n) return [...identity, birthtime].join(':');
    const parent = fs.lstatSync(path.dirname(at), { bigint: true });
    return [...identity, birthtime, parent.mtimeNs, parent.ctimeNs].join(':');
  }
  return ((kind === 'ancestor' || kind === 'directory')
    ? [...identity, stat.mtimeNs, stat.ctimeNs]
    : [...identity, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs]).join(':');
}

/** File metadata and root topology validate derived identity indexes. */
export function filesystemWitnesses(roots: readonly string[], files: readonly string[] = [], directories: readonly string[] = []): FilesystemWitness[] {
  const paths = new Map<string, FilesystemWitness['kind']>();
  const physical = roots.flatMap(root => {
    try { return [root, fs.realpathSync.native(root)]; } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [root];
      throw error;
    }
  });
  // A path component is witnessed by its identity, as `rootTopologyWitnesses` does: its modification time changes
  // whenever a neighbour is created beside the repository (a shared temp or home folder), which replaces nothing.
  for (const root of physical) {
    paths.set(root, 'root');
    for (let parent = path.dirname(root); ; parent = path.dirname(parent)) {
      paths.set(parent, 'root');
      if (path.dirname(parent) === parent) break;
    }
  }
  for (const directory of directories) paths.set(directory, 'ancestor');
  for (const file of files) paths.set(file, 'file');
  return [...paths].flatMap(([at, kind]) => {
    try { return [{ at, kind, stamp: stamp(at, kind) }]; } catch (error) {
      if (kind !== 'file' && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
      throw error;
    }
  });
}

function rootTopologyStamp(at: string): string {
  let stat: fs.BigIntStats;
  try { stat = fs.lstatSync(at, { bigint: true }); }
  catch (error) {
    if (rootMissing(error)) return ABSENT_ROOT;
    throw error;
  }
  const root = stamp(at, 'root', stat);
  // A link's target can change without changing the identity of the link itself.
  if (!stat.isSymbolicLink()) return root;
  let target: string;
  try { target = fs.realpathSync.native(at); }
  catch (error) {
    if (rootMissing(error)) return ROOT_LINK_PREFIX + JSON.stringify([root, ABSENT_ROOT]);
    throw error;
  }
  return ROOT_LINK_PREFIX + JSON.stringify([root, target, stamp(target, 'root')]);
}

/** A changed or unreadable witness invalidates derived state. */
export function filesystemWitnessesCurrent(witnesses: readonly FilesystemWitness[]): boolean {
  try {
    return witnesses.every(({ at, kind, stamp: expected }) =>
      (kind === 'root' && (expected === ABSENT_ROOT || expected.startsWith(ROOT_LINK_PREFIX))
        ? rootTopologyStamp(at) : stamp(at, kind)) === expected);
  } catch { return false; }
}

/** Root and ancestor identities detect replacement of any repository path component. */
export function rootTopologyWitnesses(roots: readonly string[]): FilesystemWitness[] {
  const paths = new Set<string>();
  for (const root of roots) {
    for (let at = root; ; at = path.dirname(at)) {
      paths.add(at);
      if (path.dirname(at) === at) break;
    }
  }
  return [...paths].map(at => ({ at, kind: 'root', stamp: rootTopologyStamp(at) }));
}
