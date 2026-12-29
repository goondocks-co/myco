/**
 * A repository whose folder was renamed or moved keeps what was decided for it: one that is connected goes on sending to
 * the same Project on the same server, and one that was left or kept out stays out.
 */
import { canonicalRootIdentity } from '../utils/git-files.js';
import { clearLeft, listLeftRepositories, markLeft, readOptOutStatus, rootKeyFor } from './auto-join.js';
import { decidedBeforeMove, earlierDecisionsDue, gitFolderId, gitFoldersPath, noteDecision, noteEarlierDecisions, type FolderDecision } from './git-folders.js';
import {
  acquireRegistryLock, deploymentUrl, disconnectRootBindings, listRegistryEntriesResult, readDeploymentMembershipResult, readRegistryEntryResult, REGISTRY_VERSION,
  writeRegistryEntry,
} from './registry.js';

type LeftMark = Exclude<ReturnType<typeof listLeftRepositories>[number], { error: string }>;
const leftMarks = (mycoHome: string): LeftMark[] => listLeftRepositories(mycoHome).filter((mark): mark is LeftMark => !('error' in mark));
const leftDecision = (mark: LeftMark): FolderDecision => ({
  left: { ...(mark.explicitJoinOnly ? { explicitJoinOnly: true } : {}), ...(mark.projectGone ? { projectGone: true } : {}) },
  ...(mark.serverUrl === undefined ? {} : { serverUrl: mark.serverUrl }), ...(mark.projectId === undefined ? {} : { projectId: mark.projectId }),
});

/**
 * Notes, once, what was decided for every connected and kept-out repository before Myco noted it. An update does so, and
 * so does the first work after one. It never waits for the registry: a sign-in refresh holds it across its network call,
 * and a hook asks here. Whoever comes next notes them.
 */
export function noteRepositoryFolders(mycoHome: string): void {
  if (!earlierDecisionsDue(mycoHome)) return;
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) return;
  try {
    const connected = listRegistryEntriesResult(mycoHome), left = listLeftRepositories(mycoHome);
    noteEarlierDecisions([
      ...connected.entries.map(({ root, serverUrl, projectId }) => ({ root, decision: { serverUrl, projectId } })),
      ...leftMarks(mycoHome).flatMap((mark) => mark.root === undefined ? [] : [{ root: mark.root, decision: leftDecision(mark) }]),
    ], connected.readable && connected.unavailableEntries === 0 && !left.some((mark) => 'error' in mark), mycoHome);
  } finally { lease.lock.release(); }
}

/**
 * Bring what was decided for a repository to the folder it was moved to. `busy` where it was moved, or may have been, and
 * that cannot be read now: nothing may be captured, joined or left there until it can. A connection the folder holds is
 * that of the repository that was there before, so this one's own decision replaces it; an opt-out it holds stands. The
 * old folder keeps its decision where another repository is there now.
 */
export function followMovedRepository(root: string, mycoHome: string, now: number): 'followed' | 'busy' | 'none' {
  // A connected folder is only read here, as by a command that looks and changes nothing: the helper notes for it.
  if (earlierDecisionsDue(mycoHome) && readRegistryEntryResult(root, mycoHome).status === 'missing') {
    try { noteRepositoryFolders(mycoHome); } catch { /* the next hook, helper or update notes them */ }
  }
  const moved = decidedBeforeMove(root, mycoHome);
  if (moved === null) return 'none';
  if (moved === 'unavailable') return readRegistryEntryResult(root, mycoHome).status === 'missing' ? 'busy' : 'none';
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) return 'busy';
  try {
    const decided = decidedBeforeMove(root, mycoHome);
    if (decided === null) return 'none';
    if (decided === 'unavailable') return 'busy';
    const key = rootKeyFor(root, mycoHome), own = readOptOutStatus(key, mycoHome).status;
    if (own === 'unavailable') return 'busy';
    const disconnectHere = (): void => { if (readRegistryEntryResult(root, mycoHome).status !== 'missing') disconnectRootBindings(root, mycoHome); };
    if (own === 'left') {
      const identity = canonicalRootIdentity(root), mark = leftMarks(mycoHome).find((one) => one.root !== undefined && canonicalRootIdentity(one.root) === identity);
      disconnectHere();
      noteDecision(root, mark === undefined ? { left: { explicitJoinOnly: true } } : leftDecision(mark), mycoHome);
      return 'followed';
    }
    const { root: before, left, serverUrl, projectId } = decided, vacant = gitFolderId(before) === null;
    const keepOut = (kept: NonNullable<FolderDecision['left']>): void => {
      disconnectHere();
      markLeft(key, mycoHome, now, { locked: true, ...kept, repository: { root, serverUrl, projectId } });
      if (vacant) clearLeft(rootKeyFor(before, mycoHome), mycoHome);
    };
    if (left !== undefined) { keepOut(left); return 'followed'; }
    const there = readRegistryEntryResult(before, mycoHome), login = readDeploymentMembershipResult(serverUrl!, mycoHome);
    if (login.status === 'unavailable' || readRegistryEntryResult(root, mycoHome).status === 'unavailable' || (vacant && there.status === 'unavailable')) return 'busy';
    // Signed out of the server it sent to: as for every other repository of that server, only a join connects it again.
    if (login.status !== 'present') { keepOut({ explicitJoinOnly: true }); return 'followed'; }
    const same = there.status === 'present' && there.entry.projectId === projectId && deploymentUrl(there.entry.serverUrl) === deploymentUrl(serverUrl!) ? there.entry : null;
    writeRegistryEntry(same === null ? { ...login.membership, version: REGISTRY_VERSION, projectId: projectId!, root, joinedAt: now, updatedAt: now }
      : { ...same, root, displayRoot: undefined }, { mycoHome, locked: true });
    if (vacant) disconnectRootBindings(before, mycoHome);
    return 'followed';
  } finally { lease.lock.release(); }
}

/** Why nothing is done in a moved repository now, and what to do about it. */
export const movedBusyWords = (root: string, mycoHome: string): string => decidedBeforeMove(root, mycoHome) === 'unavailable'
  ? `${gitFoldersPath(mycoHome)} cannot be read, so Myco cannot tell whether ${root} was kept out or connected elsewhere before it was moved. Make the file readable, or delete it if no repository was moved`
  : `${root} was moved, and what was decided for it before cannot be read right now. Try again`;
