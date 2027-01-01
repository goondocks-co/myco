/**
 * A member's own view of the Deployment's projects, over the CLI credential (#1499).
 *
 * `myco member join`, run inside a repository, connects that folder to a project on the member's Deployment: it lists
 * the projects to pick one, or creates one named for the folder. Both are credential-scoped member routes, answered to
 * any live member.
 *
 * A member creates a project while this Deployment lets members create them, and is in the project they create. Renaming, archiving and every other change to a project stay with an admin on the dashboard.
 */
import { emptyBody } from '../auth/members.js';
import { credentialOperation, credentialSummary, joinProjectOperation, remoteLookupOperation, repositoryOperation } from '../auth/operation-handler.js';
import { PROJECT_LIMIT_REACHED } from '@goondocks/myco-shared/vocabulary';
import {
  enclosingFoldersRefusal,
  type EnclosingFolder,
  HELD_STATES,
  type HeldState,
  isProjectId,
  LEGACY_PROJECT_ID_FIELD,
  MAX_REMOTE_CHARS,
  normalizeRemote, type PROJECT_CREATION_REFUSALS, REPOSITORY_HELD, REPOSITORY_HELD_CODE, REPOSITORY_LABEL_MAX, repositoryLabelRefusal,
} from '@goondocks/myco-shared/member-protocol';
import { PROJECT_NAME_MAX } from '../db/storage/projects.js';
import type { RepositoryState } from '../core/repository-placement.js';
import { ROOT_KEY } from '../core/settings.js';
import { MACHINE_UNCAPTURED_REASONS, type UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import { ok } from './scope.js';

/** What a person is told when no Project was created for them. */
export const CREATION_REFUSED = {
  invalid_field: `name is required, at most ${PROJECT_NAME_MAX} characters`,
  auto_create_off: 'this server creates projects only on the dashboard; an admin connects this repository',
  refused: PROJECT_LIMIT_REACHED,
  used: 'this server has already used this project id, so nothing was created and nobody was added to a project',
} satisfies Partial<Record<typeof PROJECT_CREATION_REFUSALS[number], string>>;

/** `POST /members/projects/list`: every project that accepts capture, newest activity first, with its session count. */
export const handleMemberProjectList = credentialSummary('projects', emptyBody, projects =>
  ok({ persisted: true, projects: projects.map((p) => ({ projectId: p.projectId, name: p.name, sessionCount: p.sessionCount, lastActivityAt: p.lastActivityAt })) }));

/** `POST /members/projects/by-remote` with `{ remote }`: the Project a canonical remote is bound to, or null where none that accepts this member's capture is. */
export const handleMemberProjectByRemote = remoteLookupOperation(
  () => ok({ persisted: false, code: 'invalid_field', reason: `remote must be a nonempty canonical remote of at most ${MAX_REMOTE_CHARS} characters` }),
  project => ok({ persisted: true, project }));

/**
 * `POST /members/projects` with `{ name, remote? }`: create a project for the member to connect a folder to, holding the
 * folder's remote. A remote a project already holds creates nothing: `created: false` names that project, where the
 * member may reach it. A Deployment at its ceiling creates nothing and says so.
 *
 * An administrator moving a Myco 1.4 project here also sends `legacyProjectId`, the id its history names, and the new
 * project takes it. An id this server has ever used creates nothing (`used`). Anyone else's request that carries the
 * field is refused before anything is read, so it tells them nothing about an id.
 */
export const handleCreateMemberProject = joinProjectOperation(({ fields: { name, remote, ...fields } }) => {
  const misnamed = remoteRefusal(remote);
  if (misnamed !== null) return invalid(misnamed);
  const created = { name: typeof name === 'string' ? name : '', remote: typeof remote === 'string' ? normalizeRemote(remote) : null };
  if (!Object.hasOwn(fields, LEGACY_PROJECT_ID_FIELD)) return created;
  const legacyProjectId = fields[LEGACY_PROJECT_ID_FIELD];
  return typeof legacyProjectId === 'string' && isProjectId(legacyProjectId) ? { ...created, legacyProjectId } : invalid(`${LEGACY_PROJECT_ID_FIELD} must be a project id`);
}, result => {
  if (!('refused' in result)) return ok({ persisted: true, ...result });
  switch (result.refused) {
    case 'held': return heldElsewhere();
    case 'archived': return ok({ persisted: false, code: result.refused, reason: missedReason(result.refused, 'holder') });
    case 'invalid_field': case 'auto_create_off': case 'refused': case 'used': return ok({ persisted: false, code: result.refused, reason: CREATION_REFUSED[result.refused] });
  }
});

/** The most sessions one report counts. */
const SESSIONS_MAX = 10_000;

/**
 * A repository as a member's machine names it: its key, its folder name, and its remote where it has one; and, from a
 * machine that says so, the folders around it, what it holds of the repository's capture and how many sessions met it
 * after its last report. A machine that says none of these names no folder, holds the capture and counts one session.
 */
function repositoryOf(body: Readonly<Record<string, unknown>>): { rootKey: string; label: string; remote: string | null; held: HeldState; sessions: number; folders: EnclosingFolder[] } | string {
  const rootKey = typeof body.rootKey === 'string' ? body.rootKey : '';
  if (!ROOT_KEY.test(rootKey)) return 'rootKey must be a repository key';
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (repositoryLabelRefusal(label, REPOSITORY_LABEL_MAX) !== null) return `label must be a folder name of at most ${REPOSITORY_LABEL_MAX} characters`;
  const misnamed = remoteRefusal(body.remote);
  if (misnamed !== null) return misnamed;
  const held = body.held ?? 'held';
  if (!(HELD_STATES as readonly unknown[]).includes(held)) return 'held must be held, full or expired';
  const sessions = body.sessions ?? 1;
  if (typeof sessions !== 'number' || !Number.isInteger(sessions) || sessions < 0 || sessions > SESSIONS_MAX) return `sessions must be a whole number from 0 to ${SESSIONS_MAX}`;
  const folders = body.folders ?? [];
  const misplaced = enclosingFoldersRefusal(folders);
  if (misplaced !== null) return `folders must be the folders around the repository, nearest first: ${misplaced}`;
  return { rootKey, label, remote: typeof body.remote === 'string' ? body.remote : null, held: held as HeldState, sessions,
    folders: (folders as EnclosingFolder[]).map(({ key, name }) => ({ key, name })) };
}

/** What `POST /members/projects/resolve` answers. */
type RepositoryAnswer =
  | { persisted: true; projectId: string; name: string; created: boolean }
  | { persisted: false; code: UncapturedReason | 'invalid_field'; reason: string }
  | { persisted: false; code: typeof REPOSITORY_HELD_CODE; reason: string };

const invalid = (reason: string): Response => ok({ persisted: false, code: 'invalid_field', reason } satisfies RepositoryAnswer);
/** A remote as a request may carry it; a checkout whose remote names no host is an ordinary one, and is read as having none. */
const remoteRefusal = (remote: unknown): string | null =>
  remote === undefined || (typeof remote === 'string' && remote.length <= MAX_REMOTE_CHARS) ? null : `remote must be at most ${MAX_REMOTE_CHARS} characters`;
/** The address belongs to a Project this person is not in. */
export const heldElsewhere = (): Response => ok({ persisted: false, code: REPOSITORY_HELD_CODE, reason: REPOSITORY_HELD } satisfies RepositoryAnswer);
/** What a machine is told when its stored connections kept an edit from landing. */
const unwritten = ({ refused, detail }: { refused: string; detail?: string }): Response =>
  Response.json({ persisted: false, code: refused, reason: detail ?? 'the connections changed; retry the edit' }, { status: refused === 'conflict' ? 409 : 400 });

/** Why a repository joined nothing, in the words its machine shows. `of` says whose Project is archived. */
function missedReason(missed: UncapturedReason, of: 'told' | 'holder' | null): string {
  if (missed === 'archived') return of === 'told' ? 'the project this repository was connected to no longer accepts capture' : 'the project this repository belongs to is archived';
  return missed === 'auto_create_off' || missed === 'refused' ? CREATION_REFUSED[missed] : 'a repository with no remote joins only when it is connected from "Needs you"';
}

/**
 * `POST /members/projects/resolve` with `{ rootKey, label, remote?, projectId?, folders?, asked? }`: the project a repository on the
 * member's machine joins. It joins the project named, or else what the machine is told to connect it to, and its remote
 * is bound there while no project holds it. Any other joins the project its remote names, or one created for it under its
 * folder name while this Deployment lets machines create projects. A repository with no remote joins only by name. A
 * remote held by a project the member is not in joins nothing and is not reported. A repository that joins is no longer reported; one that cannot is
 * reported for "Needs you", with why. With `asked: false` it joins all the same, and where it cannot it is not reported,
 * and an earlier report of it is forgotten: its machine says it lies where its person is never asked.
 */
export const handleResolveMemberProject = repositoryOperation('resolve', ({ fields }) => {
  const repository = repositoryOf(fields);
  if (typeof repository === 'string') return invalid(repository);
  if (fields.projectId !== undefined && (typeof fields.projectId !== 'string' || !isProjectId(fields.projectId))) return invalid('projectId must be a project id');
  if (fields.asked !== undefined && typeof fields.asked !== 'boolean') return invalid('asked must be true or false');
  const { label, held, sessions, folders } = repository;
  return { label, held, sessions, folders, asked: fields.asked !== false };
}, result => {
  if ('projectId' in result) return ok({ persisted: true, projectId: result.projectId, name: result.name, created: result.created } satisfies RepositoryAnswer);
  if ('missed' in result) return ok({ persisted: false, code: result.missed, reason: missedReason(result.missed, result.of) } satisfies RepositoryAnswer);
  if (result.refused === 'held') return heldElsewhere();
  return unwritten(result);
});

const isMachineReason = (value: unknown): value is typeof MACHINE_UNCAPTURED_REASONS[number] => (MACHINE_UNCAPTURED_REASONS as readonly unknown[]).includes(value);

/**
 * `POST /members/uncaptured` with `{ rootKey, label, remote?, folders?, reason }`: a repository the member's machine met and will
 * not join on its own, for "Needs you": outside the folders it captures, with no remote, or with sessions waiting there
 * and no folder left to join from, which is not listed while a Project holds its remote or another report names it.
 */
export const handleReportUncaptured = credentialOperation('reportRepository', body => {
  const fields = body.form === 'object' ? body.fields : {};
  const repository = repositoryOf(fields);
  if (typeof repository === 'string') return invalid(repository);
  const { reason } = fields;
  if (!isMachineReason(reason)) return invalid(`reason must be one of ${MACHINE_UNCAPTURED_REASONS.join(', ')}`);
  const remote = repository.remote === null ? null : normalizeRemote(repository.remote);
  if (reason === 'folder_gone' && remote === null) return invalid('a repository whose folder is gone is named by its remote');
  return { ...repository, remote, reason };
}, persisted => ok({ persisted }));

const REPOSITORY_STATES: readonly unknown[] = ['connected', 'left', 'quiet', 'withdrawn', 'full', 'expired'] satisfies RepositoryState[];

/**
 * `POST /members/uncaptured/state` with `{ rootKey, state }`: what became of a repository the machine reported.
 * `connected` forgets it, as a `myco member join` there connected it; `left` forgets it and stops telling the machine
 * to connect it, as `myco member leave` opted it out; `full` and `expired` record that the machine no longer holds its
 * capture; `quiet` and `withdrawn` forget it, and are accepted
 * (`persisted: true`, with `changed` saying whether a report was waiting) even when none was. Otherwise a repository the
 * machine never reported changes nothing.
 */
export const handleUncapturedState = credentialOperation('settleRepository', body => {
  const { rootKey, state } = body.form === 'object' ? body.fields : {};
  if (typeof rootKey !== 'string' || !ROOT_KEY.test(rootKey)) return invalid('rootKey must be a repository key');
  if (!REPOSITORY_STATES.includes(state)) return invalid('state must be connected, left, quiet, withdrawn, full or expired');
  return { rootKey, state: state as RepositoryState };
}, settled => {
  if (!settled.applied) return unwritten({ refused: settled.reason, detail: settled.detail });
  // Accepted whether or not a report was waiting: a report cleared already (dismissed, pruned) is forgotten all the same.
  return ok(settled.always ? { persisted: true, changed: settled.changed } : { persisted: settled.changed });
});
