import { decisionWriteStore, type DecisionRefusal } from './member-write-store.js';
import { grantWriteStore, runnerWriteStore, telemetryWriteStore } from './write-authority-store.js';
import { attemptOf } from '../core/run-deadline.js';
import type { RunControlName } from '../core/run-controls.js';
import { attemptStore, runTransitionStore, runWriteStore } from '../core/run-write-store.js';
import { runAccount, type RunAccount } from '../core/run-account.js';
import { memberEvidence } from '../db/auth/write-authority.js';
import { uploadSettlement, type UploadSettlement } from '../db/storage/object-lifecycle.js';
import { maintenanceRecords } from '../db/maintenance/outcomes.js';
import type { MaintenanceRecords } from '../core/store-maintenance.js';
import { REPOSITORY_HELD } from '@goondocks/myco-shared/member-protocol';
import { placementOf } from './placement.js';
import type { Placement } from '../core/repository-placement.js';
import type { NamedLease } from '../core/worker-lease.js';
import { selectorsOf, identityQuery, operationQuery, deny, type Denial, type Principal, type Selectors, type AdmittedInput } from './operation-input.js';
import { attemptCaller, decideRunControl, isLiveRun } from '../api/run-admission.js';
import { parseJsonObject } from '../api/scope.js';
import { ALWAYS_ALLOWED } from '../mcp/run-allowlist.js';
import type { HeldEvidence } from '../db/runs/credential-runs.js';
import { isPlacing } from '../db/identity/placement-guard.js';
import { relationFor, type Relation, type ProjectEvidence } from '../db/auth/visibility.js';
import type { AdmittedProjects, ProjectKey } from '../read/scope.js';
import type { RelationalStore, ServerEnv } from '../core/adapters.js';
import { protocolSnapshot, readAuthorization, type AuthorizationSnapshot } from '../db/auth/authorization.js';

import {
  credentialResourceOf, declaredAction, effectiveRole, enrollmentResourceOf, machineResourcesOf, memberSubjectOf, permittedAction, validOperation,
  type Action, type AuthorizationDeclaration, type AuthorizationResource, type AuthorizationSubject, type Transport, type placementIntent,
} from './policy.js';
export * from './policy.js';

export async function deploymentIdentity(db: RelationalStore): Promise<string> {
  return (await readAuthorization(db, {})).deploymentId;
}

export async function memberSubject(db: RelationalStore, memberId: string, transport: Transport): Promise<AuthorizationSubject> {
  return memberSubjectOf(await readAuthorization(db, { subjectMember: memberId }), memberId, transport);
}

type Destination = Readonly<Pick<ProjectEvidence, 'projectId' | 'archivedAt' | 'startRevision'>>;
const issuer = Symbol();

class SingleProject {
  static destination(value: ReadScope): Destination {
    if (!(#issuer in value) || value.#issuer !== issuer) throw new Error('Expected an admitted Project');
    return value.project;
  }

  readonly kind = 'one';
  readonly #issuer: typeof issuer;
  constructor(key: typeof issuer, readonly project: Destination, readonly relation: Relation) {
    this.#issuer = key;
    if (this.#issuer !== issuer) throw new Error('Invalid Project issuer');
    Object.freeze(this);
  }
}

class SelectedProjects {
  static destinations(value: ProjectSet): readonly Destination[] | undefined {
    if (!(#issuer in value) || value.#issuer !== issuer) throw new Error('Expected an admitted Project set');
    return value.named;
  }

  readonly kind = 'set';
  readonly #issuer: typeof issuer;
  constructor(key: typeof issuer, readonly relation: Relation, readonly named?: readonly Destination[]) {
    this.#issuer = key;
    if (this.#issuer !== issuer) throw new Error('Invalid Project set issuer');
    Object.freeze(this);
  }
}

export type ReadScope = SingleProject;
export type ProjectSet = SelectedProjects;

export function projectKey(scope: ReadScope): ProjectKey {
  return { projectId: SingleProject.destination(scope).projectId };
}

/** The relation a read across Projects covers: the Projects named, or every one the caller may see. */
export function admittedProjects(scope: ProjectSet): AdmittedProjects {
  const named = SelectedProjects.destinations(scope);
  return named ? Object.freeze({ kind: 'named', projectIds: Object.freeze(named.map(row => row.projectId)) }) : callerProjects(scope);
}

/**
 * The Projects the caller may see, whatever Projects the request named: the one a credential is bound to, the caller's
 * own, or every Project. A fact told beside a named set but about more than it is bounded by this relation.
 */
export function callerProjects(scope: ReadScope | ProjectSet): AdmittedProjects {
  if (scope.kind === 'one') SingleProject.destination(scope); else SelectedProjects.destinations(scope);
  const { relation } = scope;
  if (relation.kind === 'bound') return Object.freeze({ kind: 'named', projectIds: Object.freeze([relation.projectId]) });
  return relation;
}

type Scope = ReadScope | ProjectSet | Readonly<
  | { kind: 'own'; relation: Relation; memberId: string; projects: ProjectSet }
  | { kind: 'place'; intent: keyof typeof placementIntent.key; destination?: Destination }
  | { kind: 'heldRun'; run: Readonly<HeldEvidence> }
  | { kind: 'lease'; lease: NamedLease | null }
  | { kind: 'self' | 'none' | 'server' | 'runnerClaim' }>;

export interface Authorized {
  readonly kind: 'authorized';
  readonly subject: Readonly<AuthorizationSubject>;
  readonly action: Action;
  readonly resource: Readonly<AuthorizationResource>;
  readonly scope: Scope;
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
      const attempt = held ? attemptOf(held) : 0;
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
    // A sandbox code grants no role, so an administrator sponsoring their own asks for nothing more than a new invitation does.
    case 'enrollment': return enrollmentResourceOf(snapshot, memberId && !(memberId === subject.memberId && selectors.body.projectId !== undefined) ? memberId : null, selectors.body.role === 'admin' ? 'admin' : 'member');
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
    case 'session':
      resource.id = selectors.params.sessionId;
      if (snapshot.sessionDeletable) resource.ownerMemberId = subject.memberId;
      break;
    case 'raw':
      resource.id = selectors.selection?.blob;
      resource.uploader = project?.uploader === 1;
      break;
    case 'project':
      if (declaration.action === 'append' && snapshot.liveCredential) resource.ownerMemberId = subject.memberId;
      // The member's own sessions of the Project, whichever they are: each one named is judged in the commit that would delete it.
      if (kind === 'session') resource.ownerMemberId = subject.memberId;
      break;
    case 'protocol': break;
  }
  return resource;
}

const destination = ({ projectId, archivedAt, startRevision }: ProjectEvidence): Destination =>
  Object.freeze({ projectId, archivedAt, startRevision });

/** Which Project holds the repository a refusal is about. Kept beside the refusal, never in it, so no answer can carry it. */
const holders = new WeakMap<Denial, string>();
export const holderOf = (refusal: Denial): string | undefined => holders.get(refusal);

function scopeFor(declaration: AuthorizationDeclaration, subject: AuthorizationSubject, selectors: Selectors,
  snapshot: AuthorizationSnapshot, held?: HeldEvidence, placement: Placement | null = null): Scope | Denial {
  const { source } = declaration;
  const { projects, lease } = snapshot;
  const { selection, projectId } = selectors;
  if (source.kind === 'lease') {
    const { run } = selectors;
    if (!run) return { kind: 'lease', lease: null };
    if (!lease || lease.foreignAttempt) return deny('no_project');
    const standing = source.evidence === 'current' ? lease.standing ?? 'unknown' : lease.observed ? 'held' : 'unknown';
    return { kind: 'lease', lease: Object.freeze({ ...run, standing }) };
  }
  if (source.kind === 'place') {
    if (selection?.directive && snapshot.machineClaims.length && snapshot.machineClaims[0]?.member_id !== subject.memberId) return deny('not_claimant');
    // What the request or the machine's directive names comes first, then the Project its remote names.
    const named = placement?.named ?? null, { remoteHolder } = snapshot;
    const project = projects.find(row => row.projectId === (named ?? remoteHolder));
    if (named !== null && !project) return deny('no_project');
    // A credential bound to one Project places nothing anywhere else, and is told nothing of who holds the address.
    if (subject.boundProjectId) {
      if (!project && placement !== null && (placement.remote !== null || placement.told !== null)) return deny('no_project');
    } else if (remoteHolder !== null && (named === null || projectId !== undefined) && !projects.some(row => row.projectId === remoteHolder)) {
      const refusal = deny('repository_held', REPOSITORY_HELD);
      holders.set(refusal, remoteHolder);
      return refusal;
    }
    return { kind: 'place', intent: source.intent, destination: project && destination(project) };
  }
  if (source.kind === 'set') {
    if (!subject.projectId && !subject.memberId) return deny('unserved');
    if (selection && projects.length !== selection.ids.length) return deny('no_project');
    const rows = new Map(projects.map(row => [row.projectId, destination(row)]));
    if (selection?.ids.some(id => !rows.has(id))) return deny('no_project');
    return new SelectedProjects(issuer, relationFor(subject), selection && Object.freeze(selection.ids.map(id => rows.get(id)!)));
  }
  if (source.kind === 'own') {
    if (!subject.memberId) return deny('unserved');
    const relation = relationFor(subject);
    return { kind: 'own', memberId: subject.memberId, relation, projects: new SelectedProjects(issuer, relation) };
  }
  if (source.kind === 'runnerClaim') return { kind: 'runnerClaim' };
  const project = projects[0];
  if (selection && !project) {
    if (source.kind === 'body' && source.operation === 'lookup') return deny('lookup_miss');
    return deny('no_project');
  }
  if (held) {
    if ((project?.projectId ?? projectId) !== held.projectId) return deny('no_project');
    return { kind: 'heldRun', run: Object.freeze(held) };
  }
  if (source.kind === 'path' && source.parameter === 'keyId') return { kind: 'server' };
  if (source.kind === 'none' || source.kind === 'self' || source.kind === 'server') return { kind: source.kind };
  if (!project) {
    if (source.kind === 'oneOrServer' || source.kind === 'body' && source.operation === 'enrollment') return { kind: 'server' };
    if (source.kind === 'body' && source.operation === 'lookup') return { kind: 'none' };
    return deny('no_project');
  }
  if (selectors.capture && project.archivedAt !== null) return deny('project_archived');
  return new SingleProject(issuer, destination(project), relationFor(subject));
}

function refusedAction(declaration: AuthorizationDeclaration, action: Action, resource: AuthorizationResource): Denial {
  if (action === 'bootstrap') return deny('bootstrap');
  if (resource.targetRevoked) return deny('member_revoked');
  if (resource.kind === 'credential' && declaration.resolver === 'credential' && action === 'edit') return deny('credential_edit');
  if (!resource.exists || declaration.resolver === 'machine' && resource.kind === 'credential') return deny('not_found');
  if (action === 'owner') return deny(resource.ownerPending ? 'owner_pending' : 'not_owner');
  return deny(action === 'admin' || action === 'admin.read' || action === 'erase' || action === 'delete' ? 'not_admin' : 'not_found');
}

const liveHeld = (snapshot: AuthorizationSnapshot, now: number, control?: RunControlName) => {
  const rows = control ? snapshot.heldRuns : snapshot.heldRuns.filter(run => isLiveRun(run, now));
  return rows.length === 1 ? rows[0] : undefined;
};

/** A run may report whatever became of its Project's work; every other call it makes is that work. */
const isRunWork = (tool: NonNullable<Selectors['tool']>) => tool.name !== ALWAYS_ALLOWED.tool || tool.op !== ALWAYS_ALLOWED.op;
const workAllowed = (held: HeldEvidence | undefined, tool: Selectors['tool']) => !held || !tool || held.enabled === 1 || !isRunWork(tool);

/** Decide solely on the evidence in the operation's serving-store snapshot. */
function resolveAuthorizedScope(declaration: AuthorizationDeclaration, principal: Principal, selectors: Selectors,
  now: number, snapshot: AuthorizationSnapshot, placement: Placement | null): Decision {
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
  // A credential bound to one Project is refused as a member's, whoever holds it.
  const bound = Boolean(subject.boundProjectId);
  const asMember = subject.role === 'member' || bound;
  if (!allowed && asMember && action === 'admin' && resource.kind === 'spore') return deny('spore_import');
  if (!allowed && (asMember && (action === 'admin' || action === 'admin.read' || action === 'erase' || (action === 'owner' && !subject.tokenId))
    || bound && (action === 'owner' || action === 'create')))
    return deny(declaration.resource === 'run' && declaration.source.kind === 'body' ? 'fresh_needs_admin' : 'not_admin');
  // Whoever may place nobody learns neither the Project nor the person from the refusal.
  if (!allowed && action === 'place' && !permittedAction(subject, declaration, { ...resource, exists: true }, action)) return deny('not_admin');
  if (!allowed && (action === 'bootstrap' || action === 'claimant.edit' || action === 'claimant.read' ||
    (action === 'owner' && body.role === 'admin' && subject.role !== 'owner'))) return refusedAction(declaration, action, resource);
  if (!workAllowed(held, tool)) return deny('unserved');
  const scope = scopeFor(declaration, subject, selectors, snapshot, held, placement);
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
  Object.freeze(scope);
  return Object.freeze({ kind: 'authorized', subject: Object.freeze(subject), resource: Object.freeze(resource),
    action, scope, cacheIdentity, settled });
}

/** The member a request names, as the decision read them. */
export type AdmittedTarget = Readonly<{ id: string; revoked: boolean; linked: boolean; membershipRevision: number }>;

type WriteBinding = (clock: () => number, onRefused: (error: DecisionRefusal) => void) => RelationalStore;
const admissions = new WeakMap<Authorized, {
  declaration: AuthorizationDeclaration; bind?: WriteBinding; account?: WriteBinding; decisionsFor?: (admitted: ProtocolAdmission['principal']) => ToolDecisions; machineId?: string | null; target?: AdmittedTarget | null; placement?: Placement | null;
  settle?: UploadSettlement; maintenance?: MaintenanceRecords; telemetryKey?: string; runnerExpiresAt?: number;
}>();

export function admittedFor(decision: Authorized, declaration: AuthorizationDeclaration): boolean {
  return !!declaration && admissions.get(decision)?.declaration === declaration;
}

/** What a decision holds of the member it admitted, where `admits` finds it issued for the operation asking. */
function admittedMember(decision: Authorized, admits: boolean, expected: string) {
  const { subject } = decision;
  const held = admissions.get(decision);
  if (!admits || !held?.bind || subject.kind !== 'member' || !subject.memberId || subject.transport !== 'http') throw new Error(`Expected ${expected}`);
  return { memberId: subject.memberId, tokenId: subject.tokenId, machineId: held.machineId, target: held.target ?? null };
}

const dashboardViewer = (decision: Authorized): string =>
  admittedMember(decision, !decision.subject.tokenId, 'a dashboard admission').memberId;

/** Only a dashboard decision issued for one Project may supply a viewer to its child readers. */
export function dashboardProject(decision: Authorized) {
  const { scope } = decision;
  if (scope.kind !== 'one') throw new Error('Expected a dashboard Project admission');
  return { scope, memberId: dashboardViewer(decision) };
}

/** The same for a read across Projects: the ones the request named, or every Project its viewer may see. */
export function dashboardProjects(decision: Authorized) {
  const { scope } = decision;
  if (scope.kind !== 'set') throw new Error('Expected a dashboard admission across Projects');
  return { scope, memberId: dashboardViewer(decision) };
}

/** A summary names no Project. It covers every Project its viewer may see, over a session or the credential presented. */
export function summaryViewer(decision: Authorized) {
  const { scope, subject } = decision;
  const summary = scope.kind === 'set' ? SelectedProjects.destinations(scope) === undefined
    : scope.kind === 'own' || scope.kind === 'self' || scope.kind === 'server';
  const { memberId, tokenId } = admittedMember(decision, summary, 'a summary admission');
  return { projects: new SelectedProjects(issuer, relationFor(subject)), memberId, tokenId };
}

/**
 * A member's own resources: the one credential or machine the decision resolved, and the credential presented with its
 * machine. A Project fact told with them is one of the Projects their holder may see.
 */
export function ownAdmission(decision: Authorized) {
  const { scope, resource, subject } = decision;
  const { memberId, tokenId, machineId } = admittedMember(decision, scope.kind === 'own' || scope.kind === 'self', 'an admission to the member\'s own resources');
  return { memberId, target: resource.id, tokenId, machineId, projects: new SelectedProjects(issuer, relationFor(subject)) };
}

/** The Projects a member's machine may be told about, over whatever its credential was admitted to do. */
export function exchangeAdmission(decision: Authorized) {
  const { memberId, tokenId, machineId } = admittedMember(decision, !!decision.subject.tokenId, 'a credential admission');
  return { memberId, tokenId, machineId, projects: new SelectedProjects(issuer, relationFor(decision.subject)) };
}

/** A member acting on people: whom the decision read as their target, and the one Project it admitted, if it named one. */
export function administrationAdmission(decision: Authorized) {
  const { scope } = decision;
  const { memberId, tokenId, target } = admittedMember(decision, scope.kind === 'server' || scope.kind === 'self' || scope.kind === 'one', 'an administration admission');
  return { memberId, tokenId, target, projectId: scope.kind === 'one' ? projectKey(scope).projectId : null };
}

/** A signed-in administrator's decision about the whole server. It is the only one that may reach an owner no Project bounds. */
export function unrestrictedAdmission(decision: Authorized) {
  const { scope, subject } = decision;
  return admittedMember(decision, scope.kind === 'server' && !subject.tokenId && (subject.role === 'admin' || subject.role === 'owner'),
    'an administrator admission over the whole server').memberId;
}

/** The same administrator, with what a maintenance check writes once they have claimed it: its own record, even once their authority has ended. */
export function maintenanceAdmission(decision: Authorized) {
  const memberId = unrestrictedAdmission(decision);
  const maintenance = admissions.get(decision)?.maintenance;
  if (!maintenance) throw new Error('Expected an administrator admission over a serving store');
  return { memberId, maintenance };
}

/** Who a Project is created for, and the revision their memberships stood at. */
const creatorOf = (decision: Authorized, admits: boolean, expected: string) => {
  const { memberId, tokenId = null } = admittedMember(decision, admits, expected);
  return { memberId, tokenId, revision: Number(decision.subject.membershipRevision) };
};

/** A person creating a Project: from the dashboard, or over the credential their machine presents. */
export function creationAdmission(decision: Authorized) {
  const { scope } = decision;
  return creatorOf(decision, scope.kind === 'place' && (scope.intent === 'dashboardCreate' || scope.intent === 'joinCreate'), 'a creation admission');
}

/** What the decision read of the one repository a request places, or null where it named none. `bound` marks a credential that works in one Project alone. */
export function placementAdmission(decision: Authorized) {
  const { scope, subject } = decision;
  return { ...creatorOf(decision, scope.kind === 'place' || scope.kind === 'self', 'a placement admission'),
    bound: Boolean(subject.boundProjectId), placed: admissions.get(decision)?.placement ?? null };
}

/** The Project a remote led to, or null where the request named no remote to look up. */
export function lookupDestination(decision: Authorized): ProjectKey | null {
  const { scope, subject } = decision;
  admittedMember(decision, (scope.kind === 'one' || scope.kind === 'none') && !!subject.tokenId, 'a lookup admission');
  return scope.kind === 'one' ? projectKey(scope) : null;
}

/** An administrator linking their own account while nobody has. */
export function bootstrapAdmission(decision: Authorized) {
  const { memberId, tokenId } = admittedMember(decision, decision.action === 'bootstrap' && !!decision.subject.tokenId, 'a bootstrap admission');
  return { memberId, tokenId };
}

/** A machine at the one Project its request named. */
export function machineAdmission(decision: Authorized) {
  const { scope } = decision;
  const { memberId, tokenId, machineId } = admittedMember(decision, scope.kind === 'one', 'a machine at one Project');
  if (scope.kind !== 'one' || !tokenId || !machineId) throw new Error('Expected a machine at one Project');
  return { memberId, writer: { projectId: projectKey(scope).projectId, machineId, tokenId } };
}

/** The same for what it captures. `settle` releases an upload even once that authority has ended. */
export function captureAdmission(decision: Authorized) {
  const settle = admissions.get(decision)?.settle;
  if (!settle || !(decision.action === 'capture' || (decision.action === 'append' && decision.resource.kind === 'raw'))) throw new Error('Expected a capture admission');
  return { ...machineAdmission(decision), settle };
}

/** Decides one caller's calls of a protocol, each on what the store holds then. It carries no store, and takes no other caller. */
export interface ToolDecisions {
  decide(declaration: AuthorizationDeclaration | undefined, input: AdmittedInput, now: number): Promise<Decision>;
  offer(now: number): ReturnType<typeof operationProjection>;
}

/** Decisions for the one caller a route admitted, fixed here: a run is the attempt its admission held. */
export function toolDecisions(db: RelationalStore, admitted: ProtocolAdmission['principal']): ToolDecisions {
  const principal: Principal = Object.freeze(admitted.kind !== 'run' ? { ...admitted } : { kind: 'run', tokenId: admitted.tokenId, runId: admitted.run.id,
    attempt: attemptOf(admitted.run), task: admitted.run.task, dryRun: admitted.run.dryRun === 1 });
  return Object.freeze({
    decide: (declaration: AuthorizationDeclaration | undefined, input: AdmittedInput, now: number) => authorizeOperation(db, declaration, principal, input, now),
    offer: (now: number) => operationProjection(db, principal, now),
  });
}

/** Whom a route admitted to speak a protocol, and what decides each call they alone make of it. */
export interface ProtocolAdmission {
  principal: { kind: 'member'; memberId: string; machineId: string; tokenId: string } | { kind: 'grant'; grantId: string; projectId: string }
    | { kind: 'run'; tokenId: string; run: Readonly<HeldEvidence> };
  decisions: ToolDecisions;
}

/** Whom a decision over a protocol, or over one call of it, admitted. */
function callerOf(decision: Authorized): ProtocolAdmission['principal'] {
  const { subject: { kind, memberId, tokenId, grantId, projectId }, scope } = decision;
  const machineId = admissions.get(decision)?.machineId;
  if (kind === 'member' && memberId && tokenId && machineId) return { kind, memberId, machineId, tokenId };
  if (kind === 'grant' && grantId && projectId) return { kind, grantId, projectId };
  if (kind === 'run' && tokenId && scope.kind === 'heldRun') return { kind, tokenId, run: scope.run };
  throw new Error('Expected a protocol admission');
}

export function protocolAdmission(decision: Authorized): ProtocolAdmission {
  const decisionsFor = admissions.get(decision)?.decisionsFor;
  if (!decisionsFor || decision.resource.kind !== 'protocol') throw new Error('Expected a protocol admission');
  const principal = callerOf(decision);
  return { principal, decisions: decisionsFor(principal) };
}

/** Whom one tool call is written as, at the one Project it was decided for. `settle` is what `captureAdmission` hands a capture. */
export function changeAdmission(decision: Authorized) {
  const { subject, scope, action } = decision;
  const settle = admissions.get(decision)?.settle;
  if (!settle || subject.transport !== 'mcp' || action === 'read') throw new Error('Expected a change to one Project');
  return { caller: callerOf(decision), key: toolProject(scope), action, settle };
}

/** The one run a tool call was decided for, as the decision read it: its attempt, its task and all its dispatch recorded. */
export function runAdmission(decision: Authorized) {
  const caller = callerOf(decision);
  if (caller.kind !== 'run' || decision.subject.transport !== 'mcp') throw new Error('Expected a run admission');
  return { key: toolProject(decision.scope), run: caller.run, tokenId: caller.tokenId };
}

/**
 * The run one of its own controls was decided for, and the authority its writes there hold. `credited` writes for that
 * attempt alone, whatever becomes of it: what is recorded of the call outlives the ending it may have made.
 */
export function controlAdmission(decision: Authorized, now: number, clock: () => number) {
  const credit = admissions.get(decision)?.account;
  const caller = callerOf(decision);
  if (caller.kind !== 'run' || decision.subject.transport !== 'http' || !credit) throw new Error('Expected a run at its own control');
  return { run: caller.run, caller: attemptCaller(caller.run, caller.tokenId, now, clock), credited: credit(clock, () => {}) };
}

/** Where the run a call was decided for has that call recorded, whatever its Project's switches say by then; null for any other caller, whose calls are no run's work. */
export function admittedAccount(decision: Authorized, env: Pick<ServerEnv, 'afterResponse'>, now: number, clock: () => number): RunAccount | null {
  const bind = admissions.get(decision)?.account;
  if (!bind) return null;
  const { key, run, tokenId } = runAdmission(decision);
  return runAccount({ db: bind(clock, () => {}), afterResponse: work => env.afterResponse(work) }, key, { runId: run.id, tokenId }, now);
}

/** The one Project a tool call was decided for: the one it names, or the one its run holds. */
export function toolProject(scope: Authorized['scope']): ProjectKey {
  if (scope.kind === 'heldRun') return { projectId: scope.run.projectId };
  if (scope.kind === 'one') return projectKey(scope);
  throw new Error('Expected an admission to one Project');
}

/** The Projects a tool's answer may name a related session from: every one its caller may see, and for a run the one it works in. */
export function toolReadable(scope: Authorized['scope']): AdmittedProjects {
  return scope.kind === 'one' ? callerProjects(scope) : Object.freeze({ kind: 'named', projectIds: Object.freeze([toolProject(scope).projectId]) });
}

/** The one telemetry key a decision holds: the one that authenticated an export, or the one an administrator's path names. */
export function admittedTelemetryKey(decision: Authorized): string {
  const key = admissions.get(decision)?.telemetryKey;
  if (!key) throw new Error('Expected an admission to one telemetry key');
  return key;
}

/** The runner a request speaks for: the credential that proved it, and the Deployment it is registered with. */
export function runnerCaller(decision: Authorized) {
  const { kind, runnerId, tokenId: credentialId, deploymentId } = decision.subject;
  const expiresAt = admissions.get(decision)?.runnerExpiresAt;
  if (kind !== 'runner' || !runnerId || !credentialId || expiresAt === undefined) throw new Error('Expected a runner admission');
  return { runnerId, credentialId, expiresAt, deploymentId };
}

/** The run a runner's request names and how it stands with that runner, or null where the request names none. */
export function namedLease(decision: Authorized): NamedLease | null {
  if (decision.scope.kind !== 'lease') throw new Error('Expected an admission to a leased run');
  return decision.scope.lease;
}

/** The one runner an administrator's path names, as the decision found it. */
export function namedRunner(decision: Authorized): string {
  const { resource } = decision;
  if (admissions.get(decision)?.declaration.resolver !== 'runner' || decision.subject.kind !== 'member' || !resource.id) throw new Error('Expected an admission to one runner');
  return resource.id;
}

/** Only the serving store that answered this operation can carry its writes, and only while whom it admitted still holds. */
export function admittedStore(decision: Authorized, clock: () => number, onRefused: (error: DecisionRefusal) => void = () => {}): RelationalStore {
  const bind = admissions.get(decision)?.bind;
  if (!bind) throw new Error('Expected an operation admitted over a serving store');
  return bind(clock, onRefused);
}

const BEING_PLACED = 'Myco is placing people in projects; ask again once that is done';
/** A machine told that a Project is not there forgets its connection, so while its person may yet be placed there it is told to ask again. */
const stillPlacing = async (db: RelationalStore | undefined, principal: Principal, { code }: Denial): Promise<boolean> =>
  (code === 'no_project' || code === 'repository_held' || code === 'lookup_miss') && principal.kind === 'member' && principal.tokenId !== undefined
    && db !== undefined && isPlacing(db);

export async function authorizeOperation(db: RelationalStore | undefined, declaration: AuthorizationDeclaration | undefined,
  principal: Principal, admittedInput: AdmittedInput, now: number): Promise<Decision> {
  if (!validOperation(declaration) || !declaration.subjects.includes(principal.kind)) return deny('unserved');
  const selectors = selectorsOf(declaration, principal, admittedInput);
  if ('kind' in selectors) return selectors;
  const protocol = principal.kind === 'public' || principal.kind === 'runner-registration' || principal.kind === 'enrollment';
  if (!protocol && !db) throw new Error('Operation requires a serving store');
  const query = operationQuery(declaration, principal, selectors, now);
  const snapshot = protocol ? protocolSnapshot() : await readAuthorization(db!, query);
  const placement = placementOf(snapshot, selectors);
  const decision = resolveAuthorizedScope(declaration, principal, selectors, now, snapshot, placement);
  if (decision.kind !== 'authorized') return await stillPlacing(db, principal, decision) ? deny('placing', BEING_PLACED) : decision;
  let bind: WriteBinding | undefined, account: WriteBinding | undefined;
  if (principal.kind === 'member' && db) {
    const { scope } = decision;
    const placed = scope.kind === 'place' ? scope.destination : undefined;
    const targets = scope.kind === 'one' ? [SingleProject.destination(scope)] : scope.kind === 'set' ? SelectedProjects.destinations(scope)
      : placed && [placed];
    const evidence = memberEvidence(snapshot, {
      targets, joins: scope.kind === 'place' && !placed, active: selectors.capture || placed?.archivedAt === null, linked: principal.githubId, lapsed: principal.lapsed,
      machine: declaration.resolver === 'machine' || selectors.root ? selectors.machineId : undefined,
      credential: declaration.resolver === 'credential' ? selectors.tokenId : undefined,
      requester: declaration.resolver === 'run' ? decision.resource.runId : undefined,
    });
    bind = (clock, onRefused) => decisionWriteStore(db, evidence, onRefused, clock);
  } else if (principal.kind === 'grant' && db) {
    bind = clock => grantWriteStore(db, { ...principal, clock });
  } else if (principal.kind === 'runner' && db) {
    bind = clock => runnerWriteStore(db, { ...principal, clock });
  } else if (principal.kind === 'telemetry' && db) {
    bind = clock => telemetryWriteStore(db, { keyId: principal.keyId, clock });
  } else if (principal.kind === 'run' && db && !decision.settled) {
    const { tool, control } = selectors;
    const run = liveHeld(snapshot, now, control);
    if (run) {
      const { projectId, id } = run;
      const caller = (clock: () => number) => attemptCaller(run, principal.tokenId, now, clock);
      const holding = (work?: { capability: string | null }): WriteBinding => clock => runWriteStore(db, projectId, id, caller(clock), work);
      if (control && control !== 'embedding-step') bind = clock => runTransitionStore(db, projectId, id, caller(clock), control);
      else bind = holding(control || tool && isRunWork(tool) ? { capability: query.capability ?? null } : undefined);
      if (control) account = () => attemptStore(db, projectId, id, principal.tokenId, attemptOf(run));
      else if (tool) account = holding();
    }
  }
  // Nobody's standing admits these, so none can end under them: each write they make names the account or the one-use key that proves it.
  if (db && declaration.resource === 'protocol' && (principal.kind === 'enrollment' || principal.kind === 'runner-registration' || decision.scope.kind === 'self')) bind = () => db;
  const { targetMember: target } = snapshot;
  const telemetryKey = principal.kind === 'telemetry' ? principal.keyId : declaration.source.kind === 'path' && declaration.source.parameter === 'keyId' ? selectors.params.keyId : undefined;
  admissions.set(decision, { declaration, bind, account, placement, telemetryKey, runnerExpiresAt: snapshot.worker?.expiresAt, settle: db && uploadSettlement(db), maintenance: db && maintenanceRecords(db),
    decisionsFor: db && (admitted => toolDecisions(db, admitted)), machineId: snapshot.liveCredential?.machine_id,
    target: target && Object.freeze({ id: target.id, revoked: target.revoked_at !== null, linked: target.github_id !== null, membershipRevision: Number(target.membership_revision) }) });
  return decision;
}

/** A projection answers possible actions only. It cannot yield a resolved scope. */
export function projectsAction(subject: AuthorizationSubject, declaration: AuthorizationDeclaration, evidence: Partial<AuthorizationResource> = {}) {
  const resource = { deploymentId: subject.deploymentId, exists: true, ...evidence, kind: declaration.resource };
  const actions = typeof declaration.action === 'string' ? [declaration.action] : declaration.action.actions;
  return actions.some(action => permittedAction(subject, declaration, resource, action));
}

async function operationProjection(db: RelationalStore, principal: Principal, now: number) {
  const snapshot = await readAuthorization(db, identityQuery(principal, now));
  const held = liveHeld(snapshot, now);
  const subject = subjectOf(principal, 'mcp', snapshot, held);
  if (!subject.live) return null;
  return (declaration: AuthorizationDeclaration, tool: NonNullable<Selectors['tool']>) => workAllowed(held, tool) &&
    projectsAction(subject, declaration, { projectId: subject.projectId, runId: subject.runId, tokenId: subject.tokenId, attempt: subject.attempt });
}
