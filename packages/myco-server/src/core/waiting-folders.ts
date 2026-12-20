import type { EnclosingFolder } from '@goondocks/myco-shared/member-protocol';
import type { WaitingRoot } from '../db/sessions/uncaptured-roots.js';

/** The fewest waiting repositories one folder is asked about as a group for. */
export const WAITING_GROUP_MIN = 3;

/** Waiting repositories of one machine that lie in one folder. */
export interface WaitingGroup { machineId: string; folder: EnclosingFolder; roots: readonly WaitingRoot[] }

const ordered = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const placeOf = (root: WaitingRoot, key: string): number => root.folders.findIndex(folder => folder.key === key);

/**
 * The folder that holds the most of `roots`, or null where none holds `WAITING_GROUP_MIN`. Of folders that hold as many,
 * the nearest wins: one that no repository lists behind another of them. Folders apart from each other go by key.
 */
function fullest(roots: readonly WaitingRoot[]): string | null {
  const held = new Map<string, number>();
  for (const root of roots) for (const key of new Set(root.folders.map(folder => folder.key))) held.set(key, (held.get(key) ?? 0) + 1);
  const most = Math.max(0, ...held.values());
  if (most < WAITING_GROUP_MIN) return null;
  const tied = new Set([...held].filter(([, holds]) => holds === most).map(([key]) => key));
  const behind = new Set(roots.flatMap(root => root.folders.filter(folder => tied.has(folder.key)).slice(1).map(folder => folder.key)));
  const nearest = [...tied].filter(key => !behind.has(key));
  return (nearest.length > 0 ? nearest : [...tied]).sort(ordered)[0]!;
}

/** Sorts waiting repositories into the folders they are asked about by, each machine apart: the fullest folder first, then the fullest of what is left. The order of `waiting` makes no difference. */
export function waitingGroups(waiting: readonly WaitingRoot[]): WaitingGroup[] {
  const machines = new Map<string, WaitingRoot[]>();
  for (const root of [...waiting].sort((a, b) => ordered(a.machineId, b.machineId) || ordered(a.rootKey, b.rootKey))) {
    machines.set(root.machineId, [...machines.get(root.machineId) ?? [], root]);
  }
  const groups: WaitingGroup[] = [];
  for (const [machineId, all] of machines) {
    let left = all;
    for (let key = fullest(left); key !== null; key = fullest(left)) {
      const roots = left.filter(root => placeOf(root, key!) >= 0);
      groups.push({ machineId, folder: roots[0]!.folders[placeOf(roots[0]!, key)]!, roots });
      left = left.filter(root => placeOf(root, key!) < 0);
    }
  }
  return groups;
}

/** The names two or more waiting repositories share. */
export function sharedNames(waiting: readonly WaitingRoot[]): ReadonlySet<string> {
  const seen = new Set<string>(), shared = new Set<string>();
  for (const { label } of waiting) (seen.has(label) ? shared : seen).add(label);
  return shared;
}
