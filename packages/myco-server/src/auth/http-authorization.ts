import { LEGACY_PROJECT_ID_FIELD } from '@goondocks/myco-shared/member-protocol';
import type { ServerEnv } from '../core/adapters.js';
import type { RunControlName } from '../core/run-controls.js';
import { badRequest, notFound } from '../api/scope.js';
import { forbiddenToMember } from './roles.js';
import { authorizeOperation, projectsAction, type AuthorizationDeclaration, type AuthorizationResource, type AuthorizationSubject, type Action, type RESOURCE_ACTIONS, type RESOURCE_RESOLVERS } from './authorization.js';
import type { Principal, AdmittedInput, Denial } from './operation-input.js';

type HttpAction<R extends AuthorizationDeclaration['resource']> = typeof RESOURCE_ACTIONS[R][number]
  | (Exclude<AuthorizationDeclaration['action'], Action> & { actions: readonly (typeof RESOURCE_ACTIONS[R][number])[] });

export function httpPolicy<const S extends Exclude<AuthorizationDeclaration['source'], { kind: 'argumentThenHeader' }>,
  R extends AuthorizationDeclaration['resource'], const A extends HttpAction<NoInfer<R>>,
  V extends typeof RESOURCE_RESOLVERS[NoInfer<R>][number], const K extends AuthorizationDeclaration['subjects'] = readonly ['member']>(
  source: S, resource: R, action: A, resolver: V, subjects?: K) {
  return { source, resource, action, resolver, subjects: (subjects ?? ['member']) as K, transport: 'http' as const };
}

/** Who reaches the Deployment ahead of any standing in it: anyone, a signed-in account, a machine presenting an enrollment key, and a runner asking to be registered. */
export const entryPolicies = {
  anyone: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['public']),
  account: httpPolicy({ kind: 'self' }, 'protocol', 'protocol', 'protocol', ['account', 'member']),
  enrollment: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['enrollment']),
  registration: httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['runner-registration']),
} as const;

/** Who speaks to the Deployment's one protocol route. Each call made over it is decided again on its own. */
export const protocolPolicy = httpPolicy({ kind: 'none' }, 'protocol', 'protocol', 'protocol', ['member', 'run', 'grant']);

/** What a runner's own credential reaches for itself. The Project of the work it claims is the queue's to pick. */
export const runnerPolicies = {
  contact: httpPolicy({ kind: 'self' }, 'runner', 'read', 'runner', ['runner']),
  rotate: httpPolicy({ kind: 'self' }, 'runner', 'edit', 'runner', ['runner']),
  handBack: httpPolicy({ kind: 'self' }, 'queue', 'lease', 'deployment', ['runner']),
  recordModels: httpPolicy({ kind: 'self' }, 'queue', 'lease', 'deployment', ['runner']),
  reportTest: httpPolicy({ kind: 'self' }, 'queue', 'lease', 'deployment', ['runner']),
  claim: httpPolicy({ kind: 'runnerClaim' }, 'queue', 'claim', 'deployment', ['runner']),
} as const;

/** What a runner does with a run it names. A step page needs the attempt to be the runner's own, whatever became of it; the rest need its lease. */
export const leasePolicies = {
  renew: httpPolicy({ kind: 'lease', evidence: 'current' }, 'queue', 'lease', 'deployment', ['runner']),
  end: httpPolicy({ kind: 'lease', evidence: 'current' }, 'queue', 'lease', 'deployment', ['runner']),
  storeSteps: httpPolicy({ kind: 'lease', evidence: 'observedAttempt' }, 'queue', 'lease', 'deployment', ['runner']),
  repository: httpPolicy({ kind: 'lease', evidence: 'current' }, 'queue', 'lease', 'deployment', ['runner']),
} as const;

const controlPolicy = (control: RunControlName) => httpPolicy({ kind: 'heldRun', control }, 'run', 'execute', 'run', ['run']);
/** What a run's own credential does to the run it was dispatched for. */
export const controlPolicies = {
  claim: controlPolicy('claim'), update: controlPolicy('update'), report: controlPolicy('report'), 'embedding-step': controlPolicy('embedding-step'),
} as const satisfies Record<RunControlName, unknown>;

export const invitationAction = {
  actions: ['admin', 'owner'],
  resolve: (input, resource) => {
    if (input.role !== undefined && input.role !== 'member' && input.role !== 'admin') return null;
    if (resource?.grantedRole === 'admin' || resource?.grantedRole === 'owner' || input.role === 'admin') return 'owner';
    return input.memberId !== undefined && resource === undefined ? null : 'admin';
  },
} satisfies AuthorizationDeclaration['action'];

export const memberRevocationAction = {
  actions: ['admin', 'owner'], resolve: (_input, resource) => resource === undefined ? null : resource.grantedRole === 'admin' || resource.grantedRole === 'owner' ? 'owner' : 'admin',
} satisfies AuthorizationDeclaration['action'];

export const sporeWriteAction = {
  actions: ['edit', 'admin'], resolve: input => input.channel === 'import' ? 'admin' : 'edit',
} satisfies AuthorizationDeclaration['action'];

/** A create call that carries a 1.4 Project's id, whatever it says there, is an administrator's. */
const joinCreateAction = {
  actions: ['create', 'admin'], resolve: input => Object.hasOwn(input, LEGACY_PROJECT_ID_FIELD) ? 'admin' : 'create',
} satisfies AuthorizationDeclaration['action'];

const runDispatchAction = {
  actions: ['dispatch', 'admin'], resolve: input => input.fresh === true ? 'admin' : 'dispatch',
} satisfies AuthorizationDeclaration['action'];

export const dashboardPolicies = {
  processed: httpPolicy({ kind: 'path' }, 'processed', 'read', 'project'),
  plan: httpPolicy({ kind: 'path' }, 'plan', 'read', 'project'),
  spore: httpPolicy({ kind: 'path' }, 'spore', 'read', 'project'),
  processedAcross: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment'),
  plansAcross: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'plan', 'read', 'deployment'),
  sporesAcross: httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'spore', 'read', 'deployment'),
  summary: httpPolicy({ kind: 'set', selector: 'mine' }, 'processed', 'read', 'deployment'),
  fleet: httpPolicy({ kind: 'set', selector: 'mine' }, 'runner', 'read', 'deployment'),
  measures: httpPolicy({ kind: 'server' }, 'processed', 'admin', 'deployment'),
  setup: httpPolicy({ kind: 'own' }, 'processed', 'read', 'deployment'),
  ownFacts: httpPolicy({ kind: 'self' }, 'processed', 'read', 'deployment'),
  taskStart: httpPolicy({ kind: 'query' }, 'processed', 'read', 'deployment'),
  runners: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'runner'),
  runnerFleet: httpPolicy({ kind: 'server' }, 'runner', 'admin', 'deployment'),
  telemetryKey: httpPolicy({ kind: 'path', parameter: 'keyId' }, 'settings', 'admin', 'deployment'),
  settings: httpPolicy({ kind: 'server' }, 'settings', 'admin', 'deployment'),
  keys: httpPolicy({ kind: 'server' }, 'secret', 'admin', 'deployment'),
  people: httpPolicy({ kind: 'server' }, 'member', 'admin', 'member'),
  roles: httpPolicy({ kind: 'server' }, 'member', 'owner', 'member'),
  placeMember: httpPolicy({ kind: 'path' }, 'member', 'place', 'member'),
  leaveProject: httpPolicy({ kind: 'path' }, 'member', 'leave', 'member'),
  ownMemberships: httpPolicy({ kind: 'self' }, 'directory', 'read', 'deployment'),
  placement: httpPolicy({ kind: 'server' }, 'member', 'admin', 'deployment'),
  projects: httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project'),
  projectConnections: httpPolicy({ kind: 'path' }, 'secret', 'admin', 'project'),
  attention: httpPolicy({ kind: 'oneOrServer', selector: 'attention' }, 'settings', 'admin', 'deployment'),
  setting: httpPolicy({ kind: 'oneOrServer', selector: 'setting' }, 'settings', 'admin', 'deployment'),
  settingReset: httpPolicy({ kind: 'server', selector: 'forbidProject' }, 'settings', 'admin', 'deployment'),
  reread: httpPolicy({ kind: 'oneOrServer', selector: 'reread' }, 'settings', 'admin', 'deployment'),
  planStatus: httpPolicy({ kind: 'path' }, 'plan', 'status', 'project'),
  grants: httpPolicy({ kind: 'path' }, 'grant', 'admin', 'project'),
  sessionDelete: httpPolicy({ kind: 'path' }, 'session', 'delete', 'session'),
  ownSessionsDelete: httpPolicy({ kind: 'path' }, 'session', 'delete', 'project'),
  searchQuestions: httpPolicy({ kind: 'path' }, 'spore', 'edit', 'project'),
  sporeErase: httpPolicy({ kind: 'path' }, 'spore', 'erase', 'project'),
  backups: httpPolicy({ kind: 'server' }, 'backup', 'admin', 'deployment'),
  machines: httpPolicy({ kind: 'self' }, 'machine', 'edit', 'machine'),
  machineSettings: httpPolicy({ kind: 'own' }, 'machine-settings', 'claimant.edit', 'machine'),
  runs: httpPolicy({ kind: 'path' }, 'run', 'read', 'project'),
  dispatch: httpPolicy({ kind: 'body', operation: 'dispatch' }, 'run', runDispatchAction, 'project'),
  runsCancel: httpPolicy({ kind: 'path' }, 'run', 'cancel', 'run'),
  transcripts: httpPolicy({ kind: 'path' }, 'raw-index', 'enumerate', 'raw'),
  raw: httpPolicy({ kind: 'path' }, 'raw', 'read', 'raw'),
  credentials: httpPolicy({ kind: 'own' }, 'credential', 'read', 'credential'),
  credentialList: httpPolicy({ kind: 'own' }, 'credential', 'read', 'deployment'),
  credentialStop: httpPolicy({ kind: 'self' }, 'credential', 'edit', 'credential'),
  machineList: httpPolicy({ kind: 'own' }, 'machine', 'read', 'deployment'),
  machineRead: httpPolicy({ kind: 'own' }, 'machine', 'read', 'machine'),
  machineStop: httpPolicy({ kind: 'self' }, 'credential', 'edit', 'machine'),
  machineSettingsRead: httpPolicy({ kind: 'own' }, 'machine-settings', 'claimant.read', 'machine'),
  machineReport: httpPolicy({ kind: 'own' }, 'machine-settings', 'capture', 'machine'),
  memberSettings: httpPolicy({ kind: 'own' }, 'settings', 'read', 'deployment'),
  memberServerUpdates: httpPolicy({ kind: 'own' }, 'settings', 'admin', 'deployment'),
  directory: httpPolicy({ kind: 'server' }, 'directory', 'read', 'deployment'),
  ownership: httpPolicy({ kind: 'server' }, 'member', 'admin.read', 'deployment'),
  ownerActs: httpPolicy({ kind: 'server' }, 'member', 'owner', 'deployment'),
  memberRemoval: httpPolicy({ kind: 'server' }, 'member', memberRevocationAction, 'member'),
  rawClaims: httpPolicy({ kind: 'server' }, 'raw', 'owner', 'deployment'),
  invitations: httpPolicy({ kind: 'server' }, 'enrollment', 'admin', 'deployment'),
  invite: httpPolicy({ kind: 'body', operation: 'enrollment' }, 'enrollment', invitationAction, 'enrollment'),
  deviceRequest: httpPolicy({ kind: 'self' }, 'directory', 'read', 'deployment'),
  deviceApproval: httpPolicy({ kind: 'self' }, 'enrollment', 'enroll.self', 'self-enrollment'),
  projectCreate: httpPolicy({ kind: 'place', intent: 'dashboardCreate' }, 'project', 'create', 'deployment'),
  repositoryResolve: httpPolicy({ kind: 'place', intent: 'machineResolve' }, 'processed', 'read', 'deployment'),
  repositoryConnect: httpPolicy({ kind: 'place', intent: 'connect' }, 'machine-settings', 'claimant.edit', 'machine'),
  repositoryAsking: httpPolicy({ kind: 'self' }, 'machine-settings', 'claimant.edit', 'machine'),
  joinCreate: httpPolicy({ kind: 'place', intent: 'joinCreate' }, 'project', joinCreateAction, 'deployment'),
  remoteLookup: httpPolicy({ kind: 'body', operation: 'lookup' }, 'processed', 'read', 'deployment'),
  events: httpPolicy({ kind: 'header' }, 'processed', 'capture', 'project'),
  upload: httpPolicy({ kind: 'header' }, 'raw', 'append', 'project', ['member']),
  importPlan: httpPolicy({ kind: 'header' }, 'plan', 'capture', 'project', ['member']),
  machineMemory: httpPolicy({ kind: 'header' }, 'processed', 'read', 'project', ['member']),
  machineSpores: httpPolicy({ kind: 'header' }, 'spore', 'read', 'project', ['member']),
  machineSporeWrites: httpPolicy({ kind: 'header' }, 'spore', sporeWriteAction, 'project', ['member']),
  firstLink: httpPolicy({ kind: 'self' }, 'member', 'bootstrap', 'member'),
} as const;

export function credentialListScope(subject: AuthorizationSubject): { memberId?: string; excludedMemberId?: string } {
  const can = (evidence: Partial<AuthorizationResource>) => projectsAction(subject, dashboardPolicies.credentials, evidence);
  if (!can({ ownerMemberId: subject.memberId })) throw new Error('Credential collection access refused');
  if (!can({})) return { memberId: subject.memberId };
  const owner = subject.ownerId;
  return owner && !can({ protectedOwner: true, ownerMemberId: owner }) ? { excludedMemberId: owner } : {};
}

export function authorizeHttp(env: ServerEnv | undefined, declaration: AuthorizationDeclaration | undefined, principal: Principal, input: AdmittedInput, now: number) {
  return authorizeOperation(env?.db, declaration?.transport === 'http' ? declaration : undefined, principal, input, now);
}

export function sessionRefusal(refusal: Denial, memberId?: string): Response {
  switch (refusal.code) {
    case 'malformed': return badRequest(refusal.message);
    case 'not_admin': case 'ended': case 'unserved': return forbiddenToMember();
    case 'fresh_needs_admin': return Response.json({ error: refusal.code }, { status: 403 });
    case 'owner_pending': case 'member_revoked': return Response.json({ error: refusal.code }, { status: 409 });
    case 'not_owner': return Response.json({ error: refusal.code }, { status: 403 });
    case 'credential_edit': return Response.json({ revoked: false, revokedBy: memberId });
    case 'repository_held': return Response.json({ error: refusal.code, reason: refusal.message }, { status: 409 });
    case 'not_claimant': case 'no_selector': case 'write_target': case 'no_project': case 'lookup_miss':
    case 'not_found': case 'spore_import': case 'bootstrap': case 'no_run':
    case 'run_scope': case 'project_archived': case 'runner_removed': case 'placing':
      return notFound();
  }
}
