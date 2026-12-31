/** What held capture says of the repository it came from, for the join and the doctor: no hook reads it. */
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { LifecycleLock } from '../utils/lifecycle-lock.js';
import { rootKeyFor } from './auto-join.js';
import { decisionOf, gitFolderId, sameRemote } from './git-folders.js';
import { heldKeysForRoot, moveHeld, noted, pendingRoot, withPendingForRoot, writeMeta } from './pending.js';
import { deploymentUrl } from './registry.js';
import type { MemberRoutingIdentity } from './routing.js';
import { MemberSpool } from './spool.js';
import { pathIsAbsent } from './store.js';

/** What is held for `root` alone: nothing else's is opened, and no other's lock is taken. */
const heldAt: typeof withPendingForRoot = (root, serverUrl, mycoHome, fn, locked) =>
  withPendingForRoot(root, serverUrl, mycoHome, fn, locked, heldKeysForRoot(root, serverUrl, mycoHome));

/** The remote noted with everything held for the repository at `root` on one Deployment; null where any of it has none, or they differ. */
export function heldRemote(root: string, serverUrl: string, mycoHome: string): string | null {
  const remotes = new Set(heldAt(root, serverUrl, mycoHome, (_rootKey, _dir, meta) => noted(meta), false));
  return remotes.size === 1 ? [...remotes][0]! : null;
}

/** Whether something held for `root` came from another repository than the one there now, whose remote is `remote`, or does not say. */
export function heldFromAnother(root: string, serverUrl: string, remote: string, mycoHome: string): boolean {
  const id = gitFolderId(root);
  return heldAt(root, serverUrl, mycoHome, (_rootKey, _dir, { from }) =>
    from === undefined || !sameRemote(from.remote, remote) && (id === null || from.id !== id), false).some(Boolean);
}

/** Whether a repository this was held for at `root` was kept out since, or sends elsewhere than to `route`, in the folder it was moved to. */
export function decidedOtherwise(root: string, route: Pick<MemberRoutingIdentity, 'serverUrl'> & { projectId?: string }, mycoHome: string): boolean {
  return heldAt(root, route.serverUrl, mycoHome, (_rootKey, _dir, { from }) => {
    const decided = from?.id ? decisionOf(from.id, mycoHome) : null;
    return decided !== null && (decided === 'unavailable' || decided.left !== undefined || deploymentUrl(decided.serverUrl!) !== deploymentUrl(route.serverUrl)
      || route.projectId !== undefined && decided.projectId !== route.projectId);
  }, false).some(Boolean);
}

/**
 * Move what was held for `root` from the repository of `remote` into its Project's spool, where the folder is still gone.
 * Both are read under the lock a hook appends under. The record count; null where nothing there is to be moved, and
 * `busy` while a hook appends.
 */
export function deliverHeld(root: string, remote: string, route: MemberRoutingIdentity, opts: { mycoHome: string; now: number }): number | null | 'busy' {
  const moved = moveFrom(root, remote, route, opts);
  if (moved !== null) return moved;
  const lock = LifecycleLock.acquire(path.join(pendingRoot(opts.mycoHome), `.${rootKeyFor(root, opts.mycoHome)}.lock`), { command: 'myco member held delivery' });
  if (!lock.acquired) return 'busy';
  lock.lock.release();
  return moveFrom(root, remote, route, opts);
}

function moveFrom(root: string, remote: string, route: MemberRoutingIdentity, opts: { mycoHome: string; now: number }): number | null {
  const moved = heldAt(root, route.serverUrl, opts.mycoHome, (rootKey, _dir, meta) =>
    noted(meta) === remote && pathIsAbsent(root) ? moveHeld(rootKey, new MemberSpool(route, { mycoHome: opts.mycoHome }), opts) : null).filter((count) => count !== null);
  return moved.length === 0 ? null : moved.reduce((sum, count) => sum + count, 0);
}

/** Note that the Project of what is held for `root` was asked for, so that it rests before the next time. */
export function noteLooked(root: string, serverUrl: string, under: string | undefined, opts: { mycoHome: string; now: number }): void {
  heldAt(root, serverUrl, opts.mycoHome, (_rootKey, dir, meta) => {
    const looked = { at: opts.now, under };
    if (!isDeepStrictEqual(meta.looked, looked)) writeMeta(dir, { ...meta, looked });
  });
}
