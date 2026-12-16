import { isProjectId } from '@goondocks/myco-shared/member-protocol';
import { membershipRefusal } from '@goondocks/myco-shared/vocabulary';
import { commit, commitNamed, assertion, first, read, refusalCode, refusalDetail, write, type Bound } from '../index.js';
import { settingTexts } from '../../core/settings.js';
import { leafOffChecks } from '../../db/settings/admission.js';
import type { RelationalStore } from '../../core/adapters.js';
import { MAX_PROJECTS } from '../../constants.js';
import { emit } from '../../telemetry.js';
import { visibleProjectSql } from '../auth/visibility.js';
import { projectRemoteName } from './project-remote-name.js';
import { PLACEMENT_CHANGED } from './repository-placement.js';

export const PROJECT_NAME_MAX = 200;
const AUTO_CREATE_LEAF = 'capture.auto_create_projects';
export type ProjectCreator = { kind: 'member'; memberId: string } | { kind: 'operator' };
const creationFailure = { invalid: 'invalid_field', disabled: 'auto_create_off', refused: 'refused' } as const;
export type ProjectAdmission =
  | { resolved: true; projectId: string; name: string; created: boolean; archived: boolean }
  | { resolved: false; reason: typeof creationFailure[keyof typeof creationFailure] };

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
const held = read<[string, string | null], { projectId: string; name: string; archivedAt: number | null }>({
  name: 'storage.createdProject',
  sql: `
  SELECT project_id AS projectId,name,archived_at AS archivedAt FROM projects
  WHERE project_id=CASE WHEN ?2 IS NULL THEN ?1 ELSE (SELECT project_id FROM project_remotes WHERE remote=?2) END`,
});
const PROJECT_LIMIT = refusalCode('project_limit');
const restoreCapacity = assertion<[string]>({
  name: 'storage.projectRestoreCapacity',
  refusal: PROJECT_LIMIT,
  detail: ACTIVE_PROJECTS,
  when: `NOT EXISTS(SELECT 1 FROM projects WHERE project_id=? AND archived_at IS NOT NULL)
    OR ${CAPACITY}`,
});
const restore = write<[string], { project_id: string }>({
  name: 'storage.unarchiveProject',
  sql: `
  UPDATE projects SET archived_at=NULL,archived_by=NULL WHERE project_id=? AND archived_at IS NOT NULL RETURNING project_id`,
});
const exists = read<[string], { project_id: string }>({
  name: 'storage.projectExistsForRestore',
  sql: 'SELECT project_id FROM projects WHERE project_id=?',
});
type UnarchiveOutcome = 'restored' | 'absent' | 'not_archived'
  | { reason: 'project_limit'; active: number; limit: number };
export async function unarchiveProject(db: RelationalStore, projectId: string): Promise<UnarchiveOutcome> {
  try {
    const [, restored, present] = await commit(db, restoreCapacity.bind(projectId), restore.bind(projectId), exists.bind(projectId));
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
function projectCreation(request: ProjectCreation, actor: ProjectCreator) {
  const { projectId, now } = request;
  const name = request.name.trim();
  if (!isProjectId(projectId) || name.length === 0 || name.length > PROJECT_NAME_MAX)
    return null;
  const remote = request.remote == null ? null : projectRemoteName(request.remote);
  const actorId = actor.kind === 'operator' ? null : actor.memberId;
  return { remote, actorId, writes: [
    insert.bind(projectId, name, now, actorId, actorId, ...autoCreate.params, remote, remote),
    remoteBind.bind(remote, projectId, now, actorId),
  ] as const };
}

const creationRefused = refusalCode(membershipRefusal.key.project_creation_refused);
const invalidCreation = assertion<[]>({
  name: 'storage.invalidCreation', when: '0', refusal: creationRefused, detail: `'${creationFailure.invalid}'`,
});
const createdProject = assertion<Array<string | null>>({
  name: 'storage.requireProject', refusal: creationRefused,
  when: 'EXISTS (SELECT 1 FROM projects WHERE project_id=?1)',
  detail: `CASE WHEN ${POLICY} THEN '${creationFailure.refused}' ELSE '${creationFailure.disabled}' END`,
});

/** A creator claiming membership must commit its Project or refuse the whole change. */
export function requireProjectCreation(request: Pick<ProjectCreation, 'projectId' | 'name' | 'now'>, memberId: string) {
  const { projectId, name, now } = request;
  const creation = projectCreation({ projectId, name, now }, { kind: 'member', memberId });
  return creation === null ? [invalidCreation.bind()] : [
    ...creation.writes, createdProject.bind(projectId, memberId, memberId, ...autoCreate.params),
  ];
}

/** Why a required creation was refused, or null for any other failure. */
export const creationRefusal = (error: unknown) => refusalDetail(error, creationRefused) as typeof creationFailure[keyof typeof creationFailure] | null;

const JOINABLE = `SELECT 1 FROM project_remotes r JOIN projects p ON p.project_id=r.project_id
  WHERE r.remote=?1 AND (p.project_id=?2 OR ${visibleProjectSql('p.project_id', '?3', '?4', 'NULL', 'NULL', 'NULL')})`;
const REPOSITORY_REFUSED = refusalCode('repository_not_joined');
const joinable = assertion<Array<string | null>>({
  name: 'storage.repositoryJoinable', refusal: REPOSITORY_REFUSED, when: `EXISTS (${JOINABLE} AND p.archived_at IS NULL)`,
  detail: `CASE WHEN EXISTS (${JOINABLE}) THEN 'archived' WHEN EXISTS (SELECT 1 FROM project_remotes WHERE remote=?1) THEN 'no_project'
    WHEN ${POLICY} THEN '${creationFailure.refused}' ELSE '${creationFailure.disabled}' END`,
});
type JoinRefusal = 'archived' | 'no_project' | 'refused' | 'auto_create_off';

/**
 * The Project a repository's remote names, or one created for it. One commit decides it: a Project is created only while
 * none holds the remote, and the answer is whichever holds it once that has run, so racing machines join one Project. A
 * holder this member may not reach, or an archived one, joins nothing, and `writes` land only with a Project joined.
 */
export async function joinRepository(
  db: RelationalStore, request: { projectId: string; name: string; now: number; remote: string }, member: { memberId: string; tokenId: string | null },
  { guards = [], writes = [] }: { guards?: readonly Bound[]; writes?: readonly Bound[] } = {},
): Promise<{ projectId: string; name: string; created: boolean } | { refused: JoinRefusal }> {
  const { memberId, tokenId } = member;
  const creation = projectCreation(request, { kind: 'member', memberId });
  if (creation === null) return { refused: creationFailure.refused };
  const { remote, writes: [project, binding] } = creation;
  try {
    const { project: created, joined } = await commitNamed(db, {
      guards, project, binding, joinable: joinable.bind(remote, request.projectId, memberId, tokenId, memberId, memberId, ...autoCreate.params),
      writes, joined: held.bind(request.projectId, remote),
    });
    const { projectId, name } = joined.results[0]!;
    if (created.results.length === 1) emit({ kind: 'project_created', projectId, actor: memberId });
    return { projectId, name, created: created.results.length === 1 };
  } catch (error) {
    const refused = refusalDetail(error, REPOSITORY_REFUSED);
    if (refused === null) throw error;
    return { refused: refused as JoinRefusal };
  }
}

export async function admitProject(db: RelationalStore, request: ProjectCreation, actor: ProjectCreator): Promise<ProjectAdmission> {
  const creation = projectCreation(request, actor);
  if (creation === null) return { resolved: false, reason: creationFailure.invalid };
  const { remote, actorId } = creation;
  const { projectId } = request;
  const [created, , found, permission] = await commit(
    db,
    ...creation.writes,
    held.bind(projectId, remote),
    allowed.bind(actorId, actorId, ...autoCreate.params),
  );
  if (created.results.length === 1)
    emit({ kind: 'project_created', projectId, actor: actor.kind === 'member' ? actor.memberId : 'operator' });
  const row = found.results[0] as { projectId: string; name: string; archivedAt: number | null } | undefined;
  if (row !== undefined)
    return {
      resolved: true,
      projectId: row.projectId,
      name: row.name,
      archived: row.archivedAt !== null,
      created: created.results.length === 1,
    };
  return { resolved: false, reason: permission.results[0]!.allowed !== 1 ? creationFailure.disabled : creationFailure.refused };
}

/** Explicit Project creation returns whether this operation inserted its identity. */
export async function createProject(
  db: RelationalStore,
  projectId: string,
  name: string,
  now: number,
  actor: ProjectCreator = { kind: 'operator' },
): Promise<boolean> {
  const result = await admitProject(db, { projectId, name, now }, actor);
  return result.resolved && result.created;
}
