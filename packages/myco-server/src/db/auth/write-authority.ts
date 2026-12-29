import { memberWritePredicate } from './write-predicates.js';
import { personMemberSql } from '../../auth/member-kind.js';
import { SQL_NOW_MS } from '../../core/run-deadline.js';
import type { AuthorizationSnapshot } from './authorization.js';
import { visibleProjectSql, type ProjectEvidence } from './visibility.js';
import { assertion, refusalCode, type Bound } from '../index.js';

export const CREDENTIAL_ENDED = refusalCode('credential_ended');
export const GRANT_ENDED = refusalCode('grant_ended');
export const MEMBER_WRITE_REFUSED = refusalCode('member_write_refused');

/** A member's credential is unrevoked, its binding to a Project not ended, unexpired by the later of the server's clock and the store's, and its member live, at the commit that carries it. */
export const credentialWriteAuthority = assertion<[token: string, member: string, now: number]>({
  name: 'authz.credentialWrite',
  refusal: CREDENTIAL_ENDED,
  when: `EXISTS (SELECT 1 FROM member_credentials c JOIN members m ON m.id=c.member_id
    WHERE c.id=?1 AND c.member_id=?2 AND c.binding_ended_at IS NULL AND c.revoked_at IS NULL AND c.expires_at>MAX(?3,${SQL_NOW_MS}) AND m.revoked_at IS NULL AND m.role IN ('admin','member'))`,
});

/** A grant is unrevoked and still names this Project at the commit that carries it, and unexpired by the later of the server's clock and the store's. */
export const grantWriteAuthority = assertion<[grant: string, project: string, now: number]>({
  name: 'authz.grantWrite',
  refusal: GRANT_ENDED,
  when: `EXISTS (SELECT 1 FROM external_grants WHERE id=?1 AND project_id=?2 AND revoked_at IS NULL AND expires_at>MAX(?3,${SQL_NOW_MS}))`,
});

/** The member still holds the authority its request carries; `owner` is null when an admin acts for anyone. */
export const memberWriteAuthority = assertion<[actor: string, owner: string | null]>({
  name: 'authz.memberWrite',
  refusal: MEMBER_WRITE_REFUSED,
  when: memberWritePredicate('?1', '?2'),
});

export const PROJECT_WRITE_REFUSED = refusalCode('project_write_refused');
export const RESOURCE_WRITE_REFUSED = refusalCode('resource_write_refused');

const actor = assertion<[member: string, role: string, revision: string, owner: string | null, ownerRevision: string,
  linked: string | null, deployment: string, membership: string | null]>({
  name: 'authz.actor', refusal: MEMBER_WRITE_REFUSED,
  // A stale decision can still belong to a live member at the instant the batch refuses.
  detail: memberWritePredicate('?1', '?1'),
  when: `EXISTS (SELECT 1 FROM members m JOIN deployment_ownership o ON o.id=1
    WHERE m.id=?1 AND ${personMemberSql('m.id')} AND m.revoked_at IS NULL AND m.role=?2
    AND CAST(m.role_revision AS TEXT)=?3 AND o.member_id IS ?4 AND CAST(o.revision AS TEXT)=?5
    AND (?6 IS NULL OR m.github_id=?6) AND (?8 IS NULL OR CAST(m.membership_revision AS TEXT)=?8))
    AND EXISTS (SELECT 1 FROM schema_meta WHERE key='deployment_id' AND value=?7)`,
});

const targeted = `json_each(?1) j LEFT JOIN projects p ON p.project_id=json_extract(j.value,'$.projectId')`;
const unseen = `p.project_id IS NULL OR p.removed_at IS NOT NULL OR NOT (${visibleProjectSql('p.project_id', '?2', '?3', 'NULL', 'NULL', 'NULL')})`;
const projects = assertion<[targets: string, member: string, token: string | null, membership: string, active: number]>({
  name: 'authz.projectWrites', refusal: PROJECT_WRITE_REFUSED,
  // A membership that moved elsewhere can leave the caller every Project they named.
  detail: `NOT EXISTS (SELECT 1 FROM ${targeted} WHERE ${unseen})`,
  when: `EXISTS (SELECT 1 FROM members WHERE id=?2 AND CAST(membership_revision AS TEXT)=?4)
    AND NOT EXISTS (SELECT 1 FROM ${targeted}
      LEFT JOIN project_memberships pm ON pm.project_id=p.project_id AND pm.member_id=?2
      WHERE ${unseen} OR pm.start_revision IS NOT json_extract(j.value,'$.startRevision')
        OR (?5=1 AND p.archived_at IS NOT NULL))`,
});

const resource = assertion<[member: string | null, role: string | null, revision: string | null, revoked: number | null,
  machine: string | null, claimant: string | null, token: string | null, holder: string | null,
  project: string | null, run: string | null, specification: string | null]>({
  name: 'authz.resourceWrite', refusal: RESOURCE_WRITE_REFUSED,
  when: `(?1 IS NULL OR EXISTS (SELECT 1 FROM members t WHERE t.id=?1 AND t.role=?2
      AND CAST(t.role_revision AS TEXT)=?3 AND t.revoked_at IS ?4))
    AND (?5 IS NULL OR (SELECT member_id FROM machine_claims WHERE machine_id=?5) IS ?6)
    AND (?7 IS NULL OR (SELECT member_id FROM member_credentials WHERE id=?7) IS ?8)
    AND (?10 IS NULL OR EXISTS (SELECT 1 FROM agent_runs WHERE project_id=?9 AND id=?10 AND dispatch_spec IS ?11))`,
});

const presenter = assertion<[token: string, member: string, machine: string | null, purpose: string | null,
  project: string | null, rotates: number, lapsed: number, now: number]>({
  name: 'authz.presenter', refusal: CREDENTIAL_ENDED,
  when: `EXISTS (SELECT 1 FROM member_credentials c WHERE c.id=?1 AND c.member_id=?2
    AND c.machine_id IS ?3 AND c.purpose IS ?4 AND c.bound_project_id IS ?5 AND c.rotates=?6
    AND c.binding_ended_at IS NULL AND c.revoked_at IS NULL AND (?7=1 OR c.expires_at>MAX(?8,${SQL_NOW_MS})))`,
});

interface WriteSelection {
  /** Set where the request may place its person: the commit that does asserts their memberships itself. */
  joins?: boolean;
  targets?: readonly Pick<ProjectEvidence, 'projectId' | 'startRevision'>[];
  active?: boolean;
  linked?: string;
  lapsed?: boolean;
  machine?: string;
  credential?: string;
  requester?: string;
}

/** Bind immutable values at admission. Only the execution clock varies across attempts. */
export function memberEvidence(snapshot: AuthorizationSnapshot, selection: WriteSelection) {
  const { subjectMember: m, targetMember: target, liveCredential: token } = snapshot;
  if (!m) throw new Error('Missing member evidence');
  const { targets, joins, active, linked, lapsed, machine, credential, requester } = selection;
  const checks: Bound[] = [actor.bind(m.id, m.role, m.role_revision, m.owner, m.owner_revision,
    linked ?? null, snapshot.deploymentId, targets || joins ? null : m.membership_revision)];
  if (targets) checks.push(projects.bind(JSON.stringify(targets), m.id, token?.id ?? null, m.membership_revision, active ? 1 : 0));
  if (target || machine !== undefined || credential !== undefined || requester) {
    const run = snapshot.projects.find(row => row.runId === requester);
    checks.push(resource.bind(target?.id ?? null, target?.role ?? null, target?.role_revision ?? null, target?.revoked_at ?? null,
      machine ?? null, snapshot.machineClaims[0]?.member_id ?? null, credential ?? null, snapshot.credential?.member_id ?? null,
      run?.projectId ?? null, requester ?? null, run?.specification ?? null));
  }
  const id = token?.id;
  const values = token && [token.id, m.id, token.machine_id, token.purpose, token.bound_project_id, token.rotates, lapsed ? 1 : 0] as const;
  return { id, before: (clock: () => number) => values ? [presenter.bind(...values, clock()), ...checks] : checks };
}
