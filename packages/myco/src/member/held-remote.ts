/** What is noted of a repository beside its held capture, for the join and the doctor: no hook reads it. */
import { withPendingForRoot } from './pending.js';

/** The remote noted with everything held for the repository at `root` on one Deployment; null where any of it has none, or they differ. */
export function heldRemote(root: string, serverUrl: string, mycoHome: string): string | null {
  const remotes = new Set(withPendingForRoot(root, serverUrl, mycoHome, (_rootKey, _dir, meta) => meta.remote ?? null, false));
  return remotes.size === 1 ? [...remotes][0]! : null;
}
