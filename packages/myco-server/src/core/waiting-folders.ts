import type { EnclosingFolder } from '@goondocks/myco-shared/member-protocol';
import type { WaitingRoot } from '../db/sessions/uncaptured-roots.js';

/** The fewest waiting repositories one folder is asked about as a group for. */
export const WAITING_GROUP_MIN = 3;

/** Waiting repositories of one machine that lie in one folder. */
export interface WaitingGroup {
  machineId: string;
  folder: EnclosingFolder;
  /** The name of the folder around it, or null where no repository in it names one. */
  within: string | null;
  /** The repository in it that names both, which a choice of the folder is made by. */
  rootKey: string;
  /** Every waiting repository that names the folder: those a choice of it clears, also where another group holds some. */
  roots: readonly WaitingRoot[];
}

/**
 * Whether a waiting repository needs a person, or is only noted on its machine's page. One with a git remote is somebody's
 * project; a folder without one is as often a scratch copy, and nothing tells which project it would belong to.
 */
export const needsPerson = ({ remote }: Pick<WaitingRoot, 'remote'>): boolean => remote !== null;

const ordered = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const placeOf = (root: WaitingRoot, key: string): number => root.folders.findIndex(folder => folder.key === key);

/** The name of the folder around the one `key` names, as a repository in both tells it; null where it names none. */
export const folderAround = (folders: readonly EnclosingFolder[], key: string): string | null => {
  const at = folders.findIndex(folder => folder.key === key);
  return at < 0 ? null : folders[at + 1]?.name ?? null;
};

/**
 * The folder `roots` are asked about by first, or null where none holds `WAITING_GROUP_MIN`. A folder is asked about
 * instead of one inside it only where it holds that many the inner one does not. Of those left the outermost goes first,
 * then the fullest, then by key.
 */
function askedBy(roots: readonly WaitingRoot[]): string | null {
  const held = new Map<string, number>(), inside = new Map<string, Map<string, number>>();
  for (const root of roots) {
    const keys = [...new Set(root.folders.map(folder => folder.key))];
    keys.forEach((key, at) => {
      held.set(key, (held.get(key) ?? 0) + 1);
      const shared = inside.get(key) ?? new Map<string, number>();
      for (const inner of keys.slice(0, at)) shared.set(inner, (shared.get(inner) ?? 0) + 1);
      inside.set(key, shared);
    });
  }
  const stands = [...held].filter(([key, holds]) => holds >= WAITING_GROUP_MIN
    && [...inside.get(key)!].every(([inner, shared]) => held.get(inner)! < WAITING_GROUP_MIN || holds - shared >= WAITING_GROUP_MIN));
  const nested = new Set(stands.flatMap(([key]) => [...inside.get(key)!.keys()]));
  return stands.filter(([key]) => !nested.has(key)).sort((a, b) => b[1] - a[1] || ordered(a[0], b[0]))[0]?.[0] ?? null;
}

/** The folders of one machine that wait with no git remote. */
export interface RemotelessGroup {
  machineId: string;
  /** One of them, which a dismissal of them all names. */
  rootKey: string;
  roots: readonly WaitingRoot[];
}

/** The waiting folders with no git remote, those of each machine together. */
export function remotelessGroups(waiting: readonly WaitingRoot[]): RemotelessGroup[] {
  const machines = new Map<string, WaitingRoot[]>();
  for (const root of waiting) if (root.remote === null) machines.set(root.machineId, [...machines.get(root.machineId) ?? [], root]);
  return [...machines].map(([machineId, roots]) => ({ machineId, rootKey: roots[0]!.rootKey, roots }));
}

/** The folders around a waiting repository as its machine named them, the outermost first; null where it named none. */
export const placeWords = ({ folders }: Pick<WaitingRoot, 'folders'>): string | null =>
  folders.length === 0 ? null : folders.map(({ name }) => name).reverse().join('/');

/** Sorts waiting repositories into the folders they are asked about by, each machine apart, one folder after another from what is left. The order of `waiting` makes no difference. */
export function waitingGroups(waiting: readonly WaitingRoot[]): WaitingGroup[] {
  const machines = new Map<string, WaitingRoot[]>();
  for (const root of [...waiting].sort((a, b) => ordered(a.machineId, b.machineId) || ordered(a.rootKey, b.rootKey))) {
    const roots = machines.get(root.machineId);
    if (roots) roots.push(root); else machines.set(root.machineId, [root]);
  }
  const groups: WaitingGroup[] = [];
  for (const [machineId, all] of machines) {
    let left = all;
    for (let key = askedBy(left); key !== null; key = askedBy(left)) {
      const roots = all.filter(root => placeOf(root, key!) >= 0);
      const named = roots.find(root => folderAround(root.folders, key!) !== null) ?? roots[0]!;
      groups.push({ machineId, folder: named.folders[placeOf(named, key)]!, within: folderAround(named.folders, key), rootKey: named.rootKey, roots });
      left = left.filter(root => placeOf(root, key!) < 0);
    }
  }
  return groups;
}

/**
 * The folder that tells a waiting repository from the others of its name, or null for a name only one has: the shortest run of
 * neighbouring folders no other lies in, the nearest first. Where another lies in all of them, it is the shortest none
 * is shown by already. Two folders or more read as a path. Repositories that name the same folders read the same, and
 * no others do.
 */
export function tellingFolder(waiting: readonly WaitingRoot[]): (root: Pick<WaitingRoot, 'machineId' | 'rootKey'>) => string | null {
  const keyOf = (root: Pick<WaitingRoot, 'machineId' | 'rootKey'>): string => JSON.stringify([root.machineId, root.rootKey]);
  const named = new Map<string, WaitingRoot[]>(), shown = new Map<string, string>();
  for (const root of waiting) named.set(root.label, [...named.get(root.label) ?? [], root]);
  for (const roots of named.values()) {
    if (roots.length < 2) continue;
    const chains = new Map<string, { runs: string[]; keys: string[] }>();
    for (const root of roots) {
      const runs = folderRuns(root.folders), whole = runs.at(-1);
      if (whole !== undefined) chains.set(whole, { runs, keys: [...chains.get(whole)?.keys ?? [], keyOf(root)] });
    }
    // The shorter first: a chain's whole path lies in none before it, so one run is always left to show it by.
    const places = [...chains].sort(([a, { runs }], [b, { runs: others }]) => runs.length - others.length || ordered(a, b)).map(([, place]) => place);
    const lieIn = new Map<string, number>(), taken = new Set<string>();
    for (const { runs } of places) for (const run of new Set(runs)) lieIn.set(run, (lieIn.get(run) ?? 0) + 1);
    const show = (open: (run: string) => boolean) => ({ runs, keys }: (typeof places)[number]): void => {
      const run = shown.has(keys[0]!) ? undefined : runs.find(open);
      if (run !== undefined) { taken.add(run); for (const key of keys) shown.set(key, run); }
    };
    places.forEach(show(run => lieIn.get(run) === 1));
    places.forEach(show(run => !taken.has(run)));
  }
  return root => shown.get(keyOf(root)) ?? null;
}

/** Every run of neighbouring folders around a repository as a path, the shortest first, then the nearest. */
const folderRuns = (folders: readonly EnclosingFolder[]): string[] => folders.flatMap((_, more) =>
  folders.slice(more).map((_folder, at) => folders.slice(at, at + more + 1).map(({ name }) => name).reverse().join('/')));

/** The names that occur twice or more. */
export function sharedNames(names: Iterable<string>): ReadonlySet<string> {
  const seen = new Set<string>(), shared = new Set<string>();
  for (const name of names) (seen.has(name) ? shared : seen).add(name);
  return shared;
}
