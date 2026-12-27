import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { personMemberSql } from '../../auth/member-kind.js';
import { rawMemberResourceSql } from '../raw/resources.js';
import { read } from '../index.js';
import { projectRemoteName, projectRemoteNameSql } from '../storage/project-remote-name.js';
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';

export interface VisibilitySubject {
  memberId?: string;
  role?: 'owner' | 'admin' | 'member';
  projectId?: string;
  boundProjectId?: string | null;
}

export type Relation = Readonly<{ kind: 'unrestricted' } | { kind: 'mine'; memberId: string; restriction?: string | null }
  | { kind: 'bound'; projectId: string }>;

export function relationFor(subject: VisibilitySubject & { live: boolean }): Relation {
  if (!subject.live) throw new Error('Expected a live subject');
  if (subject.projectId) return Object.freeze({ kind: 'bound', projectId: subject.projectId });
  if (!subject.memberId || !subject.role) throw new Error('Expected a member relation');
  if ((subject.role === 'owner' || subject.role === 'admin') && !subject.boundProjectId) return Object.freeze({ kind: 'unrestricted' });
  return Object.freeze({ kind: 'mine', memberId: subject.memberId, restriction: subject.boundProjectId });
}

/** Standing in a Project: a live person who is an administrator or a member of it. */
export function standingSql(member: string, project: string): string {
  return `EXISTS (SELECT 1 FROM members standing WHERE standing.id=${member} AND standing.revoked_at IS NULL AND ${personMemberSql('standing.id')}
    AND (standing.role='admin' OR EXISTS (SELECT 1 FROM project_memberships held WHERE held.member_id=standing.id AND held.project_id=${project})))`;
}

/** The memberships of one live person with their Projects: `held` and `p`. */
const membershipsSql = (member: string): string => `members person CROSS JOIN project_memberships held
      ON person.id=${member} AND person.revoked_at IS NULL AND ${personMemberSql('person.id')} AND held.member_id=person.id
    CROSS JOIN projects p ON p.project_id=held.project_id`;

/** The caller and Project expressions belong to the enclosing statement. A person reaches a Project while they have standing there, and through a credential only while it is live and not bound elsewhere. */
export function visibleProjectSql(project: string, member: string, credential: string, grant: string, run: string, runId: string): string {
  return `CASE
    WHEN ${grant} IS NOT NULL THEN EXISTS (SELECT 1 FROM external_grants g WHERE g.id=${grant} AND g.project_id=${project})
    WHEN ${run} IS NOT NULL THEN EXISTS (SELECT 1 FROM agent_runs r WHERE r.project_id=${project} AND r.id=${runId}
      AND r.dispatched_by=${run} AND r.status='${runStatus.key.running}')
    ELSE ${standingSql(member, project)}
      AND (${credential} IS NULL OR EXISTS (SELECT 1 FROM member_credentials c WHERE c.id=${credential} AND c.member_id=${member}
        AND c.revoked_at IS NULL AND c.binding_ended_at IS NULL AND (c.bound_project_id IS NULL OR c.bound_project_id=${project}))) END`;
}

export interface ProjectSelection {
  ids: readonly string[];
  remote?: string | null;
  runId?: string;
  blob?: string;
  cancel?: string;
  directive?: { machine: string; root: string };
  uncaptured?: { machine: string; root: string };
}

export interface ProjectEvidence {
  projectId: string;
  archivedAt: number | null;
  startRevision: number | null;
  uploader: number | null;
  runId: string | null;
  specification: string | null;
}

const direct = '(SELECT project_id FROM projects WHERE project_id=k.value)';
const address = '(SELECT project_id FROM project_remotes WHERE remote=?2)';
const assigned = `(SELECT j.value FROM machine_settings s, json_each(CASE WHEN json_valid(s.value) THEN s.value END) j
  WHERE s.machine_id=?9 AND s.leaf='capture.connect_roots' AND j.key=?10 AND j.type='text' AND j.value<>'')`;
const holder = `(SELECT r.project_id FROM uncaptured_roots u JOIN project_remotes r ON r.remote=${projectRemoteNameSql('u.remote')}
  WHERE u.machine_id=?11 AND u.root_key=?12 AND u.member_id=?3)`;

const selected = read<[ids: string, remote: string | null, member: string | null, token: string | null, grant: string | null,
  run: string | null, blob: string | null, cancel: string | null, machine: string | null, root: string | null,
  ownerMachine: string | null, ownerRoot: string | null, runId: string | null], ProjectEvidence>({
  name: 'authz.selected',
  sql: `WITH keys AS (SELECT DISTINCT value FROM json_each(?1)),
    targets AS (SELECT CASE WHEN ?2 IS NULL THEN k.value ELSE COALESCE(${direct},${address}) END AS id FROM keys k
      UNION SELECT ${assigned} WHERE ?9 IS NOT NULL UNION SELECT ${holder} WHERE ?11 IS NOT NULL)
    SELECT visible.project_id AS projectId,visible.archived_at AS archivedAt,pm.start_revision AS startRevision,
      CASE WHEN ?7 IS NOT NULL THEN ${rawMemberResourceSql('visible.project_id', 'blob', '?7', '?3')} END AS uploader,
      a.id AS runId,a.dispatch_spec AS specification
    FROM targets t CROSS JOIN projects visible ON visible.project_id=t.id AND visible.removed_at IS NULL
    LEFT JOIN project_memberships pm ON pm.member_id=?3 AND pm.project_id=visible.project_id
    LEFT JOIN agent_runs a ON ?8 IS NOT NULL AND a.project_id=visible.project_id AND a.id=?8
    WHERE ${visibleProjectSql('visible.project_id', '?3', '?4', '?5', '?6', '?13')}`,
});

export function selectedProjects(selection: ProjectSelection, member?: string, token?: string, grant?: string, run?: string) {
  const { ids, remote, blob, cancel, directive, uncaptured } = selection;
  // A machine names a Project beside its remote, and the Project holding that remote is read too.
  return selected.bind(JSON.stringify(ids.length && !directive ? ids : [...ids, null]), remote ? projectRemoteName(remote) : null,
    member ?? null, token ?? null, grant ?? null, run ?? null, blob ?? null, cancel ?? null,
    directive?.machine ?? null, directive?.root ?? null, uncaptured?.machine ?? null, uncaptured?.root ?? null, selection.runId ?? null);
}

/**
 * V: the Projects a paged list reads, a removed one never, one row per Project, in a single statement text for every caller, chosen by
 * the named slots this builder owns and `admittedProjectsBinds` fills: `{vEvery}` (1 or 0) admits every Project, active
 * ones only unless `archived` (a list's own choice, inlined); `{vNamed}` (a JSON array) admits the Projects named,
 * archived or not; `{vMember}` alone admits the Projects that person is a member of, and with `{vBound}` the one their
 * credential is bound to while they have standing in it, both under the list's own choice. These two arms, filled for a
 * member's lists, read standing in the statement, so a person removed since the decision is admitted to nothing more.
 * `{vEvery}` and `{vNamed}` hold what the decision admitted: an administrator demoted, or a person removed from a
 * Project they named, keeps that for the rest of the one request, and the next is refused.
 */
export function admittedProjectsSql(archived: boolean): string {
  const listed = archived ? '' : ' AND p.archived_at IS NULL';
  return `SELECT p.project_id FROM projects p WHERE {vEvery}=1 AND p.removed_at IS NULL${listed}
    UNION ALL SELECT p.project_id FROM ${membershipsSql('{vMember}')} WHERE {vBound} IS NULL${listed}
    UNION ALL SELECT p.project_id FROM projects p WHERE p.project_id={vBound} AND p.removed_at IS NULL${listed} AND ${standingSql('{vMember}', 'p.project_id')}
    UNION ALL SELECT p.project_id FROM (SELECT DISTINCT value FROM json_each({vNamed})) n CROSS JOIN projects p ON p.project_id=n.value AND p.removed_at IS NULL`;
}

/** The binds of `admittedProjectsSql` for an admitted relation or one admitted Project. */
export function admittedProjectsBinds(admitted: AdmittedProjects | ProjectKey): { vEvery: 0 | 1; vNamed: string; vMember: string | null; vBound: string | null } {
  const none = { vEvery: 0, vNamed: '[]', vMember: null, vBound: null } as const;
  if ('projectId' in admitted) return { ...none, vNamed: JSON.stringify([admitted.projectId]) };
  if (admitted.kind === 'named') return { ...none, vNamed: JSON.stringify(admitted.projectIds) };
  return admitted.kind === 'mine' ? { ...none, vMember: admitted.memberId, vBound: admitted.restriction ?? null } : { ...none, vEvery: 1 };
}

/**
 * The active Projects a telemetry key's creator may receive spans in, or the one of them `project` names, keyed by the
 * creator's member id expression. This relation is not V: a telemetry key conveys no administrative role, so an
 * administrator receives where they are a member, as everybody does.
 */
export function telemetryCreatorProjectsSql(creatorId: string, project?: string): string {
  return `SELECT p.project_id FROM ${membershipsSql(creatorId)} WHERE p.archived_at IS NULL${project === undefined ? '' : ` AND held.project_id=${project}`}`;
}
