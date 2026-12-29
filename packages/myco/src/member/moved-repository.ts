/**
 * A repository whose folder was renamed or moved keeps what was decided for it: one that is connected goes on sending to
 * the same Project on the same server, and one that was left or kept out stays out.
 */
import { canonicalRootIdentity } from '../utils/git-files.js';
import { clearLeft, listLeftRepositories, markLeft, rootKeyFor } from './auto-join.js';
import { gitFolderId, movedFrom, noteGitFolders } from './git-folders.js';
import { acquireRegistryLock, disconnectRootBindings, listRegistryEntriesResult, readRegistryEntryResult, withRegistryLock, writeRegistryEntry } from './registry.js';

/** Notes where every connected and kept-out repository is, for a machine that connected them before Myco noted it. */
export function noteRepositoryFolders(mycoHome: string): void {
  const roots = [...listRegistryEntriesResult(mycoHome).entries.map((entry) => entry.root),
    ...listLeftRepositories(mycoHome).flatMap((mark) => 'error' in mark || mark.root === undefined ? [] : [mark.root])];
  if (roots.length > 0) withRegistryLock(() => noteGitFolders(roots, mycoHome, { unnoted: true }), mycoHome);
}

/**
 * Bring what was decided for a repository to the folder it was moved to. `busy` where it was moved and that cannot be
 * read, or the registry is held: nothing may be captured there until what was decided for it is known. A folder that holds a decision of its own
 * keeps it, and the old folder keeps its decision too where another repository is there now.
 */
export function followMovedRepository(root: string, mycoHome: string, now: number): 'followed' | 'busy' | 'none' {
  if (movedFrom(root, mycoHome) === null) return 'none';
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) return 'busy';
  try {
    const before = movedFrom(root, mycoHome);
    if (before === null || readRegistryEntryResult(root, mycoHome).status !== 'missing') return 'none';
    const connected = readRegistryEntryResult(before, mycoHome);
    if (connected.status === 'unavailable') return 'busy';
    const marks = listLeftRepositories(mycoHome);
    const left = marks.find((mark) => !('error' in mark) && mark.root !== undefined && canonicalRootIdentity(mark.root) === before);
    const vacant = gitFolderId(before) === null;
    if (connected.status === 'present') {
      writeRegistryEntry({ ...connected.entry, root, displayRoot: undefined }, { mycoHome, locked: true });
      if (vacant) disconnectRootBindings(before, mycoHome);
    } else if (left !== undefined && !('error' in left)) {
      markLeft(rootKeyFor(root, mycoHome), mycoHome, now, { locked: true, ...(left.explicitJoinOnly ? { explicitJoinOnly: true } : {}), ...(left.projectGone ? { projectGone: true } : {}),
        repository: { root, serverUrl: left.serverUrl, projectId: left.projectId } });
      if (vacant) clearLeft(rootKeyFor(before, mycoHome), mycoHome);
    } else return marks.some((mark) => 'error' in mark) ? 'busy' : 'none';
    noteGitFolders([root], mycoHome);
    return 'followed';
  } finally { lease.lock.release(); }
}
