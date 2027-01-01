/**
 * Where a repository on a member's machine belongs: the Project it joins, what its machine is told of it, and whether
 * "Needs you" still asks. A decision reads every fact an operation acts on, each under its own name, in one batch; the
 * commit that acts on them asserts them again, so a fact that moved in between changes nothing and answers a conflict.
 */
import type { EnclosingFolder, HeldState, UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import { captureFolderRefusal, DISMISSED_ROOTS_LEAF, MACHINE_SETTING_SPECS } from '@goondocks/myco-shared/member-protocol';
import { commit, commitNamed, refused, type Bound } from '../db/index.js';
import { isPlacing } from '../db/identity/placement-guard.js';
import { clearSpokenForRemote, clearUncaptured, clearUncapturedRoots, clearUncapturedUnder, heldUncaptured, recordUncaptured, remotelessRoots } from '../db/sessions/uncaptured-reports.js';
import { decodeUncapturedCursor, listUncaptured, UNCAPTURED_CURSOR_REFUSAL } from '../db/sessions/uncaptured-roots.js';
import { remoteBinding, type BoundRemote } from '../db/storage/project-remotes.js';
import { capturingRead, creationStillAllowed } from '../db/storage/projects.js';
import { PLACEMENT_CHANGED, stillHeld, stillRemoteless, stillReported, stillTold } from '../db/storage/repository-placement.js';
import { ownMachineNames } from '../read/capture.js';
import type { AdmittedProjects } from '../read/scope.js';
import { emit } from '../telemetry.js';
import type { RelationalStore } from './adapters.js';
import { connectMachineRoot, disconnectMachineRoot, dismissMachineRoots, quietMachineFolder, restoreMachineFolder, restoreMachineRoot, type RootDocuments } from './machine-settings.js';
import { needsPerson, folderAround, remotelessGroups, sharedNames, tellingFolder, waitingGroups } from './waiting-folders.js';
import { createOrJoinProject, createProjectWith, type Creator } from './project-creation.js';

/** What one decision read of a repository, each fact apart from the others. */
export interface Placement {
  readonly machineId: string;
  readonly rootKey: string;
  /** The remote a machine names as it asks. */
  readonly remote: string | null;
  /** What this machine reported of the repository for this member, or null where it reported nothing. */
  readonly reported: Readonly<{ label: string; remote: string | null; folderGone: boolean; folders: readonly EnclosingFolder[] }> | null;
  /** The Project a request named, or else the one the machine is told to join, before anyone asks who may reach it. */
  readonly named: string | null;
  /** What the machine is told to join: a Project, `''` for whichever its remote names, or null where it is told nothing. */
  readonly told: string | null;
  /** The stored text of it, which a commit asserts. */
  readonly entry: string | null;
  readonly documents: RootDocuments | null;
  /** Who holds the remote now. `projectId` is null for a Project this member may not reach. */
  readonly holder: Readonly<{ projectId: string | null; archived: boolean }> | null;
  /** That Project, or null where this member may not reach it. */
  readonly requested: Readonly<{ projectId: string; archived: boolean }> | null;
  /** Whether this member's machines may create a Project. */
  readonly mayCreate: boolean;
}

interface Member { db: RelationalStore; memberId: string; now: number }
/** A member whose request a decision placed. After the answer, `connectLater` connects a newly bound remote's repository, and `heldLater` records that a remote was held by a Project they are not in. */
export interface PlacementActor extends Creator {
  /** The credential works in one Project alone: it creates none and binds no address. */
  bound: boolean;
  placed: Placement;
  connectLater: (binding: BoundRemote) => void;
  heldLater: (remote: string) => void;
}
/** A machine reporting over its own credential. */
interface Reporter extends Member { machineId: string }

/** A repository as its machine names it: its folder name and the folders around it, what the machine holds of its capture, and the sessions that met it since. */
interface Sighting { label: string; held: HeldState; sessions: number; folders: readonly EnclosingFolder[] }

type Conflict = { refused: 'conflict'; detail?: undefined };

/** A fact the decision read has moved, so nothing was written. */
async function unlessMoved<Result>(run: () => Promise<Result>): Promise<Result | Conflict> {
  try { return await run(); }
  catch (error) {
    if (refused(error, PLACEMENT_CHANGED)) return { refused: 'conflict' };
    throw error;
  }
}

/** The Project a machine's repository joins. One that joins is no longer reported. One that cannot is, with why, unless its machine says its person is never asked about it. */
async function resolve({ placed, connectLater, heldLater, bound, ...creator }: PlacementActor, { asked, ...sighting }: Sighting & { asked: boolean }) {
  const { db, memberId, now } = creator;
  const { label } = sighting;
  const { machineId, rootKey, remote, named, requested, told, entry, documents, holder } = placed;
  const guards: Bound[] = [stillTold(machineId, rootKey, entry)];
  const writes: Bound[] = [clearUncaptured(machineId, rootKey)];
  const miss = async (missed: UncapturedReason, of: 'told' | 'holder' | null = null) => {
    await commit(db, ...guards, ...(asked ? [recordUncaptured({ machineId, memberId, rootKey, remote, reason: missed, now, ...sighting }), ...(remote === null ? [] : [clearSpokenForRemote(machineId, remote)])] : writes));
    return { missed, of };
  };
  if (named === null && told === null && remote === null) return miss('no_remote');
  if (holder !== null || named !== null) {
    const destination = named !== null ? requested : holder;
    if (!destination?.projectId) throw new Error('Expected an admitted destination');
    if (destination.archived) return miss('archived', named !== null ? 'told' : 'holder');
    // The Project it joins by name takes an address nothing holds; one joined by its address keeps it.
    const binding = named !== null && holder === null && remote !== null && !bound ? { projectId: destination.projectId, remote, boundBy: memberId } : null;
    if (binding) writes.push(remoteBinding(binding, now));
    if (remote !== null && (named === null || binding)) guards.push(stillHeld(remote, holder === null ? null : destination.projectId));
    const { project } = await commitNamed(db, { guards, writes, project: capturingRead(destination.projectId) });
    if (binding) connectLater(binding);
    return { ...project.results[0]!, created: false };
  }
  if (bound) throw new Error('A credential bound to one Project places nothing elsewhere');
  if (remote !== null) {
    const joined = await createOrJoinProject(creator, { name: label, remote }, { guards, writes });
    if (!('refused' in joined)) {
      // A Project created here bound its remote in the same commit: the first binding connects it when its binder may.
      if (joined.created) connectLater({ projectId: joined.projectId, remote, boundBy: memberId });
      return joined;
    }
    if (joined.refused === 'held') {
      if (await isPlacing(db)) throw new Error('The address is held while people are being placed');
      if (asked) heldLater(remote);
      return { refused: joined.refused };
    }
    return miss(joined.refused === 'archived' || joined.refused === 'auto_create_off' ? joined.refused : 'refused', 'holder');
  }
  // A repository with no remote keeps the Project it is given, so its next resolve joins the same one: both land, or neither.
  const created = await createProjectWith(creator, { name: label, remote }, (change, projectId) =>
    connectMachineRoot(db, machineId, rootKey, projectId, memberId, now, { documents, guards: [...guards, ...change], writes }));
  if ('refused' in created) return miss(created.refused === 'auto_create_off' ? created.refused : 'refused');
  const { projectId, landed } = created;
  if (!landed.applied) return { refused: landed.reason, detail: landed.detail };
  emit({ kind: 'project_created', projectId, actor: memberId });
  return { projectId, name: label, created: true };
}

/**
 * Tells a machine to join its repository: to the Project the request named, where its remote is bound too, or to
 * whichever its remote names. The machine's member joins at a hook there, and "Needs you" has nothing more to ask.
 */
async function connect(actor: PlacementActor, { unreadable }: { unreadable: boolean }) {
  const { db, memberId, now, placed, connectLater } = actor;
  const { machineId, rootKey, reported, entry, documents, holder, requested, mayCreate } = placed;
  if (reported === null) return { refused: 'absent' as const };
  if (unreadable) return { refused: 'unreadable' as const };
  // A remote an archived project holds joins that project or none: nothing is connected until an admin restores it.
  if (holder?.archived) return { refused: 'archived' as const };
  if (requested) {
    if (requested.archived) return { refused: 'not_capturing' as const };
    if (holder !== null && holder.projectId !== requested.projectId) return { refused: 'remote_bound' as const };
    // The machine's own member creates the project when it joins; one who may not is answered here, not at the join.
  } else if (holder === null && !mayCreate) return { refused: 'auto_create_off' as const };
  const { remote } = reported;
  if (reported.folderGone && remote !== null) return placeRemote(actor, { label: reported.label, remote });
  const projectId = requested?.projectId ?? null;
  const binding = projectId !== null && holder === null && remote !== null ? { projectId, remote, boundBy: memberId } : null;
  const written = await connectMachineRoot(db, machineId, rootKey, projectId ?? '', memberId, now, {
    restore: true, documents,
    guards: [stillReported(machineId, rootKey, memberId, remote), stillTold(machineId, rootKey, entry), ...(remote === null ? [] : [stillHeld(remote, holder?.projectId ?? null)]),
      ...(projectId === null && holder === null ? [creationStillAllowed(memberId)] : [])],
    writes: [...(binding ? [remoteBinding(binding, now)] : []), clearUncaptured(machineId, rootKey)],
  });
  if (!written.applied) return { refused: written.reason, detail: written.detail };
  if (binding) connectLater(binding);
  emit({ kind: 'repository_connected', machineId, actor: memberId });
  return { machineId, rootKey, projectId };
}

/**
 * Gives the remote of a repository with no folder left a Project: the one named, the one that holds it, or a new one. Its
 * machine has nothing to join from, and sends what it holds to whichever Project holds the remote when it next looks.
 */
async function placeRemote({ placed, connectLater, ...creator }: PlacementActor, { label, remote }: { label: string; remote: string }) {
  const { db, memberId, now } = creator, { machineId, rootKey, holder, requested } = placed;
  const guards = [stillReported(machineId, rootKey, memberId, remote)], writes = [clearUncaptured(machineId, rootKey)];
  let projectId = requested?.projectId ?? holder?.projectId ?? null;
  const binding = projectId !== null && holder === null ? { projectId, remote, boundBy: memberId } : null;
  if (projectId !== null) await commit(db, ...guards, stillHeld(remote, holder?.projectId ?? null), ...(binding ? [remoteBinding(binding, now)] : []), ...writes);
  else {
    const placing = await createOrJoinProject(creator, { name: label, remote }, { guards, writes });
    if ('refused' in placing) {
      if (placing.refused === 'archived' || placing.refused === 'auto_create_off') return { refused: placing.refused };
      return placing.refused === 'held' ? { refused: 'conflict' as const } : { refused: 'invalid_value' as const, detail: 'a project could not be created under that name' };
    }
    ({ projectId } = placing);
    if (placing.created) connectLater({ projectId, remote, boundBy: memberId });
  }
  if (binding) connectLater(binding);
  emit({ kind: 'repository_connected', machineId, actor: memberId });
  return { machineId, rootKey, projectId };
}

const QUIET_FOLDERS = MACHINE_SETTING_SPECS['capture.quiet_roots'];

/** Stops asking about a repository, and with `folder`, about any under that folder. Nothing is captured or discarded. */
async function dismiss({ db, memberId, now, placed }: PlacementActor, { folder }: { folder: unknown }) {
  const { machineId, rootKey, reported, documents } = placed;
  if (reported === null) return { refused: 'absent' as const };
  if (folder !== null) {
    const detail = typeof folder !== 'string' ? 'expected the folder as text'
      : folder.length > QUIET_FOLDERS.maxChars ? `expected at most ${QUIET_FOLDERS.maxChars} characters, got ${folder.length}` : captureFolderRefusal(folder);
    if (detail !== null) return { refused: 'folder' as const, detail };
  }
  const kept = folder as string | null;
  const written = await dismissMachineRoots(db, { machineId, roots: [{ rootKey, label: reported.label }], folder: kept, actor: memberId, now },
    { documents, guards: [stillReported(machineId, rootKey, memberId, reported.remote)], writes: [clearUncaptured(machineId, rootKey)] });
  if (!written.applied) return { refused: written.leaf === DISMISSED_ROOTS_LEAF ? 'dismissed_list' as const : written.reason, detail: written.detail };
  emit({ kind: 'repository_dismissed', machineId, actor: memberId });
  return { machineId, rootKey, folder: kept };
}

/** Stops asking about every folder of the machine that waits with no git remote, this one among them. Nothing is captured or discarded. */
async function dismissRemoteless({ db, memberId, now, placed }: PlacementActor) {
  const { machineId, rootKey, reported, documents } = placed;
  if (reported === null || reported.remote !== null) return { refused: 'absent' as const };
  const roots = await remotelessRoots(db, machineId, memberId), keys = roots.map(root => root.rootKey);
  const written = await dismissMachineRoots(db, { machineId, roots, folder: null, actor: memberId, now },
    { documents, guards: [stillRemoteless(machineId, memberId, keys)], writes: [clearUncapturedRoots(machineId, keys)] });
  if (!written.applied) return { refused: written.leaf === DISMISSED_ROOTS_LEAF ? 'dismissed_list' as const : written.reason, detail: written.detail };
  emit({ kind: 'repository_dismissed', machineId, actor: memberId });
  return { machineId, rootKey, folder: null };
}

/** Never asks about the repositories in one folder around this one. Every one of them leaves the list with the choice, and nothing is captured or discarded. */
async function quiet({ db, memberId, now, placed }: PlacementActor, folderKey: string) {
  const { machineId, rootKey, reported, documents } = placed;
  const folder = reported?.folders.find(({ key }) => key === folderKey);
  if (!reported || !folder) return { refused: 'absent' as const };
  const written = await quietMachineFolder(db, { machineId, folder, within: folderAround(reported.folders, folder.key), label: reported.label, actor: memberId, now },
    { documents, guards: [stillReported(machineId, rootKey, memberId, reported.remote)], writes: [clearUncapturedUnder(machineId, folder.key)] });
  if (!written.applied) return { refused: written.reason, detail: written.detail };
  emit({ kind: 'repository_dismissed', machineId, actor: memberId });
  return { machineId, rootKey, folder: folder.name };
}

/** Asks again about a dismissed repository, or with `folder` about those in the folder the key names, so its machine's next report lists it. */
async function restore({ db, memberId, now, placed: { machineId, rootKey, documents } }: PlacementActor, { folder }: { folder: boolean }) {
  const written = await (folder ? restoreMachineFolder : restoreMachineRoot)(db, machineId, rootKey, memberId, now, { documents });
  return written.applied ? { machineId, rootKey, restored: written.changed } : { refused: written.reason, detail: written.detail };
}

/** What a member does with one repository a decision placed. Each acts on that repository, machine and Project alone. */
export const placementOperations = {
  resolve: (actor: PlacementActor, input: Sighting & { asked: boolean }) => unlessMoved(() => resolve(actor, input)),
  connect: (actor: PlacementActor, input: { unreadable: boolean }) => unlessMoved(() => connect(actor, input)),
  dismiss: (actor: PlacementActor, input: { folder: unknown } | { folderKey: string } | { withoutRemote: true }) =>
    unlessMoved(() => 'withoutRemote' in input ? dismissRemoteless(actor) : 'folderKey' in input ? quiet(actor, input.folderKey) : dismiss(actor, input)),
  restore,
};

/** What became of a repository the machine reported. */
export type RepositoryState = 'connected' | 'left' | 'quiet' | 'withdrawn' | 'full' | 'expired';

/** A machine's own word on a repository it did not join, and on what became of one it reported. */
export const repositoryReports = {
  async report({ db, memberId, machineId, now }: Reporter, { remote, reason, ...repository }: Sighting & { rootKey: string; remote: string | null; reason: UncapturedReason }) {
    const [written] = await commit(db, recordUncaptured({ machineId, memberId, remote, reason, now, ...repository }), ...(remote === null ? [] : [clearSpokenForRemote(machineId, remote)]));
    return written.results.length > 0;
  },
  /** `always` marks an answer that stands whether or not a report was waiting. */
  async settle({ db, memberId, machineId, now }: Reporter, { rootKey, state }: { rootKey: string; state: RepositoryState }):
    Promise<Awaited<ReturnType<typeof restoreMachineRoot>> & { always?: boolean }> {
    const writes = [clearUncaptured(machineId, rootKey)];
    // Left on the machine: nothing is asked of "Needs you", and the machine is no longer told to connect it. Connected, it
    // is no longer dismissed: should it ever stop being captured, "Needs you" asks about it again.
    if (state === 'left') return disconnectMachineRoot(db, machineId, rootKey, memberId, now, { writes });
    if (state === 'connected') return restoreMachineRoot(db, machineId, rootKey, memberId, now, { optional: true, writes });
    const holds = state === 'full' || state === 'expired';
    const [written] = await commit(db, holds ? heldUncaptured(machineId, rootKey, state) : writes[0]!);
    return { applied: true as const, changed: written.results.length > 0, always: !holds };
  },
};

/**
 * One page of the repositories the machines in scope could not capture, with the viewer's own machines named, and the
 * folders that hold many of them. Both are counted over every one that waits, so each page says the same of them. With
 * `standing`, only those that need a person are among them.
 */
export async function uncapturedRepositories({ db, memberId, now, admitted }: Member & { admitted: AdmittedProjects }, { cursor, standing }: { cursor?: string; standing?: string }) {
  if (standing !== undefined && standing !== 'needs_person') return { refused: 'unknown standing: leave it out for every waiting repository, or ask for needs_person.' };
  if (cursor !== undefined && decodeUncapturedCursor(cursor) === null) return { refused: UNCAPTURED_CURSOR_REFUSAL };
  const { waiting, ...page } = await listUncaptured(db, { memberId, admitted, now }, { cursor, ...(standing === undefined ? {} : { only: needsPerson }) });
  const groups = waitingGroups(waiting);
  const remoteless = remotelessGroups(waiting);
  const names = await ownMachineNames(db, memberId, [...new Set([...page.rows, ...groups, ...remoteless].map(row => row.machineId))]);
  return { ...page, waiting, groups, remoteless, within: tellingFolder(waiting), sharedFolders: sharedNames(groups.map(group => group.folder.name)), names };
}
