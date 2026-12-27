import { isProjectId } from '@goondocks/myco-shared/member-protocol';
import { membershipRefusal } from '@goondocks/myco-shared/vocabulary';
import { commit, commitNamed, assertion, first, read, refusalCode, refusalDetail, write, type Bound } from '../index.js';
import { settingTexts } from '../../core/settings.js';
import { leafOffChecks } from '../../db/settings/admission.js';
import type { RelationalStore } from '../../core/adapters.js';
import { MAX_PROJECTS } from '../../constants.js';
import { emit } from '../../telemetry.js';
import { visibleProjectSql } from '../auth/visibility.js';
import { heldProjectMoved } from '../identity/held-people.js';
import { projectRemoteName } from './project-remote-name.js';
import { PLACEMENT_CHANGED } from './repository-placement.js';

export const PROJECT_NAME_MAX = 200;
const AUTO_CREATE_LEAF = 'capture.auto_create_projects';
const creationFailure = { invalid: 'invalid_field', disabled: 'auto_create_off', refused: 'refused', held: 'held', used: 'used' } as const;
/** Why a Project was not created: `held` where another holds its address, `refused` where the Deployment holds as many as it may, `used` where the id asked for has been a Project's here. */
export type CreationRefusal = typeof creationFailure[keyof typeof creationFailure];

const autoCreate = leafOffChecks(AUTO_CREATE_LEAF, JSON.stringify(false)).admission;
const POLICY = `(? IS NULL OR EXISTS (SELECT 1 FROM members creator WHERE creator.id=? AND creator.revoked_at IS NULL
  AND (creator.role='admin' OR (creator.role='member' AND ${autoCreate.sql}))))`;
const ACTIVE_PROJECTS = '(SELECT active FROM active_project_count WHERE slot=1)';
const CAPACITY = `${ACTIVE_PROJECTS} < ${MAX_PROJECTS}`;
const allowed = read<Array<string | null>, { allowed: number }>({
  name: 'storage.projectCreationAllowed',
  sql: `SELECT ${POLICY} AS allowed`,
});
const stillAllowed = assertion<Array<string | null>>({ name: 'storage.projectCreationStillAllowed', refusal: PLACEMENT_CHANGED, when: POLICY });
const insert = write<Array<string | number | null>, { project_id: string }>({
  name: 'storage.createProject',
  sql: `
  INSERT OR IGNORE INTO projects(project_id,name,created_at)
    SELECT ?,?,? WHERE ${POLICY} AND ${CAPACITY}
    AND (? IS NULL OR NOT EXISTS(SELECT 1 FROM project_remotes WHERE remote=?)) RETURNING project_id`,
});
const remoteBind = write<[string | null, string, number, string | null]>({
  name: 'storage.bindProjectRemote',
  sql: `
  INSERT OR IGNORE INTO project_remotes(remote,project_id,first_seen_at,bound_by)
    SELECT ?1,?2,?3,?4 WHERE ?1 IS NOT NULL
      AND EXISTS(SELECT 1 FROM projects WHERE project_id=?2 AND created_at=?3)
      AND NOT EXISTS(SELECT 1 FROM project_remotes WHERE project_id=?2)`,
});
const holding = read<[remote: string], { projectId: string; name: string }>({
  name: 'storage.holdingProject',
  sql: 'SELECT p.project_id AS projectId,p.name FROM project_remotes r JOIN projects p ON p.project_id=r.project_id WHERE r.remote=?1',
});
const PROJECT_LIMIT = refusalCode('project_limit');
const restoreCapacity = assertion<[string]>({
  name: 'storage.projectRestoreCapacity',
  refusal: PROJECT_LIMIT,
  detail: ACTIVE_PROJECTS,
  when: `NOT EXISTS(SELECT 1 FROM projects WHERE project_id=? AND archived_at IS NOT NULL AND removed_at IS NULL)
    OR ${CAPACITY}`,
});
const restore = write<[string], { project_id: string }>({
  name: 'storage.unarchiveProject',
  sql: `
  UPDATE projects SET archived_at=NULL,archived_by=NULL WHERE project_id=? AND archived_at IS NOT NULL AND removed_at IS NULL RETURNING project_id`,
});
const exists = read<[string], { project_id: string }>({
  name: 'storage.projectExistsForRestore',
  sql: 'SELECT project_id FROM projects WHERE project_id=? AND removed_at IS NULL',
});
type UnarchiveOutcome = 'restored' | 'absent' | 'not_archived'
  | { reason: 'project_limit'; active: number; limit: number };
export async function unarchiveProject(db: RelationalStore, projectId: string): Promise<UnarchiveOutcome> {
  try {
    const [, restored, present] = await commit(db, restoreCapacity.bind(projectId), restore.bind(projectId), exists.bind(projectId), heldProjectMoved(projectId));
    return restored.results.length === 1 ? 'restored' : present.results.length === 1 ? 'not_archived' : 'absent';
  } catch (error) {
    const active = capacityFailure(error);
    if (active !== null) return { reason: 'project_limit', active, limit: MAX_PROJECTS };
    throw error;
  }
}
function capacityFailure(error: unknown): number | null {
  const active = refusalDetail(error, PROJECT_LIMIT);
  return active === null ? null : Number(active);
}

export async function autoCreateProjects(db: RelationalStore): Promise<boolean> {
  return (await settingTexts(db, [AUTO_CREATE_LEAF])).get(AUTO_CREATE_LEAF) !== JSON.stringify(false);
}

/** Reads whether this member's machines may create a Project now. */
export const projectCreationAllowed = (memberId: string): Bound<{ allowed: number }, 'read'> => allowed.bind(memberId, memberId, ...autoCreate.params);
/** This member's machines may still create the Project a repository was placed on. */
export const creationStillAllowed = (memberId: string): Bound => stillAllowed.bind(memberId, memberId, ...autoCreate.params);

const capturing = read<[project: string], { projectId: string; name: string }>({
  name: 'storage.capturingProject', sql: 'SELECT project_id AS projectId,name FROM projects WHERE project_id=?1 AND archived_at IS NULL',
});

/** Reads a Project by its key while it accepts capture. */
export const capturingRead = (projectId: string): Bound<{ projectId: string; name: string }, 'read'> => capturing.bind(projectId);
/** A Project by its key while it accepts capture, or null. */
export const capturingProject = (db: RelationalStore, projectId: string) => first(db, capturingRead(projectId));

interface ProjectCreation {
  projectId: string;
  name: string;
  now: number;
  remote?: string | null;
}

/** Every Project creator commits the current actor policy, ceiling and optional remote binding together. */
function projectCreation(request: ProjectCreation, actorId: string | null) {
  const { projectId, now } = request;
  const name = request.name.trim();
  if (!isProjectId(projectId) || name.length === 0 || name.length > PROJECT_NAME_MAX)
    return null;
  const remote = request.remote == null ? null : projectRemoteName(request.remote);
  return { remote, writes: [
    insert.bind(projectId, name, now, actorId, actorId, ...autoCreate.params, remote, remote),
    remoteBind.bind(remote, projectId, now, actorId),
  ] as const };
}

const creationRefused = refusalCode(membershipRefusal.key.project_creation_refused);
const invalidCreation = assertion<[]>({
  name: 'storage.invalidCreation', when: '0', refusal: creationRefused, detail: `'${creationFailure.invalid}'`,
});
const idNeverUsed = assertion<[project: string]>({
  name: 'storage.projectIdNeverUsed', refusal: creationRefused, detail: `'${creationFailure.used}'`,
  when: ['projects', 'project_membership_history', 'sessions', 'events'].map(table => `NOT EXISTS (SELECT 1 FROM ${table} WHERE project_id=?1)`).join(' AND '),
});
/** No Project here holds this id, archived ones included, and nothing a deleted one left behind names it. */
export const projectIdNeverUsed = (projectId: string): Bound => idNeverUsed.bind(projectId);
const createdProject = assertion<Array<string | null>>({
  name: 'storage.requireProject', refusal: creationRefused,
  when: 'EXISTS (SELECT 1 FROM projects WHERE project_id=?1)',
  detail: `CASE WHEN EXISTS (SELECT 1 FROM project_remotes WHERE remote=?2 AND project_id<>?1) THEN '${creationFailure.held}'
    WHEN ${POLICY} THEN '${creationFailure.refused}' ELSE '${creationFailure.disabled}' END`,
});

/** A creator claiming membership must commit its Project or refuse the whole change. */
export function requireProjectCreation({ projectId, name, now, remote }: ProjectCreation, memberId: string) {
  const creation = projectCreation({ projectId, name, now, remote }, memberId);
  return creation === null ? [invalidCreation.bind()] : [
    ...creation.writes, createdProject.bind(projectId, creation.remote, memberId, memberId, ...autoCreate.params),
  ];
}

/** Why a required creation was refused, or null for any other failure. */
export const creationRefusal = (error: unknown) => refusalDetail(error, creationRefused) as CreationRefusal | null;

const JOINABLE = `SELECT 1 FROM project_remotes r JOIN projects p ON p.project_id=r.project_id
  WHERE r.remote=?1 AND ${visibleProjectSql('p.project_id', '?2', '?3', 'NULL', 'NULL', 'NULL')}`;
const REPOSITORY_REFUSED = refusalCode('repository_not_joined');
const joinable = assertion<[remote: string, member: string, token: string | null]>({
  name: 'storage.repositoryJoinable', refusal: REPOSITORY_REFUSED, when: `EXISTS (${JOINABLE} AND p.archived_at IS NULL)`,
  detail: `CASE WHEN EXISTS (${JOINABLE}) THEN 'archived' WHEN EXISTS (SELECT 1 FROM project_remotes WHERE remote=?1) THEN 'held' ELSE 'released' END`,
});

/**
 * The Project holding a repository's remote, joined in one commit with `guards` and `writes`. One this member may not
 * reach is `held`, whatever its state; `released` is a remote nothing holds any more.
 */
export async function joinHolder(
  db: RelationalStore, remote: string, member: { memberId: string; tokenId: string | null },
  { guards = [], writes = [] }: { guards?: readonly Bound[]; writes?: readonly Bound[] } = {},
): Promise<{ projectId: string; name: string } | { refused: 'archived' | 'held' | 'released' }> {
  const name = projectRemoteName(remote);
  try {
    const { joined } = await commitNamed(db, { guards, joinable: joinable.bind(name, member.memberId, member.tokenId), writes, joined: holding.bind(name) });
    return joined.results[0]!;
  } catch (error) {
    const refused = refusalDetail(error, REPOSITORY_REFUSED);
    if (refused === null) throw error;
    return { refused: refused as 'archived' | 'held' | 'released' };
  }
}

/** The operator creates a Project under an id of its own choosing, with no member in it. Answers whether this call created it. */
export async function createProject(db: RelationalStore, projectId: string, name: string, now: number): Promise<boolean> {
  const creation = projectCreation({ projectId, name, now }, null);
  if (creation === null) return false;
  const [created] = await commit(db, ...creation.writes);
  if (created.results.length === 1) emit({ kind: 'project_created', projectId, actor: 'operator' });
  return created.results.length === 1;
}
