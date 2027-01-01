/** What held capture says of the repository it came from, for the join and the doctor: no hook reads it. */
import { decisionOf, gitFolderId, sameRemote, type HeldFrom } from './git-folders.js';
import { heldKeysForRoot, moveHeld, noted, withAway, withPendingForRoot, writeMeta, type HeldJoin, type PendingMeta } from './pending.js';
import { deploymentUrl } from './registry.js';
import type { MemberRoutingIdentity } from './routing.js';
import { MemberSpool } from './spool.js';

/** What is held for `root` alone: nothing else's is opened, and no other's lock is taken. */
const heldAt = <T>(root: string, serverUrl: string, mycoHome: string, fn: (rootKey: string, dir: string, meta: PendingMeta) => T): T[] =>
  withPendingForRoot(root, serverUrl, mycoHome, fn, false, heldKeysForRoot(root, serverUrl, mycoHome));

/** The remote noted with everything held for the repository at `root` on one Deployment; null where any of it has none, or they differ. */
export function heldRemote(root: string, serverUrl: string, mycoHome: string): string | null {
  const remotes = new Set(heldAt(root, serverUrl, mycoHome, (_rootKey, _dir, meta) => noted(meta)));
  return remotes.size === 1 ? [...remotes][0]! : null;
}

/** Whether something held for `root` came from another repository than the one there now, whose remote is `remote`, or does not say. */
export function heldFromAnother(root: string, serverUrl: string, remote: string, mycoHome: string): boolean {
  const id = gitFolderId(root);
  return heldAt(root, serverUrl, mycoHome, (_rootKey, _dir, { from }) =>
    from === undefined || !sameRemote(from.remote, remote) && (id === null || from.id !== id)).some(Boolean);
}

/** Whether the repository capture was held `from` was kept out since, or sends elsewhere than to `route`, in the folder it was moved to. */
export function decidedOtherwise(from: HeldFrom | undefined, route: Pick<MemberRoutingIdentity, 'serverUrl'> & { projectId?: string }, mycoHome: string): boolean {
  const decided = from?.id ? decisionOf(from.id, mycoHome) : null;
  return decided !== null && (decided === 'unavailable' || decided.left !== undefined || deploymentUrl(decided.serverUrl!) !== deploymentUrl(route.serverUrl)
    || route.projectId !== undefined && decided.projectId !== route.projectId);
}

/** Move what was held for a repository that is away into its Project's spool. The record count; null where nothing there is to be moved. */
export const deliverHeld = (held: HeldJoin, route: MemberRoutingIdentity, opts: { mycoHome: string; now: number }): number | null =>
  withAway(held, opts.mycoHome, (_dir, meta) => noted(meta) === held.from?.remote ? moveHeld(held.rootKey, new MemberSpool(route, { mycoHome: opts.mycoHome }), opts) : null);

/** Note that the Project of what is held for a repository that is away was asked for, so that it rests before the next time. */
export function noteLooked(held: HeldJoin, under: string | undefined, opts: { mycoHome: string; now: number }): void {
  withAway(held, opts.mycoHome, (dir, meta) => writeMeta(dir, { ...meta, looked: { at: opts.now, under } }));
}
