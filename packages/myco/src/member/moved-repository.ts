/**
 * A repository whose folder was renamed or moved keeps what was decided for it: one that is connected goes on sending to
 * the same Project on the same server, and one that was left or kept out stays out. Another repository made in the
 * folder of a connected one never takes its connection over, nor what was held for one that waits; a new clone of the same one does.
 */
import { canonicalRootIdentity } from '../utils/git-files.js';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { clearLeft, clearPendingImport, dropJoinRequest, endAutoJoinState, listLeftRepositories, markLeft, readOptOutStatus, rootKeyFor, rootKeysFor } from './auto-join.js';
import { decidedBeforeMove, earlierDecisionsDue, foundAt, gitFolderId, gitFoldersPath, READABLE_AGAIN, noteDecision, noteEarlierDecisions, noteMovedHere, noteReplaced, noteUndecided, type FolderDecision } from './git-folders.js';
import { flushHeldCapture } from './held.js';
import { heldForEarlier } from './pending.js';
import {
  acquireRegistryLock, deploymentUrl, disconnectRootBindings, listRegistryEntriesResult, readDeploymentMembershipResult, readRegistryEntryResult, REGISTRY_VERSION,
  writeRegistryEntry, type RegistryEntry,
} from './registry.js';

/**
 * One hook at a time meets a moved or replaced repository, so that others which start with it wait for what it finds
 * instead of finding the connections held. Nothing under it waits for the registry or a network.
 */
const oneAtATime = <T>(mycoHome: string, meet: () => T): T => withFileLockSync(`${gitFoldersPath(mycoHome)}.lock`, meet);

/** How long a hook may move held capture for. */
const HELD_MOVE_MS = 200;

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

/** How the folder at `root` is kept out; null where it is not. */
function leftAt(root: string, mycoHome: string): FolderDecision | 'unavailable' | null {
  const { status } = readOptOutStatus(rootKeyFor(root, mycoHome), mycoHome);
  if (status !== 'left') return status === 'absent' ? null : status;
  const identity = canonicalRootIdentity(root), mark = leftMarks(mycoHome).find((one) => one.root !== undefined && canonicalRootIdentity(one.root) === identity);
  return mark === undefined ? { left: { explicitJoinOnly: true } } : leftDecision(mark);
}

type Decided = Exclude<ReturnType<typeof decidedBeforeMove>, 'unavailable' | null>;
/** What `decided` makes of the folder its repository was moved to: kept out, as the folder it holds was or as it was itself, or connected. Only reads. */
function standingAfterMove(root: string, decided: Decided, vacant: boolean, mycoHome: string, now: number): 'busy' | { here: FolderDecision } | { left: NonNullable<FolderDecision['left']> } | { entry: RegistryEntry } {
  const here = leftAt(root, mycoHome);
  if (here !== null) return here === 'unavailable' ? 'busy' : { here };
  const { root: before, serverUrl, projectId } = decided;
  if (decided.left !== undefined) return { left: decided.left };
  // Left by a release that notes no folder: the folder it was in says so, where no other repository is there.
  const leftThere = vacant ? leftAt(before, mycoHome) : null;
  if (leftThere !== null) return leftThere === 'unavailable' ? 'busy' : { left: leftThere.left! };
  const there = readRegistryEntryResult(before, mycoHome), login = readDeploymentMembershipResult(serverUrl!, mycoHome);
  if (login.status === 'unavailable' || readRegistryEntryResult(root, mycoHome).status === 'unavailable' || (vacant && there.status === 'unavailable')) return 'busy';
  // Signed out of the server it sent to: as for every other repository of that server, only a join connects it again.
  if (login.status !== 'present') return { left: { explicitJoinOnly: true } };
  const same = there.status === 'present' && there.entry.projectId === projectId && deploymentUrl(there.entry.serverUrl) === deploymentUrl(serverUrl!) ? there.entry : null;
  return { entry: same === null ? { ...login.membership, version: REGISTRY_VERSION, projectId: projectId!, root, joinedAt: now, updatedAt: now } : { ...same, root, displayRoot: undefined } };
}

/**
 * Where a moved repository sends to, for a hook that finds the connections held by something else and cannot bring them
 * along now: what an agent does meanwhile is kept nowhere else. `left` where it is kept out, null where that cannot be told.
 */
export function connectionAfterMove(root: string, mycoHome: string, now: number): RegistryEntry | 'left' | null {
  const decided = decidedBeforeMove(root, mycoHome);
  if (decided === 'unavailable') return null;
  if (decided === null) {
    if (foundAt(root, mycoHome) === 'other') return null;
    // Brought along meanwhile.
    const entry = readRegistryEntryResult(root, mycoHome);
    return entry.status === 'present' ? entry.entry : null;
  }
  const standing = standingAfterMove(root, decided, gitFolderId(decided.root) === null, mycoHome, now);
  return standing === 'busy' ? null : 'entry' in standing ? standing.entry : 'left';
}

/**
 * Part the folder at `root` from the repository that was there before, connected as `entry`. What a join that stopped left
 * held of it goes to its Project. The rest stays under the folder's key of that time, and goes by the remote noted with it,
 * and what this same hook goes on to hold is of the one there now. The change is noted last: whoever comes in between, or
 * after a stop, still finds it to be made. Nothing is decided for the one there now, unless it is `decided`.
 */
function endBefore(root: string, entry: RegistryEntry | null, mycoHome: string, now: number, decided = false): void {
  try { if (entry !== null) flushHeldCapture(root, entry, { mycoHome, now, deadline: Date.now() + HELD_MOVE_MS }); } catch { /* it ends unsent, as that of a folder that is gone */ }
  const keys = rootKeysFor(root, mycoHome);
  if (entry !== null) disconnectRootBindings(root, mycoHome);
  for (const key of keys) {
    dropJoinRequest(key, mycoHome);
    clearPendingImport(key, mycoHome);
    endAutoJoinState(key, mycoHome);
  }
  noteReplaced(root, now - 1, mycoHome);
  if (!decided) noteUndecided(root, mycoHome);
}

/** What is at `root`, also told from what is held for it where nothing was decided yet. */
const metAt = (root: string, mycoHome: string): ReturnType<typeof foundAt> =>
  readRegistryEntryResult(root, mycoHome).status === 'missing' && heldForEarlier(root, mycoHome) ? 'other' : foundAt(root, mycoHome);

/** End what the folder at `root` holds of a repository that was there before the one there now, which joins as any other does. */
function meetReplaced(root: string, mycoHome: string, now: number): 'followed' | 'busy' | 'none' {
  const met = metAt(root, mycoHome);
  if (met === null || (readRegistryEntryResult(root, mycoHome).status === 'missing' && (met === 'same' || gitFolderId(root) === null))) return 'none';
  return oneAtATime(mycoHome, () => endReplaced(root, mycoHome, now));
}

function endReplaced(root: string, mycoHome: string, now: number): 'followed' | 'busy' | 'none' {
  // With nothing connected there is nothing to disconnect, so what works there is held apart also while the connections are in use.
  const lease = acquireRegistryLock(mycoHome), { acquired } = lease;
  try {
    const found = metAt(root, mycoHome), connected = readRegistryEntryResult(root, mycoHome);
    if (found === null) return 'none';
    if (connected.status === 'unavailable' || !acquired && (found !== 'other' || connected.status === 'present')) return found === 'other' ? 'busy' : 'none';
    const entry = connected.status === 'present' ? connected.entry : null;
    if (found === 'first' && entry === null) noteUndecided(root, mycoHome);
    if (found !== 'other') {
      if (entry !== null) noteDecision(root, { serverUrl: entry.serverUrl, projectId: entry.projectId }, mycoHome);
      return 'none';
    }
    const left = entry === null ? leftAt(root, mycoHome) : null;
    if (left === 'unavailable' || left !== null && !acquired) return 'busy';
    if (left !== null) {
      // One kept out by a person stays out. One that waits for its Project would be connected to it again.
      if (left.left?.projectGone !== true) return 'none';
      for (const key of rootKeysFor(root, mycoHome)) clearLeft(key, mycoHome);
    }
    endBefore(root, entry, mycoHome, now);
    return 'followed';
  } finally { if (lease.acquired) lease.lock.release(); }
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
  if (moved === null) return meetReplaced(root, mycoHome, now);
  if (moved === 'unavailable') return readRegistryEntryResult(root, mycoHome).status === 'missing' ? 'busy' : 'none';
  return oneAtATime(mycoHome, () => follow(root, mycoHome, now));
}

/**
 * Part the folder at `root` from the repository that is no longer in it: what a person chose for the folder was that
 * one's, and another that is there, or comes there later, asks for itself. Busy where that cannot be noted now.
 */
export function partFolder(root: string, mycoHome: string, now: number): 'parted' | 'busy' {
  if (gitFolderId(root) !== null) return followMovedRepository(root, mycoHome, now) === 'busy' ? 'busy' : 'parted';
  return oneAtATime(mycoHome, () => {
    const lease = acquireRegistryLock(mycoHome);
    if (!lease.acquired) return 'busy';
    try {
      // One that came there meanwhile is met as any other is.
      if (gitFolderId(root) !== null || readRegistryEntryResult(root, mycoHome).status !== 'missing') return 'busy';
      endBefore(root, null, mycoHome, now);
      return 'parted';
    } finally { lease.lock.release(); }
  });
}

/** What is left in the folder a repository was moved from: `met` of the one made there since, or null where it is empty. */
function leaveBehind(before: string, met: ReturnType<typeof foundAt>, mycoHome: string, now: number): void {
  const connected = readRegistryEntryResult(before, mycoHome), entry = connected.status === 'present' ? connected.entry : null;
  if (met === 'same' || met === 'first') {
    if (entry !== null) noteDecision(before, { serverUrl: entry.serverUrl, projectId: entry.projectId }, mycoHome);
    return;
  }
  endBefore(before, entry, mycoHome, now);
}

function follow(root: string, mycoHome: string, now: number): 'followed' | 'busy' | 'none' {
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) return decidedBeforeMove(root, mycoHome) === null ? 'none' : 'busy';
  try {
    const decided = decidedBeforeMove(root, mycoHome);
    if (decided === null) return 'none';
    if (decided === 'unavailable') return 'busy';
    const before = decided.root, vacant = gitFolderId(before) === null, standing = standingAfterMove(root, decided, vacant, mycoHome, now);
    if (standing === 'busy') return 'busy';
    const returned = canonicalRootIdentity(before) === canonicalRootIdentity(root);
    // Asked before the note goes along with the repository.
    const met = vacant || returned ? null : foundAt(before, mycoHome);
    const there = readRegistryEntryResult(root, mycoHome), entry = there.status === 'present' ? there.entry : null;
    // Another was there until now, also where this one is back: nothing kept or chosen for the folder is this one's.
    if (!('here' in standing) && (returned || entry !== null || heldForEarlier(root, mycoHome))) endBefore(root, entry, mycoHome, now, true);
    if ('entry' in standing) {
      writeRegistryEntry(standing.entry, { mycoHome, locked: true });
    } else {
      if (readRegistryEntryResult(root, mycoHome).status !== 'missing') disconnectRootBindings(root, mycoHome);
      if ('here' in standing) noteDecision(root, standing.here, mycoHome);
      else {
        markLeft(rootKeyFor(root, mycoHome), mycoHome, now, { locked: true, ...standing.left, repository: { root, serverUrl: decided.serverUrl, projectId: decided.projectId } });
        if (vacant || met === 'other') clearLeft(rootKeyFor(before, mycoHome), mycoHome);
      }
    }
    if (!returned && (vacant || met !== null)) leaveBehind(before, met, mycoHome, now);
    noteMovedHere(root, now, mycoHome);
    return 'followed';
  } finally { lease.lock.release(); }
}

/** Why nothing is done in a moved repository now, and what to do about it. */
export const movedBusyWords = (root: string, mycoHome: string): string => decidedBeforeMove(root, mycoHome) === 'unavailable'
  ? `${gitFoldersPath(mycoHome)} cannot be read, so Myco cannot tell whether ${root} was kept out or connected elsewhere before it was moved. ${READABLE_AGAIN}`
  : `${root} was moved or replaced, and Myco's connections are in use. Try again`;
