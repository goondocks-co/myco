import { resolveMachineSetting } from '@goondocks/myco-shared/member-protocol';
import { selectorsOf, identityQuery, operationQuery, deny, type Denial, type Principal, type Selectors, type AdmittedInput, type placementIntent } from './operation-input.js';
import { decideRunControl, isLiveRun } from '../api/run-admission.js';
import { parseJsonObject } from '../api/scope.js';
import { ALWAYS_ALLOWED } from '../mcp/run-allowlist.js';
import type { HeldEvidence } from '../db/runs/credential-runs.js';
import type { ProjectEvidence } from '../db/auth/visibility.js';
import { isSystemMember } from './member-kind.js';
import type { RelationalStore } from '../core/adapters.js';
import { protocolSnapshot, readAuthorization, type AuthorizationSnapshot, type MemberAuthorityRow } from '../db/auth/authorization.js';

export const SUBJECT_KINDS = ['public', 'account', 'enrollment', 'member', 'run', 'grant', 'runner', 'runner-registration', 'internal', 'telemetry'] as const;
export type SubjectKind = typeof SUBJECT_KINDS[number];
export const ACTIONS = ['read', 'enumerate', 'append', 'bootstrap', 'edit', 'status', 'admin', 'admin.read', 'owner', 'enroll.self', 'claimant.read', 'claimant.edit', 'cancel', 'execute', 'capture', 'dispatch', 'create', 'protocol', 'claim', 'lease', 'never'] as const;
export type Action = typeof ACTIONS[number];
export const RESOURCE_KINDS = ['protocol', 'settings', 'secret', 'directory', 'member', 'credential', 'machine', 'machine-settings', 'project', 'processed', 'plan', 'spore', 'raw', 'raw-index', 'run', 'grant', 'enrollment', 'backup', 'queue', 'runner', 'telemetry'] as const;
export type ResourceKind = typeof RESOURCE_KINDS[number];
export type Transport = 'http' | 'mcp';

export interface AuthorizationSubject {
  kind: SubjectKind;
  deploymentId: string;
  transport: Transport;
  live: boolean;
  memberId?: string;
  roleRevision?: string;
  membershipRevision?: string;
  ownerRevision?: string;
  ownerId?: string | null;
  label?: string | null;
  grantId?: string;
  purpose?: string | null;
  boundProjectId?: string | null;
  role?: 'owner' | 'admin' | 'member';
  projectId?: string;
  runId?: string;
  tokenId?: string;
  attempt?: number;
  /** The runner a runner credential belongs to, resolved by the serving store. */
  runnerId?: string;
}

export interface AuthorizationResource {
  kind: ResourceKind;
  deploymentId: string;
  exists: boolean;
  id?: string;
  projectId?: string;
  ownerMemberId?: string;
  claimantMemberId?: string;
  requestedBy?: string;
  runId?: string;
  tokenId?: string;
  attempt?: number;
  uploader?: boolean;
  protectedOwner?: boolean;
  ownerPending?: boolean;
  bootstrapAllowed?: boolean;
  grantedRole?: 'owner' | 'admin' | 'member';
  targetRevoked?: boolean;
}

export type AuthorizationSource =
  | { kind: 'path' } | { kind: 'query' } | { kind: 'own' } | { kind: 'none' }
  | { kind: 'body'; operation: 'dispatch' | 'enrollment' | 'lookup' }
  | { kind: 'oneOrServer'; selector: 'attention' | 'reread' | 'setting' }
  | { kind: 'set'; selector: 'namedOrMine' | 'mine' }
  | { kind: 'header'; operation: 'existing' | 'register' }
  | { kind: 'argumentThenHeader' }
  | { kind: 'place'; intent: keyof typeof placementIntent.key }
  | { kind: 'self'; target?: 'bootstrapHeader' }
  | { kind: 'server'; selector?: 'forbidProject' | 'requireTenancy' }
  | { kind: 'heldRun' } | { kind: 'runnerClaim' }
  | { kind: 'lease'; evidence: 'current' | 'observedAttempt' };

export interface AuthorizationDeclaration {
  readonly source: AuthorizationSource;
  subjects: readonly SubjectKind[];
  transport: Transport;
  resource: ResourceKind;
  resolver: 'deployment' | 'project' | 'machine' | 'credential' | 'member' | 'run' | 'raw' | 'protocol' | 'enrollment' | 'self-enrollment' | 'runner';
  action: Action | { actions: readonly [Action, ...Action[]]; resolve(input: Record<string, unknown>, resource?: AuthorizationResource): Action | null };
}

export const RESOURCE_RESOLVERS = {
  telemetry: ['deployment'], protocol: ['protocol'], settings: ['deployment', 'project'], secret: ['deployment', 'project'],
  directory: ['deployment'], member: ['member', 'deployment'], credential: ['credential', 'deployment', 'machine'],
  machine: ['machine', 'deployment'], 'machine-settings': ['machine'], project: ['project', 'deployment'],
  processed: ['project', 'deployment'], plan: ['project', 'deployment'], spore: ['project', 'deployment'],
  raw: ['raw', 'project', 'deployment'], 'raw-index': ['raw'], run: ['run', 'project', 'deployment'], grant: ['project'], enrollment: ['deployment', 'enrollment', 'self-enrollment'], backup: ['deployment'],
  queue: ['deployment'], runner: ['runner', 'deployment'],
} as const satisfies Record<ResourceKind, readonly AuthorizationDeclaration['resolver'][]>;

export const RESOURCE_ACTIONS = {
  telemetry: ['append'], protocol: ['protocol', 'never'], settings: ['read', 'admin', 'admin.read'], secret: ['admin'],
  directory: ['read'], member: ['read', 'admin', 'owner', 'bootstrap'], credential: ['read', 'edit', 'admin'],
  machine: ['read', 'edit', 'capture'], 'machine-settings': ['claimant.read', 'claimant.edit', 'capture'],
  project: ['read', 'create', 'admin'], processed: ['read', 'admin', 'capture'],
  plan: ['read', 'edit', 'status', 'capture'], spore: ['read', 'edit'], raw: ['read', 'enumerate', 'append', 'owner'], 'raw-index': ['enumerate'],
  run: ['read', 'dispatch', 'admin', 'cancel', 'execute'], grant: ['admin'], enrollment: ['protocol', 'admin', 'owner', 'enroll.self'], backup: ['admin'],
  queue: ['claim', 'lease'], runner: ['read', 'edit', 'admin'],
} as const satisfies Record<ResourceKind, readonly Action[]>;

export function supportsAction(kind: ResourceKind, action: Action): boolean {
  const actions: readonly Action[] | undefined = RESOURCE_ACTIONS[kind];
  return actions?.includes(action) === true;
}

/** The policy receives only identities and resource evidence resolved by the serving store. */
export function authorize(subject: AuthorizationSubject, action: Action, resource: AuthorizationResource): boolean {
  if (subject.live !== true || resource.exists !== true || !subject.deploymentId || subject.deploymentId !== resource.deploymentId) return false;
  if (!SUBJECT_KINDS.includes(subject.kind) || !supportsAction(resource.kind, action)) return false;
  if (subject.transport !== 'http' && subject.transport !== 'mcp') return false;
  if (action === 'never') return false;
  if (subject.kind === 'telemetry') return subject.transport === 'http' && resource.kind === 'telemetry' && action === 'append';
  if (resource.kind === 'telemetry') return false;
  if (resource.kind === 'protocol') return action === 'protocol' && subject.kind !== 'internal';
  if (subject.kind === 'public' || subject.kind === 'account' || subject.kind === 'enrollment' || subject.kind === 'runner-registration') return false;
  if (subject.kind === 'internal') return false;
  if (subject.kind === 'runner') {
    if (subject.transport !== 'http' || !subject.runnerId) return false;
    if (resource.kind === 'queue') return action === 'claim' || action === 'lease';
    return resource.kind === 'runner' && (action === 'read' || action === 'edit') && resource.id === subject.runnerId;
  }
  if (subject.kind === 'run' || subject.kind === 'grant') {
    if (!subject.projectId || subject.projectId !== resource.projectId || resource.kind === 'raw') return false;
    if (subject.kind === 'run') {
      if (!subject.runId || !subject.tokenId || subject.attempt === undefined || subject.runId !== resource.runId
        || subject.tokenId !== resource.tokenId || subject.attempt !== resource.attempt) return false;
      return (['processed', 'project', 'plan', 'spore', 'run'] as ResourceKind[]).includes(resource.kind)
        && (action === 'read' || ((resource.kind === 'plan' || resource.kind === 'spore') && action === 'edit') || (resource.kind === 'run' && action === 'execute'));
    }
    return (['processed', 'project', 'plan', 'spore'] as ResourceKind[]).includes(resource.kind)
      && (action === 'read' || (resource.kind === 'spore' && action === 'edit'));
  }
  if (!subject.memberId || !subject.role || !['owner', 'admin', 'member'].includes(subject.role)) return false;
  const admin = subject.role === 'owner' || subject.role === 'admin';
  if (resource.kind === 'queue') return false;
  if (resource.kind === 'runner') return subject.transport === 'http' && (action === 'read' || (action === 'admin' && admin));
  if (action === 'enroll.self') return subject.transport === 'http' && resource.kind === 'enrollment'
    && resource.ownerMemberId === subject.memberId && resource.grantedRole !== undefined
    && (subject.role === 'owner' || resource.grantedRole === 'member' || resource.grantedRole === subject.role);
  if (resource.kind === 'enrollment' && (resource.grantedRole === 'owner' || resource.grantedRole === 'admin') && subject.role !== 'owner') return false;
  if (action === 'owner') return subject.transport === 'http' && subject.role === 'owner';
  if (action === 'bootstrap') return subject.transport === 'http' && admin && resource.bootstrapAllowed === true && resource.ownerMemberId === subject.memberId;
  // An administrator reads what they run the server by through a tool as on the dashboard; changing it stays on the dashboard.
  if (action === 'admin.read') return admin;
  if (action === 'admin') return subject.transport === 'http' && admin && (resource.protectedOwner !== true || subject.role === 'owner');
  if (action === 'claimant.read' || action === 'claimant.edit') return resource.claimantMemberId === subject.memberId;
  if (resource.kind === 'raw-index') return action === 'enumerate';
  if (resource.kind === 'raw') return action === 'append' ? subject.transport === 'http' && resource.ownerMemberId === subject.memberId : (action === 'read' || action === 'enumerate') && resource.uploader === true;
  if (resource.kind === 'run') {
    if (action === 'execute') return false;
    if (action === 'cancel') return subject.transport === 'http' && (admin || resource.requestedBy === subject.memberId);
    if (action === 'dispatch') return subject.transport === 'http';
    return action === 'read';
  }
  if (resource.kind === 'credential' || resource.kind === 'machine') {
    if (action === 'capture') return resource.claimantMemberId === subject.memberId;
    if (resource.kind === 'credential' && resource.protectedOwner === true && subject.role !== 'owner' && resource.ownerMemberId !== subject.memberId) return false;
    return admin || resource.ownerMemberId === subject.memberId;
  }
  if (action === 'capture') return resource.kind === 'machine-settings' ? resource.claimantMemberId === subject.memberId : ['processed', 'plan'].includes(resource.kind);
  if (action === 'create') return resource.kind === 'project' && subject.transport === 'http';
  if (action === 'edit' || action === 'status') return resource.kind === 'plan' || resource.kind === 'spore';
  return action === 'read';
}

export function declaredAction(declaration: AuthorizationDeclaration, input: Record<string, unknown>, resource?: AuthorizationResource): Action | null {
  if (typeof declaration.action === 'string') return ACTIONS.includes(declaration.action) ? declaration.action : null;
  const action = declaration.action.resolve(input, resource);
  return action !== null && declaration.action.actions.includes(action) && ACTIONS.includes(action) ? action : null;
}

export function authorizeDeclaration(subject: AuthorizationSubject, declaration: AuthorizationDeclaration | undefined, input: Record<string, unknown>, resource: AuthorizationResource): boolean {
  return declaration !== undefined && permittedAction(subject, declaration, resource, declaredAction(declaration, input, resource));
}

function permittedAction(subject: AuthorizationSubject, declaration: AuthorizationDeclaration, resource: AuthorizationResource, action: Action | null): boolean {
  if (!declaration.source || declaration.transport !== subject.transport || !declaration.subjects.includes(subject.kind)
    || declaration.resource !== resource.kind || !(RESOURCE_RESOLVERS[declaration.resource] as readonly AuthorizationDeclaration['resolver'][])?.includes(declaration.resolver)) return false;
  return action !== null && authorize(subject, action, resource);
}

export async function deploymentIdentity(db: RelationalStore): Promise<string> {
  return (await readAuthorization(db, {})).deploymentId;
}

const effectiveRole = (row: MemberAuthorityRow | null, memberId: string): 'owner' | 'admin' | 'member' | undefined =>
  row?.owner === memberId ? 'owner' : row?.role === 'admin' ? 'admin' : row?.role === 'member' ? 'member' : undefined;

/** The live subject a member row is at the instant of its snapshot. */
export function memberSubjectOf(snapshot: Pick<AuthorizationSnapshot, 'deploymentId' | 'subjectMember'>, memberId: string, transport: Transport): AuthorizationSubject {
  const row = snapshot.subjectMember;
  const role = effectiveRole(row, memberId);
  return { kind: 'member', deploymentId: snapshot.deploymentId, transport, memberId, label: row?.label, roleRevision: row?.role_revision,
    ownerId: row?.owner, ownerRevision: row?.owner_revision, membershipRevision: row?.membership_revision,
    live: !isSystemMember(memberId) && row !== null && row.revoked_at === null && role !== undefined, role };
}

/** An existing recipient keeps its role; the ownership singleton determines owner authority. */
export function enrollmentResourceOf(snapshot: Pick<AuthorizationSnapshot, 'deploymentId' | 'targetMember'>, memberId: string | null, role: 'admin' | 'member'): AuthorizationResource {
  const resource: AuthorizationResource = { kind: 'enrollment', deploymentId: snapshot.deploymentId, exists: true, grantedRole: role };
  if (memberId === null) return resource;
  const row = snapshot.targetMember;
  resource.exists = !isSystemMember(memberId) && row !== null && row.revoked_at === null && (row.role === 'admin' || row.role === 'member');
  resource.targetRevoked = row !== null && row.revoked_at !== null;
  resource.ownerMemberId = memberId;
  resource.grantedRole = effectiveRole(row, memberId);
  return resource;
}

/** Machine claims and owner protection share one resource resolver across single and paged reads. */
export function machineResourcesOf(snapshot: Pick<AuthorizationSnapshot, 'deploymentId' | 'machineClaims'>, kind: 'machine' | 'machine-settings' | 'credential', machineIds: readonly string[]): AuthorizationResource[] {
  const claims = new Map(snapshot.machineClaims.map((row) => [row.machine_id, row]));
  return machineIds.map((id) => {
    const row = claims.get(id);
    return { kind, deploymentId: snapshot.deploymentId, exists: row !== undefined, id, ownerMemberId: row?.member_id, claimantMemberId: row?.member_id,
      protectedOwner: row !== undefined && row.member_id === row.owner };
  });
}

/** A credential's recorded member and current owner protection. */
export function credentialResourceOf(snapshot: Pick<AuthorizationSnapshot, 'deploymentId' | 'credential'>, tokenId: string): AuthorizationResource {
  const row = snapshot.credential;
  return { kind: 'credential', deploymentId: snapshot.deploymentId, exists: row !== null, id: tokenId,
    ownerMemberId: row?.member_id, protectedOwner: row !== null && row.member_id === row.owner };
}

export async function memberSubject(db: RelationalStore, memberId: string, transport: Transport): Promise<AuthorizationSubject> {
  return memberSubjectOf(await readAuthorization(db, { subjectMember: memberId }), memberId, transport);
}

type Relation = Readonly<{ kind: 'unrestricted' } | { kind: 'mine'; memberId: string; restriction?: string | null }
  | { kind: 'bound'; projectId: string }>;
type Destination = Readonly<Pick<ProjectEvidence, 'projectId' | 'archivedAt' | 'startRevision'>>;
type Scope =
  | { kind: 'one'; project: Destination; relation: Relation }
  | { kind: 'register'; projectId: string }
  | { kind: 'set'; relation: Relation; named?: readonly Destination[] }
  | { kind: 'own'; relation: Relation; memberId: string }
  | { kind: 'place'; intent: keyof typeof placementIntent.key; destination?: Destination }
  | { kind: 'heldRun'; run: Readonly<HeldEvidence> }
  | { kind: 'lease'; projectId?: string; admitted: boolean }
  | { kind: 'self' | 'none' | 'server' | 'runnerClaim' };

export interface Authorized {
  readonly kind: 'authorized';
  readonly subject: Readonly<AuthorizationSubject>;
  readonly action: Action;
  readonly resource: Readonly<AuthorizationResource>;
  readonly scope: Readonly<Scope>;
  readonly cacheIdentity: string;
  readonly settled?: Response;
}
export type Decision = Authorized | Denial;

function subjectOf(principal: Principal, transport: Transport, snapshot: AuthorizationSnapshot, held?: HeldEvidence): AuthorizationSubject {
  const { deploymentId, liveCredential, worker, grant } = snapshot;
  const base = { deploymentId, transport };
  switch (principal.kind) {
    case 'member': {
      const subject = memberSubjectOf(snapshot, principal.memberId, transport);
      const linked = principal.githubId === undefined || principal.githubId === snapshot.subjectMember?.github_id;
      const active = principal.tokenId === undefined || (liveCredential !== null &&
        (principal.machineId === undefined || principal.machineId === liveCredential.machine_id));
      return { ...subject, tokenId: principal.tokenId, live: subject.live && linked && active,
        boundProjectId: liveCredential?.bound_project_id, purpose: liveCredential?.purpose };
    }
    case 'grant': return { ...base, kind: 'grant', grantId: principal.grantId, projectId: grant?.projectId, live: grant?.projectId === principal.projectId };
    case 'runner': return { ...base, kind: 'runner', runnerId: principal.runnerId, tokenId: principal.credentialId, live: worker?.live === 1 };
    case 'run': {
      const attempt = held?.resumedAt ?? held?.startedAt ?? 0;
      const matching = transport === 'http' || (held?.id === principal.runId && attempt === principal.attempt &&
        held?.task === principal.task && (held?.dryRun === 1) === Boolean(principal.dryRun));
      return { ...base, kind: 'run', projectId: held?.projectId, runId: held?.id, tokenId: principal.tokenId, attempt,
        live: !!held && matching && held.dispatchedBy === principal.tokenId && (snapshot.credentialLive || principal.released === true) };
    }
    default: return { ...base, kind: principal.kind, live: true };
  }
}

function resourceOf(declaration: AuthorizationDeclaration, subject: AuthorizationSubject, selectors: Selectors,
  snapshot: AuthorizationSnapshot, project?: ProjectEvidence, held?: HeldEvidence): AuthorizationResource {
  const { resource: kind, resolver } = declaration;
  const { machineId, memberId, tokenId } = selectors;
  const resource: AuthorizationResource = { kind, deploymentId: snapshot.deploymentId, exists: true };
  if (project) resource.projectId = project.projectId;
  if (subject.kind === 'run') Object.assign(resource, { projectId: held?.projectId, runId: held?.id, tokenId: held?.dispatchedBy, attempt: subject.attempt });
  switch (resolver) {
    case 'self-enrollment': return enrollmentResourceOf(snapshot, subject.memberId ?? '', 'member');
    case 'enrollment': return enrollmentResourceOf(snapshot, memberId || null, selectors.body.role === 'admin' ? 'admin' : 'member');
    case 'machine': return machineResourcesOf(snapshot, kind as 'machine' | 'machine-settings' | 'credential', [machineId])[0]!;
    case 'credential': return credentialResourceOf(snapshot, tokenId);
    case 'member': {
      const row = snapshot.targetMember;
      return { ...resource, exists: row !== null, id: row?.id, protectedOwner: !!row && row.id === row.owner,
        ownerPending: !!row && row.owner === null, ownerMemberId: row?.id, grantedRole: effectiveRole(row, memberId),
        bootstrapAllowed: !snapshot.linkedAdminPresent };
    }
    case 'runner':
      resource.id = snapshot.worker?.id ?? snapshot.runnerId ?? undefined;
      resource.exists = resource.id !== undefined;
      break;
    case 'deployment':
      if (kind === 'member') {
        if (snapshot.ownership === null) throw new Error('Deployment ownership record is missing');
        resource.ownerPending = snapshot.ownership.memberId === null;
      }
      if (kind === 'machine' || kind === 'credential') resource.ownerMemberId = subject.memberId;
      break;
    case 'run':
      if (subject.kind === 'member') {
        const actor = parseJsonObject(project?.specification ?? '')?.actor;
        resource.exists = !!project?.runId;
        resource.runId = project?.runId ?? undefined;
        resource.requestedBy = typeof actor === 'string' ? actor : undefined;
      }
      break;
    case 'raw': resource.uploader = project?.uploader === 1; break;
    case 'project':
      if (declaration.action === 'append' && snapshot.liveCredential) resource.ownerMemberId = subject.memberId;
      break;
    case 'protocol': break;
  }
  return resource;
}

const destination = ({ projectId, archivedAt, startRevision }: ProjectEvidence): Destination =>
  Object.freeze({ projectId, archivedAt, startRevision });

function relationFor(subject: AuthorizationSubject): Relation {
  if (subject.projectId) return Object.freeze({ kind: 'bound', projectId: subject.projectId });
  if (subject.role !== 'member' && !subject.boundProjectId) return Object.freeze({ kind: 'unrestricted' });
  return Object.freeze({ kind: 'mine', memberId: subject.memberId!, restriction: subject.boundProjectId });
}

function scopeFor(declaration: AuthorizationDeclaration, subject: AuthorizationSubject, selectors: Selectors,
  snapshot: AuthorizationSnapshot, held?: HeldEvidence): Scope | Denial {
  const { source } = declaration;
  const { projects, lease } = snapshot;
  const { selection, projectId } = selectors;
  const relation = relationFor(subject);
  if (source.kind === 'lease') {
    if (projectId !== undefined && (!lease || lease.foreignAttempt)) return deny('no_project');
    return { kind: 'lease', projectId, admitted: (source.evidence === 'current' ? lease?.current : lease?.observed) === 1 };
  }
  if (source.kind === 'place') {
    const root = selection?.directive?.root;
    let target = projectId;
    if (root) {
      if (snapshot.machineClaims.length && snapshot.machineClaims[0]?.member_id !== subject.memberId) return deny('not_claimant');
      const map = resolveMachineSetting('capture.connect_roots', parseJsonObject(snapshot.directive ?? '')).effective as Record<string, string>;
      target = map[root] || undefined;
    }
    const project = target === undefined ? projects[0] : projects.find(p => p.projectId === target);
    if (target !== undefined && !project) return deny('no_project');
    return { kind: 'place', intent: source.intent, destination: project && destination(project) };
  }
  if (source.kind === 'set') {
    if (selection && projects.length !== selection.ids.length) return deny('no_project');
    return { kind: 'set', relation, named: selection && Object.freeze(projects.map(destination)) };
  }
  if (source.kind === 'own') return { kind: 'own', memberId: subject.memberId!, relation };
  if (source.kind === 'runnerClaim') return { kind: 'runnerClaim' };
  const project = projects[0];
  if (selection && !project) {
    if (source.kind === 'body' && source.operation === 'lookup') return deny('lookup_miss');
    if (selectors.register && projectId && !subject.boundProjectId) return { kind: 'register', projectId };
    return deny('no_project');
  }
  if (held) {
    if ((project?.projectId ?? projectId) !== held.projectId) return deny('no_project');
    return { kind: 'heldRun', run: Object.freeze(held) };
  }
  if (source.kind === 'none' || source.kind === 'self' || source.kind === 'server') return { kind: source.kind };
  if (!project) return { kind: 'server' };
  if (selectors.capture && project.archivedAt !== null) return deny('project_archived');
  return { kind: 'one', project: destination(project), relation };
}

function refusedAction(declaration: AuthorizationDeclaration, action: Action, resource: AuthorizationResource): Denial {
  if (action === 'bootstrap') return deny('bootstrap');
  if (resource.targetRevoked) return deny('member_revoked');
  if (resource.kind === 'credential' && declaration.resolver === 'credential' && action === 'edit') return deny('credential_edit');
  if (!resource.exists || declaration.resolver === 'machine' && resource.kind === 'credential') return deny('not_found');
  if (action === 'owner') return deny(resource.ownerPending ? 'owner_pending' : 'not_owner');
  if (resource.kind === 'machine-settings') return deny(declaration.source.kind === 'place' ? 'not_found' : 'not_claimant');
  return deny(action === 'admin' || action === 'admin.read' ? 'not_admin' : 'not_found');
}

const liveHeld = (snapshot: AuthorizationSnapshot, now: number, control?: string) => {
  const rows = control ? snapshot.heldRuns : snapshot.heldRuns.filter(run => isLiveRun(run, now));
  return rows.length === 1 ? rows[0] : undefined;
};

const workAllowed = (held: HeldEvidence | undefined, tool: Selectors['tool']) =>
  !held || !tool || held.enabled === 1 || (tool.name === ALWAYS_ALLOWED.tool && tool.op === ALWAYS_ALLOWED.op);

/** Decide solely on the evidence in the operation's serving-store snapshot. */
export function resolveAuthorizedScope(declaration: AuthorizationDeclaration, principal: Principal, selectors: Selectors,
  now: number, snapshot: AuthorizationSnapshot): Decision {
  const { control, body, tool } = selectors;
  const held = liveHeld(snapshot, now, control);
  const subject = subjectOf(principal, declaration.transport, snapshot, held);
  if (control && principal.kind === 'run' && !principal.released &&
    snapshot.heldRuns.some(run => run.task !== 'embedding-reconcile' || run.leaseExpiresAt !== null)) return deny('run_scope');
  if (!subject.live) {
    if (snapshot.worker?.removedAt != null) return { ...deny('runner_removed'), removedAt: snapshot.worker.removedAt };
    return deny(principal.kind === 'run' ? 'no_run' : 'ended');
  }
  const resource = resourceOf(declaration, subject, selectors, snapshot, snapshot.projects[0], held);
  const action = declaredAction(declaration, body, resource);
  if (action === null) return declaration.resolver === 'enrollment' ? deny('malformed', 'role must be admin or member') : deny('unserved');
  if (action === 'never' || !declaration.subjects.includes(subject.kind)) return deny('unserved');
  const allowed = permittedAction(subject, declaration, resource, action);
  if (!allowed && subject.role === 'member' && (action === 'admin' || action === 'admin.read' || action === 'owner'))
    return deny(declaration.resource === 'run' && declaration.source.kind === 'body' ? 'fresh_needs_admin' : 'not_admin');
  if (!allowed && (action === 'bootstrap' || action === 'claimant.edit' || action === 'claimant.read' ||
    (action === 'owner' && body.role === 'admin' && subject.role !== 'owner'))) return refusedAction(declaration, action, resource);
  const scope = scopeFor(declaration, subject, selectors, snapshot, held);
  if (scope.kind === 'refused') return scope;
  if (!workAllowed(held, tool)) return deny('unserved');
  if (!allowed) return refusedAction(declaration, action, resource);
  let settled: Response | undefined;
  if (control && held) {
    const admission = decideRunControl(held, control, body, now, held.work === 1, held.enabled === 1);
    if (!admission.held || (principal.kind === 'run' && principal.released && !admission.settled)) return deny('no_run');
    settled = admission.settled;
  }
  const cacheIdentity = JSON.stringify([subject.deploymentId, subject.kind, subject.memberId, subject.runnerId, subject.tokenId,
    subject.grantId, subject.runId, subject.attempt, subject.role, subject.roleRevision, subject.ownerRevision,
    subject.membershipRevision, subject.boundProjectId, subject.purpose, scope.kind === 'heldRun' ? held?.projectId : scope]);
  return Object.freeze({ kind: 'authorized', subject: Object.freeze(subject), resource: Object.freeze(resource),
    action, scope: Object.freeze(scope), cacheIdentity, settled });
}

export async function authorizeOperation(db: RelationalStore | undefined, declaration: AuthorizationDeclaration | undefined,
  principal: Principal, admittedInput: AdmittedInput, now: number): Promise<Decision> {
  if (!declaration?.source || !declaration.subjects.includes(principal.kind)) return deny('unserved');
  const selectors = selectorsOf(declaration, principal, admittedInput);
  if ('kind' in selectors) return selectors;
  if (principal.kind === 'public' || principal.kind === 'runner-registration' || principal.kind === 'enrollment')
    return resolveAuthorizedScope(declaration, principal, selectors, now, protocolSnapshot());
  if (!db) throw new Error('Operation requires a serving store');
  const snapshot = await readAuthorization(db, operationQuery(declaration, principal, selectors, now));
  return resolveAuthorizedScope(declaration, principal, selectors, now, snapshot);
}

/** A projection answers possible actions only. It cannot yield a resolved scope. */
export function projectsAction(subject: AuthorizationSubject, declaration: AuthorizationDeclaration, evidence: Partial<AuthorizationResource> = {}) {
  const resource = { deploymentId: subject.deploymentId, exists: true, ...evidence, kind: declaration.resource };
  const actions = typeof declaration.action === 'string' ? [declaration.action] : declaration.action.actions;
  return actions.some(action => permittedAction(subject, declaration, resource, action));
}

export async function operationProjection(db: RelationalStore, principal: Principal, now: number) {
  const snapshot = await readAuthorization(db, identityQuery(principal, now));
  const held = liveHeld(snapshot, now);
  const subject = subjectOf(principal, 'mcp', snapshot, held);
  if (!subject.live) return null;
  return (declaration: AuthorizationDeclaration, tool: NonNullable<Selectors['tool']>) => workAllowed(held, tool) &&
    projectsAction(subject, declaration, { projectId: subject.projectId, runId: subject.runId, tokenId: subject.tokenId, attempt: subject.attempt });
}
