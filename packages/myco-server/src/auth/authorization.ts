import { resolveMachineSetting } from '@goondocks/myco-shared/member-protocol';
import { selectorsOf, identityQuery, operationQuery, deny, type Denial, type Principal, type Selectors, type AdmittedInput } from './operation-input.js';
import { decideRunControl, isLiveRun } from '../api/run-admission.js';
import { parseJsonObject } from '../api/scope.js';
import { ALWAYS_ALLOWED } from '../mcp/run-allowlist.js';
import type { HeldEvidence } from '../db/runs/credential-runs.js';
import type { ProjectEvidence } from '../db/auth/visibility.js';
import type { RelationalStore } from '../core/adapters.js';
import { protocolSnapshot, readAuthorization, type AuthorizationSnapshot } from '../db/auth/authorization.js';

import {
  credentialResourceOf, declaredAction, effectiveRole, enrollmentResourceOf, machineResourcesOf, memberSubjectOf, permittedAction,
  type Action, type AuthorizationDeclaration, type AuthorizationResource, type AuthorizationSubject, type Transport, type placementIntent,
} from './policy.js';
export * from './policy.js';

export async function deploymentIdentity(db: RelationalStore): Promise<string> {
  return (await readAuthorization(db, {})).deploymentId;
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
    case 'grant': return { ...base, kind: 'grant', grantId: principal.grantId, projectId: grant?.projectId, live: grant !== null && grant.projectId === principal.projectId };
    case 'runner': return { ...base, kind: 'runner', runnerId: principal.runnerId, tokenId: principal.credentialId, live: worker?.live === 1 };
    case 'run': {
      const attempt = held?.resumedAt ?? held?.startedAt ?? 0;
      const matching = transport === 'http' || (held?.id === principal.runId && attempt === principal.attempt &&
        held?.task === principal.task && (held?.dryRun === 1) === Boolean(principal.dryRun));
      return { ...base, kind: 'run', projectId: held?.projectId, runId: held?.id, tokenId: principal.tokenId, attempt,
        live: !!held && matching && held.dispatchedBy === principal.tokenId && (snapshot.credentialLive || principal.released === true) };
    }
    case 'account': case 'enrollment': case 'public': case 'runner-registration': case 'telemetry':
      return { ...base, kind: principal.kind, live: true };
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
  if (!project) {
    if (source.kind === 'oneOrServer' || source.kind === 'body' && source.operation === 'enrollment') return { kind: 'server' };
    if (source.kind === 'body' && source.operation === 'lookup') return { kind: 'none' };
    return deny('no_project');
  }
  if (selectors.capture && project.archivedAt !== null) return deny('project_archived');
  return { kind: 'one', project: destination(project), relation };
}

function refusedAction(declaration: AuthorizationDeclaration, action: Action, resource: AuthorizationResource): Denial {
  if (action === 'bootstrap') return deny('bootstrap');
  if (resource.targetRevoked) return deny('member_revoked');
  if (resource.kind === 'credential' && declaration.resolver === 'credential' && action === 'edit') return deny('credential_edit');
  if (!resource.exists || declaration.resolver === 'machine' && resource.kind === 'credential') return deny('not_found');
  if (action === 'owner') return deny(resource.ownerPending ? 'owner_pending' : 'not_owner');
  if (resource.kind === 'machine-settings') return deny(declaration.source.kind === 'own' ? 'not_claimant' : 'not_found');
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
  if (!allowed && subject.role === 'member' && action === 'admin' && resource.kind === 'spore') return deny('spore_import');
  if (!allowed && subject.role === 'member' && (action === 'admin' || action === 'admin.read' || (action === 'owner' && !subject.tokenId)))
    return deny(declaration.resource === 'run' && declaration.source.kind === 'body' ? 'fresh_needs_admin' : 'not_admin');
  if (!allowed && (action === 'bootstrap' || action === 'claimant.edit' || action === 'claimant.read' ||
    (action === 'owner' && body.role === 'admin' && subject.role !== 'owner'))) return refusedAction(declaration, action, resource);
  if (!workAllowed(held, tool)) return deny('unserved');
  const scope = scopeFor(declaration, subject, selectors, snapshot, held);
  if (scope.kind === 'refused') return scope;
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
