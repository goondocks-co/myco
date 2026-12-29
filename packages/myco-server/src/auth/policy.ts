import { vocabulary } from '@goondocks/myco-shared/member-protocol';
import type { VisibilitySubject } from '../db/auth/visibility.js';
import type { AuthorizationSnapshot, MemberAuthorityRow } from '../db/auth/authorization.js';
import type { RunControlName } from '../core/run-controls.js';
import { isSystemMember } from './member-kind.js';

export const SUBJECT_KINDS = ['public', 'account', 'enrollment', 'member', 'run', 'grant', 'runner', 'runner-registration', 'internal', 'telemetry'] as const;
export type SubjectKind = typeof SUBJECT_KINDS[number];
export const ACTIONS = ['read', 'enumerate', 'append', 'bootstrap', 'edit', 'erase', 'delete', 'status', 'admin', 'admin.read', 'owner', 'place', 'leave', 'enroll.self', 'claimant.read', 'claimant.edit', 'cancel', 'execute', 'capture', 'dispatch', 'create', 'protocol', 'claim', 'lease', 'never'] as const;
export type Action = typeof ACTIONS[number];
export const RESOURCE_KINDS = ['protocol', 'settings', 'secret', 'directory', 'member', 'credential', 'machine', 'machine-settings', 'project', 'processed', 'session', 'plan', 'spore', 'raw', 'raw-index', 'run', 'grant', 'enrollment', 'backup', 'queue', 'runner', 'telemetry'] as const;
export type ResourceKind = typeof RESOURCE_KINDS[number];
export type Transport = 'http' | 'mcp';

export interface AuthorizationSubject extends VisibilitySubject {
  kind: SubjectKind;
  deploymentId: string;
  transport: Transport;
  live: boolean;
  roleRevision?: string;
  membershipRevision?: string;
  ownerRevision?: string;
  ownerId?: string | null;
  label?: string | null;
  grantId?: string;
  purpose?: string | null;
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

export const placementIntent = vocabulary('machineResolve', 'joinCreate', 'dashboardCreate', 'connect');
export type AuthorizationSource =
  | { kind: 'path'; parameter?: 'keyId' } | { kind: 'query' } | { kind: 'own' } | { kind: 'none' }
  | { kind: 'body'; operation: 'dispatch' | 'enrollment' | 'lookup' }
  | { kind: 'oneOrServer'; selector: 'attention' | 'reread' | 'setting' }
  | { kind: 'set'; selector: 'namedOrMine' | 'mine' }
  | { kind: 'header' }
  | { kind: 'argumentThenHeader' }
  | { kind: 'place'; intent: keyof typeof placementIntent.key }
  | { kind: 'self' }
  | { kind: 'server'; selector?: 'forbidProject' | 'requireTenancy' }
  | { kind: 'heldRun'; control?: RunControlName } | { kind: 'runnerClaim' }
  | { kind: 'lease'; evidence: 'current' | 'observedAttempt' };

export interface AuthorizationDeclaration {
  readonly source: AuthorizationSource;
  subjects: readonly SubjectKind[];
  transport: Transport;
  resource: ResourceKind;
  resolver: 'deployment' | 'project' | 'session' | 'machine' | 'credential' | 'member' | 'run' | 'raw' | 'protocol' | 'enrollment' | 'self-enrollment' | 'runner';
  action: Action | { actions: readonly [Action, ...Action[]]; resolve(input: Record<string, unknown>, resource?: AuthorizationResource): Action | null };
}

export const RESOURCE_RESOLVERS = {
  telemetry: ['deployment'], protocol: ['protocol'], settings: ['deployment', 'project'], secret: ['deployment', 'project'],
  directory: ['deployment'], member: ['member', 'deployment'], credential: ['credential', 'deployment', 'machine'],
  machine: ['machine', 'deployment'], 'machine-settings': ['machine'], project: ['project', 'deployment'],
  processed: ['project', 'deployment'], session: ['session', 'project'], plan: ['project', 'deployment'], spore: ['project', 'deployment'],
  raw: ['raw', 'project', 'deployment'], 'raw-index': ['raw'], run: ['run', 'project', 'deployment'], grant: ['project'], enrollment: ['deployment', 'enrollment', 'self-enrollment'], backup: ['deployment'],
  queue: ['deployment'], runner: ['runner', 'deployment'],
} as const satisfies Record<ResourceKind, readonly AuthorizationDeclaration['resolver'][]>;

export const RESOURCE_ACTIONS = {
  telemetry: ['append'], protocol: ['protocol', 'never'], settings: ['read', 'admin', 'admin.read'], secret: ['admin'],
  directory: ['read'], member: ['admin', 'admin.read', 'owner', 'place', 'leave', 'bootstrap'], credential: ['read', 'edit', 'admin'],
  machine: ['read', 'edit', 'capture'], 'machine-settings': ['claimant.read', 'claimant.edit', 'capture'],
  project: ['read', 'create', 'admin'], processed: ['read', 'admin', 'capture'], session: ['delete'],
  plan: ['read', 'edit', 'status', 'capture'], spore: ['read', 'edit', 'erase', 'admin'], raw: ['read', 'enumerate', 'append', 'owner'], 'raw-index': ['enumerate'],
  run: ['read', 'dispatch', 'admin', 'cancel', 'execute'], grant: ['admin'], enrollment: ['protocol', 'admin', 'owner', 'enroll.self'], backup: ['admin'],
  queue: ['claim', 'lease'], runner: ['read', 'edit', 'admin'],
} as const satisfies Record<ResourceKind, readonly Action[]>;

export function supportsAction(kind: ResourceKind, action: Action): boolean {
  const actions: readonly Action[] | undefined = RESOURCE_ACTIONS[kind];
  return actions?.includes(action) === true;
}

function validSource(source: AuthorizationSource): boolean {
  switch (source.kind) {
    case 'path': return source.parameter === undefined || source.parameter === 'keyId';
    case 'body': return ['dispatch', 'enrollment', 'lookup'].includes(source.operation);
    case 'oneOrServer': return ['attention', 'reread', 'setting'].includes(source.selector);
    case 'set': return source.selector === 'namedOrMine' || source.selector === 'mine';
    case 'place': return Object.hasOwn(placementIntent.key, source.intent);
    case 'server': return source.selector === undefined || source.selector === 'forbidProject' || source.selector === 'requireTenancy';
    case 'lease': return source.evidence === 'current' || source.evidence === 'observedAttempt';
    case 'header': case 'self': case 'query': case 'own': case 'none': case 'argumentThenHeader': case 'heldRun': case 'runnerClaim': return true;
    default: return false;
  }
}

/** Validate the whole declaration before resolving any caller-supplied selector. */
export function validOperation(declaration: AuthorizationDeclaration | undefined): declaration is AuthorizationDeclaration {
  if (!declaration?.source || !validSource(declaration.source)) return false;
  const { transport, subjects, resource, resolver, action } = declaration;
  if (transport !== 'http' && transport !== 'mcp') return false;
  if (!Array.isArray(subjects) || !subjects.length || !subjects.every(kind => SUBJECT_KINDS.includes(kind))) return false;
  if (!RESOURCE_KINDS.includes(resource) || !(RESOURCE_RESOLVERS[resource] as readonly string[]).includes(resolver)) return false;
  if (typeof action === 'string') return supportsAction(resource, action);
  return !!action && typeof action.resolve === 'function' && Array.isArray(action.actions) && action.actions.length > 0
    && action.actions.every(candidate => supportsAction(resource, candidate));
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
  // A credential bound to one Project works in that Project: it administers nothing, owns nothing and creates no Project, whoever holds it.
  const unbound = !subject.boundProjectId;
  const admin = unbound && (subject.role === 'owner' || subject.role === 'admin');
  if (resource.kind === 'queue') return false;
  if (resource.kind === 'runner') return subject.transport === 'http' && (action === 'read' || (action === 'admin' && admin));
  if (action === 'enroll.self') return subject.transport === 'http' && resource.kind === 'enrollment'
    && resource.ownerMemberId === subject.memberId && resource.grantedRole !== undefined
    && (subject.role === 'owner' || resource.grantedRole === 'member' || resource.grantedRole === subject.role);
  if (resource.kind === 'enrollment' && (resource.grantedRole === 'owner' || resource.grantedRole === 'admin') && subject.role !== 'owner') return false;
  if (action === 'owner') return subject.transport === 'http' && subject.role === 'owner' && unbound;
  if (action === 'bootstrap') return subject.transport === 'http' && admin && resource.bootstrapAllowed === true && resource.ownerMemberId === subject.memberId;
  // An administrator reads what they run the server by through a tool as on the dashboard; changing it stays on the dashboard.
  if (action === 'admin.read') return admin;
  if (action === 'admin') return subject.transport === 'http' && admin && (resource.protectedOwner !== true || subject.role === 'owner');
  // Placing a person in a Project is any administrator's, whoever the person is.
  if (action === 'place') return subject.transport === 'http' && admin;
  // Leaving is only ever the person's own act, signed in to the dashboard: agents hold their person's credentials and change nobody's Projects.
  if (action === 'leave') return subject.transport === 'http' && !subject.tokenId && unbound && resource.ownerMemberId === subject.memberId;
  // Erasing a spore's words cannot be undone: it is an administrator's, from the dashboard or a tool; no key, no run and no bound credential holds it.
  if (action === 'erase') return admin;
  // A session is an administrator's to delete, or the member's whose alone it is, signed in to the dashboard: no credential and no tool holds it.
  if (action === 'delete') return subject.transport === 'http' && !subject.tokenId && (admin || unbound && resource.ownerMemberId === subject.memberId);
  if (action === 'claimant.read') return resource.claimantMemberId === subject.memberId;
  if (action === 'claimant.edit') return unbound && resource.claimantMemberId === subject.memberId;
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
  if (action === 'create') return resource.kind === 'project' && subject.transport === 'http' && unbound;
  if (action === 'edit' || action === 'status') return resource.kind === 'plan' || resource.kind === 'spore';
  return action === 'read';
}

export function declaredAction(declaration: AuthorizationDeclaration, input: Record<string, unknown>, resource?: AuthorizationResource): Action | null {
  if (typeof declaration.action === 'string') return ACTIONS.includes(declaration.action) ? declaration.action : null;
  const action = declaration.action.resolve(input, resource);
  return action !== null && declaration.action.actions.includes(action) && ACTIONS.includes(action) ? action : null;
}

export function authorizeDeclaration(subject: AuthorizationSubject, declaration: AuthorizationDeclaration | undefined, input: Record<string, unknown>, resource: AuthorizationResource): boolean {
  return validOperation(declaration) && permittedAction(subject, declaration, resource, declaredAction(declaration, input, resource));
}

export function permittedAction(subject: AuthorizationSubject, declaration: AuthorizationDeclaration, resource: AuthorizationResource, action: Action | null): boolean {
  if (!declaration.source || declaration.transport !== subject.transport || !declaration.subjects.includes(subject.kind)
    || declaration.resource !== resource.kind || !(RESOURCE_RESOLVERS[declaration.resource] as readonly AuthorizationDeclaration['resolver'][])?.includes(declaration.resolver)) return false;
  return action !== null && authorize(subject, action, resource);
}

export const effectiveRole = (row: MemberAuthorityRow | null, memberId: string): 'owner' | 'admin' | 'member' | undefined =>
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
