import { selectedProjects, type ProjectSelection, type ProjectEvidence } from './visibility.js';
import { runnerEvidence, leaseEvidence, type LeaseEvidence, type LeaseQuery, type RunnerQuery, type RunnerEvidence } from './worker-evidence.js';
import type { RelationalStore } from '../../core/adapters.js';
import { controlRuns, heldRuns, type HeldEvidence } from '../runs/credential-runs.js';
import { linkedAdmin } from '../identity/link-policy.js';
import { remoteProject } from '../storage/project-remotes.js';
import { projectRemoteNameSql } from '../storage/project-remote-name.js';
import { projectCreationAllowed } from '../storage/projects.js';
import { rootDocumentsOf, rootDocumentsRead } from '../settings/admission.js';
import { deletableBy } from '../sessions/ownership.js';
import { commitNamed, read, type Bound } from '../index.js';

export interface MemberAuthorityRow { id: string; label: string | null; github_id: string | null; role_revision: string; membership_revision: string; owner_revision: string; role: string; revoked_at: number | null; owner: string | null }
/** A repository a machine reported for its member, and the Project its remote names now. */
interface ReportedRoot { label: string; remote: string | null; reason: string; folders: string | null; holder: string | null }
interface CredentialAuthorityRow { member_id: string; owner: string | null }
interface MachineClaimRow { machine_id: string; member_id: string; owner: string | null }

const deployment = read<[], { value: string }>({ name: 'authz.deployment', sql: "SELECT value FROM schema_meta WHERE key='deployment_id'" });
const ownership = read<[], { member_id: string | null }>({ name: 'authz.ownership', sql: 'SELECT member_id FROM deployment_ownership WHERE id=1' });
const member = read<[member: string], MemberAuthorityRow>({
  name: 'authz.member',
  sql: 'SELECT m.id,m.label,m.github_id,m.role,m.revoked_at,o.member_id AS owner,CAST(m.role_revision AS TEXT) AS role_revision,CAST(m.membership_revision AS TEXT) AS membership_revision,CAST(o.revision AS TEXT) AS owner_revision FROM members m LEFT JOIN deployment_ownership o ON o.id=1 WHERE m.id=?1',
});
interface LiveCredential { id: string; bound_project_id: string | null; purpose: string | null; machine_id: string | null; expires_at: number; rotates: number }
const liveCredential = read<[token: string, member: string, now: number, lapsed: number], LiveCredential>({
  name: 'authz.liveCredential',
  sql: `SELECT c.id,c.bound_project_id,c.purpose,c.machine_id,c.expires_at,c.rotates FROM member_credentials c JOIN members m ON m.id=c.member_id
    WHERE c.id=?1 AND c.member_id=?2 AND c.revoked_at IS NULL AND c.binding_ended_at IS NULL AND (c.expires_at>?3 OR ?4=1) AND m.revoked_at IS NULL`,
});
const liveGrant = read<[grant: string, now: number], { project_id: string }>({
  name: 'authz.liveGrant', sql: 'SELECT project_id FROM external_grants WHERE id=?1 AND revoked_at IS NULL AND expires_at>?2',
});
const reportedRoot = read<[machine: string, root: string, member: string], ReportedRoot>({
  name: 'authz.reportedRoot', sql: `SELECT u.label,u.remote,u.reason,u.folders,r.project_id AS holder FROM uncaptured_roots u
    LEFT JOIN project_remotes r ON r.remote=${projectRemoteNameSql('u.remote')} WHERE u.machine_id=?1 AND u.root_key=?2 AND u.member_id=?3`,
});
const credential = read<[token: string], CredentialAuthorityRow>({
  name: 'authz.credential',
  sql: 'SELECT c.member_id,o.member_id AS owner FROM member_credentials c LEFT JOIN deployment_ownership o ON o.id=1 WHERE c.id=?1',
});
const machines = read<[ids: string], MachineClaimRow>({
  name: 'authz.machines',
  sql: 'SELECT mc.machine_id,mc.member_id,o.member_id AS owner FROM machine_claims mc LEFT JOIN deployment_ownership o ON o.id=1 WHERE mc.machine_id IN (SELECT value FROM json_each(?1))',
});
const runner = read<[runner: string], { id: string }>({ name: 'authz.runner', sql: 'SELECT id FROM runners WHERE id=?1' });
const linkedAdminPresent = read<[], { present: number }>({ name: 'authz.linkedAdminPresent', sql: `SELECT 1 AS present FROM members la WHERE ${linkedAdmin('la')} LIMIT 1` });

/** What one request must know to be decided; each named part adds one bounded read to the set. */
export interface AuthorizationQuery {
  subjectMember?: string;
  targetMember?: string;
  ownership?: boolean;
  liveCredential?: { tokenId: string; memberId: string; now: number; lapsed?: boolean };
  grant?: { id: string; now: number };
  heldRuns?: string;
  control?: boolean;
  capability?: string;
  selection?: ProjectSelection;
  /** A repository on a machine: `reported` for the member's own view of it, which also asks whether they may create a Project. */
  root?: { machine: string; root: string; reported: boolean };
  worker?: RunnerQuery;
  lease?: LeaseQuery;
  credential?: string;
  machines?: readonly string[];
  runner?: string;
  /** One session, and the member who would delete it. */
  deletable?: { projectId: string; sessionId: string; memberId: string };
  linkedAdminPresent?: boolean;
}

export interface AuthorizationSnapshot {
  deploymentId: string;
  subjectMember: MemberAuthorityRow | null;
  targetMember: MemberAuthorityRow | null;
  /** Null when the singleton is absent or not asked for; `memberId` is null while no owner is recorded. */
  ownership: { memberId: string | null } | null;
  credentialLive: boolean;
  grant: { projectId: string } | null;
  heldRuns: HeldEvidence[];
  liveCredential: LiveCredential | null;
  projects: ProjectEvidence[];
  /** The stored leaves that place a machine's repositories, or null where its claim is not this member's. */
  rootDocuments: ReadonlyMap<string, string> | null;
  reportedRoot: ReportedRoot | null;
  /** The Project the remote in question names, whether or not this member may reach it. */
  remoteHolder: string | null;
  mayCreateProjects: boolean;
  worker: RunnerEvidence | null;
  lease: LeaseEvidence | null;
  credential: CredentialAuthorityRow | null;
  machineClaims: MachineClaimRow[];
  runnerId: string | null;
  /** Whether the session asked about is that member's to delete: theirs alone, or deleted by them. */
  sessionDeletable: boolean;
  linkedAdminPresent: boolean;
}

const when = <Row>(bound: Bound<Row, 'read'> | undefined): readonly Bound<Row, 'read'>[] => bound === undefined ? [] : [bound];

/**
 * One consistent read of everything a request is decided on. It decides the request and authorizes no write: each
 * write path asserts its authority in its own commit (the write-authority stores, `memberWriteStore`, `runWriteStore`,
 * `runnerWriteStore` or revision fences), so a snapshot that has gone stale refuses there.
 */
export async function readAuthorization(db: RelationalStore, query: AuthorizationQuery): Promise<AuthorizationSnapshot> {
  const { root } = query;
  const result = await commitNamed(db, {
    deployment: deployment.bind(),
    subjectMember: when(query.subjectMember === undefined ? undefined : member.bind(query.subjectMember)),
    targetMember: when(query.targetMember === undefined ? undefined : member.bind(query.targetMember)),
    ownership: when(query.ownership === true ? ownership.bind() : undefined),
    liveCredential: when(query.liveCredential === undefined ? undefined : liveCredential.bind(query.liveCredential.tokenId, query.liveCredential.memberId, query.liveCredential.now, query.liveCredential.lapsed ? 1 : 0)),
    grant: when(query.grant === undefined ? undefined : liveGrant.bind(query.grant.id, query.grant.now)),
    heldRuns: when(query.heldRuns === undefined ? undefined : (query.control ? controlRuns : heldRuns).bind(query.heldRuns, query.capability ?? null)),
    selected: when(query.selection === undefined ? undefined : selectedProjects(query.selection, query.subjectMember, query.liveCredential?.tokenId, query.grant?.id, query.heldRuns)),
    rootDocuments: when(root && rootDocumentsRead(root.machine, query.subjectMember ?? '')),
    reportedRoot: when(root?.reported ? reportedRoot.bind(root.machine, root.root, query.subjectMember ?? '') : undefined),
    remoteHolder: when(root && query.selection?.remote ? remoteProject(query.selection.remote) : undefined),
    creation: when(root?.reported ? projectCreationAllowed(query.subjectMember ?? '') : undefined),
    worker: when(query.worker === undefined ? undefined : runnerEvidence(query.worker)),
    lease: when(query.lease === undefined ? undefined : leaseEvidence(query.lease)),
    credential: when(query.credential === undefined ? undefined : credential.bind(query.credential)),
    machines: when(query.machines === undefined ? undefined : machines.bind(JSON.stringify(query.machines))),
    runner: when(query.runner === undefined ? undefined : runner.bind(query.runner)),
    deletable: when(query.deletable && deletableBy(query.deletable.projectId, query.deletable.sessionId, query.deletable.memberId)),
    linkedAdminPresent: when(query.linkedAdminPresent === true ? linkedAdminPresent.bind() : undefined),
  });
  const deploymentId = result.deployment.results[0]?.value;
  if (!deploymentId) throw new Error('Deployment identity is missing');
  const single = <Row>(rows: readonly { results: Row[] }[]): Row | null => rows[0]?.results[0] ?? null;
  const owner = single(result.ownership);
  const reported = single(result.reportedRoot);
  return {
    deploymentId,
    subjectMember: single(result.subjectMember),
    targetMember: single(result.targetMember),
    ownership: owner === null ? null : { memberId: owner.member_id },
    liveCredential: single(result.liveCredential),
    projects: result.selected[0]?.results ?? [],
    rootDocuments: rootDocumentsOf(result.rootDocuments[0]?.results ?? []),
    reportedRoot: reported,
    remoteHolder: single(result.remoteHolder)?.projectId ?? reported?.holder ?? null,
    mayCreateProjects: single(result.creation)?.allowed === 1,
    worker: single(result.worker),
    lease: single(result.lease),
    credentialLive: single(result.liveCredential) !== null,
    grant: single(result.grant) === null ? null : { projectId: single(result.grant)!.project_id },
    heldRuns: result.heldRuns[0]?.results ?? [],
    credential: single(result.credential),
    machineClaims: result.machines[0]?.results ?? [],
    runnerId: single(result.runner)?.id ?? null,
    sessionDeletable: single(result.deletable)?.deletable === 1,
    linkedAdminPresent: single(result.linkedAdminPresent) !== null,
  };
}

export function protocolSnapshot(): AuthorizationSnapshot {
  return {
    deploymentId: 'protocol', subjectMember: null, targetMember: null, ownership: null, credentialLive: false,
    grant: null, heldRuns: [], liveCredential: null, projects: [], rootDocuments: null, reportedRoot: null, remoteHolder: null, mayCreateProjects: false, worker: null, lease: null,
    credential: null, machineClaims: [], runnerId: null, sessionDeletable: false, linkedAdminPresent: false,
  };
}
