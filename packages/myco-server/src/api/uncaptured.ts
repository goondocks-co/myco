import type { connectRefusal } from '@goondocks/myco-shared/vocabulary';
/**
 * Connect a repository a member's machine could not capture, from "Needs you" (#1547).
 *
 * `POST /api/uncaptured/{machineId}/{rootKey}/connect`, optionally with `{ projectId }`: the member the machine belongs
 * to tells that machine to join the repository. With a project named, the repository joins it, and its
 * remote, where it has one, is bound to it, so every other clone and worktree of it joins the same project. With none,
 * it joins the project its remote names or one created for it, which only an admin may ask of a Deployment that keeps
 * project creation with admins. Nothing is joined here: the machine joins at a hook in that repository, within minutes.
 * A repository with no folder left there (`folder_gone`) is never joined: its remote gets the project at once, and the
 * machine sends the sessions that wait to it when it next looks.
 * Another member's machine answers as an unknown one does.
 */
import { HELD_STATES, isUncapturedReason, type HeldState, type UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import { placeWords } from '../core/waiting-folders.js';
import { ownResource, repositoryOperation } from '../auth/operation-handler.js';
import { badRequest, notFound, ok } from './scope.js';

const isHeldState = (value: string): value is HeldState => (HELD_STATES as readonly string[]).includes(value);

/**
 * One repository a member's machine could not capture, as `GET /api/uncaptured` answers it for "Needs you": its folder
 * name, never a path; its machine, named to the member it belongs to alone; the member; and why. Connect it with
 * `POST /api/uncaptured/{machineId}/{rootKey}/connect`.
 */
export interface UncapturedRootItem {
  machineId: string;
  /** The machine's name, to the member it belongs to alone; null to anyone else, and while it has none. */
  machineName: string | null;
  member: { id: string; label: string | null };
  rootKey: string;
  label: string;
  remote: string | null;
  reason: UncapturedReason;
  misses: number;
  /** What the machine holds of the repository's capture: `held`, `full` past its cap, or `expired` with age. */
  held: HeldState;
  firstSeenAt: number;
  lastSeenAt: number;
  /** The keys of the folders in `groups` that hold it; none for one asked about alone. */
  groups: string[];
  /** The folder that tells it from the other waiting repositories of its name, as a path where one name does not; null where none has its name. */
  within: string | null;
  /** The nearest folders around it, up to three, the outermost first as a path; null where its machine named none. The whole path never leaves the machine. */
  place: string | null;
}

/** Three or more waiting repositories in one folder of a machine, asked about as one. */
export interface UncapturedGroup {
  machineId: string;
  machineName: string | null;
  /** The folder, by the key its machine gave it and its name, never a path. */
  folder: { key: string; name: string };
  /** The name of the folder around it, where another in `groups` has the same name; null otherwise. */
  within: string | null;
  /** One repository in it, which a dismissal of the folder names. */
  rootKey: string;
  /** How many wait in it, which are those a dismissal of it clears, and in how many work is no longer kept, over every page. */
  repositories: number;
  losing: number;
  /** How many of them have no git remote. */
  withoutRemote: number;
}

/** The folders with no git remote that wait on one machine, asked about as one. */
export interface UncapturedRemoteless {
  machineId: string;
  machineName: string | null;
  /** One of them, which a dismissal of them all names. */
  rootKey: string;
  /** How many wait, and in how many work is no longer kept, over every page. */
  repositories: number;
  losing: number;
}

/** `GET /api/uncaptured`. */
export interface UncapturedAnswer {
  items: UncapturedRootItem[];
  /** The folders that hold three or more of every repository that waits, the same on every page. */
  groups: UncapturedGroup[];
  /** The folders with no git remote, one entry a machine, the same on every page. */
  remoteless: UncapturedRemoteless[];
  /** How many repositories wait, each counted once, and in how many work is no longer kept, over every page. */
  waiting: { repositories: number; losing: number };
  /** Passed back as `cursor` for the next page; null on the last. */
  cursor: string | null;
}

/**
 * `GET /api/uncaptured`: the repositories the caller's own machines could not capture, the most recently missed first,
 * and the folders that hold many of them; with `?standing=needs_person`, those a person is asked about alone. No one, an
 * administrator neither, reads another member's.
 */
export const handleListUncaptured = ownResource('uncaptured', ({ searchParams }) => ({ cursor: searchParams.get('cursor') ?? undefined, standing: searchParams.get('standing') ?? undefined }), result => {
  if (result.refused !== undefined) return badRequest(result.refused);
  const losing = (roots: readonly { held: string }[]): number => roots.filter(root => root.held !== 'held').length;
  const held = result.groups.map(group => ({ ...group, holds: new Set(group.roots.map(root => root.rootKey)) }));
  const items = result.rows.map((row): UncapturedRootItem => ({
    machineId: row.machineId, machineName: result.names.get(row.machineId) ?? null, member: row.member, rootKey: row.rootKey, label: row.label,
    remote: row.remote, reason: isUncapturedReason(row.reason) ? row.reason : 'refused', misses: row.misses, held: isHeldState(row.held) ? row.held : 'held', firstSeenAt: row.firstSeenAt, lastSeenAt: row.lastSeenAt,
    groups: held.filter(group => group.machineId === row.machineId && group.holds.has(row.rootKey)).map(group => group.folder.key),
    within: result.within(row), place: placeWords(row),
  }));
  const groups = result.groups.map(({ machineId, folder, within, rootKey, roots }): UncapturedGroup => ({
    machineId, machineName: result.names.get(machineId) ?? null, folder, within: result.sharedFolders.has(folder.name) ? within : null, rootKey, repositories: roots.length, losing: losing(roots),
    withoutRemote: roots.filter(root => root.remote === null).length,
  }));
  const remoteless = result.remoteless.map(({ machineId, rootKey, roots }): UncapturedRemoteless => ({
    machineId, machineName: result.names.get(machineId) ?? null, rootKey, repositories: roots.length, losing: losing(roots),
  }));
  return ok({ items, groups, remoteless, waiting: { repositories: result.waiting.length, losing: losing(result.waiting) }, cursor: result.cursor } satisfies UncapturedAnswer);
});

/** What the connect takes: the project to join, or none for the one the remote names, or one created for it. */
export interface ConnectRequest {
  projectId?: string;
}

/**
 * Why a connect is refused, in `error`, with words in `reason`: the project that holds the repository's remote is
 * archived (409), another project holds its remote (409), or no project holds it and the machine's member may not
 * start one (400). A remote held by a project this person is not in answers `repository_held` (409), in the words
 * `REPOSITORY_HELD`.
 */
export type ConnectRefusalCode = typeof connectRefusal.values[number];

/** A refused connect's answer. */
export interface ConnectRefusal {
  error: ConnectRefusalCode;
  reason: string;
}

const refuse = (status: 400 | 409, error: ConnectRefusalCode, reason: string): Response =>
  Response.json({ error, reason } satisfies ConnectRefusal, { status });

/** What the connect answers: the machine joins at a hook in the repository, within minutes. */
export interface ConnectAnswer {
  connected: true;
  machineId: string;
  rootKey: string;
  /** The project it will join; null where it joins what its remote names, or one created for it. */
  projectId: string | null;
}

export const handleConnectUncaptured = repositoryOperation('connect', ({ fields: { projectId } }) => ({ unreadable: projectId !== undefined && projectId !== null && typeof projectId !== 'string' }), result => {
  if (result.refused === undefined) return ok({ connected: true, ...result } satisfies ConnectAnswer);
  switch (result.refused) {
    case 'absent': case 'unknown_leaf': return notFound();
    case 'unreadable': return badRequest('projectId must be a project id');
    case 'not_capturing': return badRequest('projectId names no project that accepts capture');
    case 'archived': return refuse(409, result.refused, 'the project that holds this repository\'s remote is archived');
    case 'remote_bound': return refuse(409, result.refused, 'this repository\'s remote already belongs to another project');
    case 'auto_create_off': return refuse(400, result.refused, 'this server creates projects only on the dashboard: name the project to connect it to');
    case 'conflict': return Response.json({ error: 'conflict', reason: 'the connections changed; retry the edit' }, { status: 409 });
    case 'invalid_value': return badRequest(result.detail ?? 'the connection could not be recorded');
  }
});

/** `POST /api/uncaptured/{machineId}/{rootKey}/dismiss`: optionally a folder never to ask about again, as its path on that machine, or as the key of one around the repository; or with `withoutRemote`, every folder of the machine that waits with no git remote. */
export interface DismissRequest {
  folder?: string;
  folderKey?: string;
  withoutRemote?: true;
}

/** What the dismissal answers: the repository is no longer listed, and the folder rule, when one was given, is saved. `folder` is the path given, or the name of the folder a key named. */
export interface DismissAnswer {
  dismissed: true;
  machineId: string;
  rootKey: string;
  folder: string | null;
}

/**
 * Stop asking about a repository: it leaves "Needs you" and a later report of it is not listed. With `{ folder }`, the
 * machine also never asks about any repository under that folder; it stops reporting each at its next attempt there.
 * With `{ folderKey }`, the key of a folder around this repository, every repository waiting in that folder leaves with
 * the choice, and this one is not dismissed by itself.
 * With `{ withoutRemote: true }`, every folder of that machine that waits with no git remote is dismissed, this one among them. Only the member the machine belongs to may, as for connecting it. Nothing is captured or discarded.
 */
export const handleDismissUncaptured = repositoryOperation('dismiss', ({ fields: { folder, folderKey, withoutRemote } }) => {
  if (withoutRemote !== undefined) {
    return withoutRemote === true && folder === undefined && folderKey === undefined ? { withoutRemote: true as const }
      : badRequest('Nothing was dismissed: withoutRemote is true and stands alone. Next call: the same request with {"withoutRemote":true}, or with {} to dismiss this repository alone.');
  }
  if (folderKey === undefined) return { folder: folder === undefined ? null : folder };
  return typeof folderKey === 'string' && folder === undefined ? { folderKey } : badRequest('Nothing was dismissed: name one folder, by its path as folder or by its key as folderKey. Next call: the same request with one of them.');
}, (result, { machineId, rootKey }) => {
  if (result.refused === undefined) return ok({ dismissed: true, ...result } satisfies DismissAnswer);
  const example = `POST /api/uncaptured/${machineId}/${rootKey}/dismiss with {"folder":"~/scratch"}, or with {} to dismiss this repository alone`;
  if (result.refused === 'absent') return notFound();
  if (result.refused === 'folder') return badRequest(`Nothing was dismissed: the folder was refused (${result.detail}). Next call: ${example}.`);
  if (result.refused === 'conflict') return Response.json({ error: 'conflict', reason: `This machine's settings changed while saving; nothing was dismissed. Next call: the same request again.` }, { status: 409 });
  const reason = `Nothing was dismissed: ${result.detail ?? 'the setting could not be saved'}. Next call: the same request once that is put right`;
  // Dismissing this repository alone needs the same list, so it is no way round it.
  return result.refused === 'dismissed_list' ? Response.json({ error: result.refused, reason: `${reason}.` }, { status: 400 })
    : badRequest(`${reason}, or with {} to dismiss this repository alone.`);
});

/**
 * `POST /api/uncaptured/{machineId}/{rootKey}/restore`: ask again about a dismissed repository, so its machine's next
 * report lists it. With `{ folder: true }` the key is of a folder chosen never to be asked about, and the repositories in
 * it are asked about again. Only the member the machine belongs to may; another member's machine answers as an unknown one does.
 */
export const handleRestoreUncaptured = repositoryOperation('restore', ({ fields: { folder } }) => ({ folder: folder === true }), (result, { machineId, rootKey }) => {
  if (result.refused === undefined) return ok({ restored: result.restored, machineId, rootKey });
  if (result.refused === 'absent') return notFound();
  const again = `Next call: repeat POST /api/uncaptured/${machineId}/${rootKey}/restore.`;
  return result.refused === 'conflict' ? Response.json({ error: 'conflict', reason: `This machine's settings changed while saving; nothing was restored. ${again}` }, { status: 409 })
    : badRequest(`Nothing was restored: ${result.detail ?? 'the setting could not be saved'}. ${again}`);
});
